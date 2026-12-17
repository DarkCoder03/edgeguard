const http = require('http');
const fs = require('fs');
const path = require('path');

const LoadBalancer = require('./src/loadBalancer');
const TokenBucketRateLimiter = require('./src/rateLimiter');
const CircuitBreaker = require('./src/circuitBreaker');
const MetricsCollector = require('./src/metrics');
const HealthChecker = require('./src/healthChecker');
const { logRequest, logEvent } = require('./src/logger');

// Load routing configuration
const configPath = path.join(__dirname, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const PROXY_PORT = process.env.PORT || config.proxyPort || 8080;

const loadBalancer = new LoadBalancer(config.targets);
const rateLimiter = new TokenBucketRateLimiter({ capacity: 30, refillRate: 2 });
const circuitBreaker = new CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 10000 });
const metrics = new MetricsCollector();
const healthChecker = new HealthChecker(loadBalancer, { intervalMs: 10000 });

// Periodic cleanup for idle rate-limit buckets
setInterval(() => rateLimiter.cleanup(), 5 * 60 * 1000).unref();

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
  if (req.url === '/__edgeguard/metrics') {
    return sendJson(res, 200, {
      ...metrics.snapshot(),
      circuitBreaker: circuitBreaker.getState(),
      upstreams: loadBalancer.getStatus(),
    });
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
    logRequest({ method: req.method, url: req.url, target: 'none', statusCode: 429, latencyMs, clientIp });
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
    logRequest({ method: req.method, url: req.url, target: 'circuit-open', statusCode: 503, latencyMs, clientIp });
    return sendJson(res, 503, { error: 'Service Unavailable: Circuit breaker is OPEN' });
  }

  // 3. Select upstream target via Round-Robin
  const target = loadBalancer.getNextTarget();
  if (!target) {
    const latencyMs = Date.now() - start;
    metrics.recordRequest(502, latencyMs);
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
      logRequest({
        method: req.method,
        url: req.url,
        target: target.url.href,
        statusCode: proxyRes.statusCode,
        latencyMs,
        clientIp,
      });
    });
  });

  proxyReq.on('error', (err) => {
    const latencyMs = Date.now() - start;
    circuitBreaker.recordFailure();
    loadBalancer.markFailure(target.url.href);
    metrics.recordRequest(502, latencyMs);

    logRequest({
      method: req.method,
      url: req.url,
      target: target.url.href,
      statusCode: 502,
      latencyMs,
      clientIp,
    });

    if (!res.headersSent) {
      sendJson(res, 502, { error: 'Bad Gateway: Upstream unreachable', details: err.message });
    }
  });

  req.pipe(proxyReq, { end: true });
});

server.listen(PROXY_PORT, () => {
  logEvent('INFO', `EdgeGuard listening on http://localhost:${PROXY_PORT}`, {
    targets: config.targets,
  });
  healthChecker.start();
});
