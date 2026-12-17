const http = require('http');
const fs = require('fs');
const path = require('path');

const LoadBalancer = require('./src/loadBalancer');
const TokenBucketRateLimiter = require('./src/rateLimiter');
const CircuitBreaker = require('./src/circuitBreaker');
const MetricsCollector = require('./src/metrics');
const HealthChecker = require('./src/healthChecker');
const { logRequest, logEvent } = require('./src/logger');

const configPath = path.join(__dirname, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const PROXY_PORT = process.env.PORT || config.proxyPort || 8080;

const loadBalancer = new LoadBalancer(config.targets);
const rateLimiter = new TokenBucketRateLimiter({ capacity: 30, refillRate: 2 });
const circuitBreaker = new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 10000 });
const metrics = new MetricsCollector();
const healthChecker = new HealthChecker(loadBalancer, { intervalMs: 10000 });

setInterval(() => rateLimiter.cleanup(), 5 * 60 * 1000).unref();

const sseClients = new Set();
const recentRequests = [];
const MAX_RECENT = 20;

function recordRecent({ method, url, target, statusCode, latencyMs, clientIp }) {
  recentRequests.unshift({
    time: new Date().toLocaleTimeString('en-IN', { hour12: false }),
    method,
    url,
    target: target === 'none' || target === 'circuit-open' ? target : target.replace(/^https?:\/\//, ''),
    statusCode,
    latencyMs,
    clientIp,
  });
  if (recentRequests.length > MAX_RECENT) {
    recentRequests.pop();
  }
}

function getSnapshot() {
  return {
    ...metrics.snapshot(),
    circuitBreaker: circuitBreaker.getState(),
    upstreams: loadBalancer.getStatus(),
    recentRequests,
  };
}

setInterval(() => {
  if (sseClients.size === 0) return;
  const payload = `data: ${JSON.stringify(getSnapshot())}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}, 1000).unref();

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'X-Powered-By': 'EdgeGuard',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload, null, 2));
}

const server = http.createServer((req, res) => {
  const start = Date.now();
  const clientIp =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket.remoteAddress ||
    'unknown';

  // Internal observability endpoints
  if (req.url === '/__edgeguard/dashboard') {
    const filePath = path.join(__dirname, 'public', 'dashboard.html');
    fs.readFile(filePath, (err, content) => {
      if (err) return sendJson(res, 500, { error: 'Dashboard file not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    });
    return;
  }

  if (req.url === '/__edgeguard/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify(getSnapshot())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.url === '/__edgeguard/metrics') {
    return sendJson(res, 200, getSnapshot());
  }

  if (req.url === '/__edgeguard/health') {
    return sendJson(res, 200, {
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      upstreams: loadBalancer.getStatus(),
    });
  }

  // 1. Rate Limiting
  const limitResult = rateLimiter.allowRequest(clientIp);
  res.setHeader('X-RateLimit-Remaining', limitResult.remaining);

  if (!limitResult.allowed) {
    const latencyMs = Date.now() - start;
    metrics.recordRequest(429, latencyMs);
    const entry = { method: req.method, url: req.url, target: 'none', statusCode: 429, latencyMs, clientIp };
    logRequest(entry);
    recordRecent(entry);
    return sendJson(
      res,
      429,
      { error: 'Too Many Requests', retryAfterSeconds: limitResult.retryAfter },
      { 'Retry-After': String(limitResult.retryAfter) }
    );
  }

  // 2. Circuit Breaker
  if (!circuitBreaker.canRequest()) {
    const latencyMs = Date.now() - start;
    metrics.recordRequest(503, latencyMs);
    const entry = { method: req.method, url: req.url, target: 'circuit-open', statusCode: 503, latencyMs, clientIp };
    logRequest(entry);
    recordRecent(entry);
    return sendJson(res, 503, { error: 'Service Unavailable: Circuit breaker is OPEN' });
  }

  // 3. Round-Robin Target Selection
  const target = loadBalancer.getNextTarget();
  if (!target) {
    const latencyMs = Date.now() - start;
    metrics.recordRequest(502, latencyMs);
    const entry = { method: req.method, url: req.url, target: 'none', statusCode: 502, latencyMs, clientIp };
    logRequest(entry);
    recordRecent(entry);
    return sendJson(res, 502, { error: 'Bad Gateway: No healthy upstream targets available' });
  }

  const options = {
    hostname: target.url.hostname,
    port: target.url.port || 80,
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      'x-forwarded-for': clientIp,
      'x-forwarded-proto': 'http',
    },
  };

  const proxyReq = http.request(options, (proxyRes) => {
    const latencyMs = Date.now() - start;
    if (proxyRes.statusCode >= 500) {
      circuitBreaker.recordFailure();
      loadBalancer.markFailure(target.url.href);
    } else {
      circuitBreaker.recordSuccess();
      loadBalancer.markSuccess(target.url.href);
    }

    metrics.recordRequest(proxyRes.statusCode, latencyMs);
    res.writeHead(proxyRes.statusCode, {
      ...proxyRes.headers,
      'X-EdgeGuard-Upstream': target.url.href,
    });
    proxyRes.pipe(res, { end: true });

    proxyRes.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        target: target.url.href,
        statusCode: proxyRes.statusCode,
        latencyMs,
        clientIp,
      };
      logRequest(entry);
      recordRecent(entry);
    });
  });

  proxyReq.on('error', (err) => {
    const latencyMs = Date.now() - start;
    circuitBreaker.recordFailure();
    loadBalancer.markFailure(target.url.href);
    metrics.recordRequest(502, latencyMs);

    const entry = {
      method: req.method,
      url: req.url,
      target: target.url.href,
      statusCode: 502,
      latencyMs,
      clientIp,
    };
    logRequest(entry);
    recordRecent(entry);

    if (!res.headersSent) {
      sendJson(res, 502, { error: 'Bad Gateway: Upstream unreachable', details: err.message });
    }
  });

  req.pipe(proxyReq, { end: true });
});

server.listen(PROXY_PORT, () => {
  logEvent('INFO', `EdgeGuard listening on http://localhost:${PROXY_PORT}`, {
    dashboard: `http://localhost:${PROXY_PORT}/__edgeguard/dashboard`,
    targets: config.targets,
  });
  healthChecker.start();
});