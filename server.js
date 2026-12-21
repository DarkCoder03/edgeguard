// server.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const config = require('./config.json');
const Firewall = require('./src/firewall');

const LoadBalancerMod = require('./src/loadBalancer');
const RateLimiterMod = require('./src/rateLimiter');
const SlidingWindowMod = fs.existsSync(path.join(__dirname, 'src', 'slidingWindow.js'))
  ? require('./src/slidingWindow')
  : null;
const CircuitBreakerMod = require('./src/circuitBreaker');
const MetricsMod = require('./src/metrics');
const LoggerMod = require('./src/logger');
const HealthCheckerMod = require('./src/healthChecker');

const PORT = config.port || config.proxyPort || 8080;
const PROXY_TIMEOUT_MS = Number(config.proxyTimeoutMs || 5000);
const targets = config.targets || config.backends || [
  'http://127.0.0.1:8081',
  'http://127.0.0.1:8082',
];

function resolveInstance(mod, namedKey, args = []) {
  if (!mod) return null;

  if (typeof mod === 'object' && namedKey && typeof mod[namedKey] === 'function') {
    mod = mod[namedKey];
  }

  if (typeof mod === 'object') {
    return mod;
  }

  if (typeof mod === 'function') {
    try {
      return new mod(...args);
    } catch (err) {
      if (String(err.message || '').includes('is not a constructor')) {
        return mod(...args);
      }
      throw err;
    }
  }

  return null;
}

function createLoggerAdapter(mod) {
  const instance = resolveInstance(mod, 'Logger', [config.logger || {}]);
  if (instance && typeof instance.log === 'function') return instance;
  if (typeof mod === 'function') return { log: (entry) => mod(entry) };
  return {
    log: (entry) => console.log(JSON.stringify(entry)),
  };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

function createMetricsAdapter(mod) {
  const instance = resolveInstance(mod, 'Metrics', []);
  const state = {
    totalRequests: 0,
    blockedRequests: 0,
    rateLimitedRequests: 0,
    errorRequests: 0,
    statusCodes: {},
    latencies: [],
  };

  return {
    recordRequest(statusCode, durationMs = 0) {
      const code = Number(statusCode) || 0;
      const ms = Number(durationMs) || 0;

      state.totalRequests += 1;
      state.statusCodes[code] = (state.statusCodes[code] || 0) + 1;
      if (code === 403) state.blockedRequests += 1;
      if (code === 429) state.rateLimitedRequests += 1;
      if (code >= 500) state.errorRequests += 1;

      state.latencies.push(ms);
      if (state.latencies.length > 1000) {
        state.latencies.shift();
      }

      if (instance) {
        if (typeof instance.recordRequest === 'function') {
          instance.recordRequest(code, ms);
        } else if (typeof instance.record === 'function') {
          instance.record(code, ms);
        }
      }
    },
    getSnapshot() {
      const snap = instance
        ? (typeof instance.getSnapshot === 'function'
            ? instance.getSnapshot()
            : typeof instance.getMetrics === 'function'
              ? instance.getMetrics()
              : null)
        : null;

      const avgLatencyMs = state.latencies.length
        ? Number((state.latencies.reduce((a, b) => a + b, 0) / state.latencies.length).toFixed(2))
        : 0;

      return {
        totalRequests: snap?.totalRequests ?? snap?.total ?? state.totalRequests,
        blockedRequests: snap?.blockedRequests ?? snap?.blocked403 ?? state.blockedRequests,
        rateLimitedRequests: snap?.rateLimitedRequests ?? snap?.rateLimited429 ?? state.rateLimitedRequests,
        errorRequests: snap?.errorRequests ?? snap?.errors5xx ?? state.errorRequests,
        avgLatencyMs: snap?.avgLatencyMs ?? snap?.avgMs ?? avgLatencyMs,
        p95LatencyMs: snap?.p95LatencyMs ?? snap?.p95Ms ?? percentile(state.latencies, 95),
        p99LatencyMs: snap?.p99LatencyMs ?? snap?.p99Ms ?? percentile(state.latencies, 99),
        statusCodes: { ...state.statusCodes, ...(snap?.statusCodes || {}) },
      };
    },
  };
}

function createRateLimiterAdapter() {
  if (config.rateLimiterAlgorithm === 'sliding-window' && SlidingWindowMod) {
    const sw = resolveInstance(SlidingWindowMod, 'SlidingWindowRateLimiter', [
      config.slidingWindow || { windowMs: 60000, maxRequests: 120 },
    ]);
    return {
      allow(ip) {
        if (!sw || typeof sw.allow !== 'function') return true;
        const result = sw.allow(ip);
        return typeof result === 'boolean' ? result : Boolean(result?.allowed);
      },
    };
  }

  const instance = resolveInstance(RateLimiterMod, 'RateLimiter', [
    config.rateLimiter || { capacity: 60, refillPerSec: 1 },
  ]);
  return {
    allow(ip) {
      if (!instance) return true;
      if (typeof instance.allow === 'function') return Boolean(instance.allow(ip));
      if (typeof instance.check === 'function') return Boolean(instance.check(ip));
      if (typeof instance.consume === 'function') return Boolean(instance.consume(ip));
      return true;
    },
  };
}

function createLoadBalancerAdapter(mod, targetList) {
  const instance = resolveInstance(mod, 'LoadBalancer', [targetList]);
  let idx = 0;
  const stats = new Map(
    targetList.map((url) => [url, { url, healthy: true, failures: 0 }])
  );

  function toUrl(target) {
    return typeof target === 'string' ? target : target?.url || target?.target || null;
  }

  return {
    raw: instance,
    next() {
      if (instance) {
        if (typeof instance.next === 'function') {
          const picked = toUrl(instance.next());
          if (picked) return picked;
        } else if (typeof instance.getNextTarget === 'function') {
          const picked = toUrl(instance.getNextTarget());
          if (picked) return picked;
        }
      }
      const healthyList = targetList.filter((t) => stats.get(t)?.healthy !== false);
      const pool = healthyList.length ? healthyList : targetList;
      if (!pool.length) return null;
      const chosen = pool[idx % pool.length];
      idx += 1;
      return chosen;
    },
    setHealthy(target, healthy) {
      const url = toUrl(target);
      if (!url) return;
      const entry = stats.get(url) || { url, healthy: true, failures: 0 };
      entry.healthy = Boolean(healthy);
      stats.set(url, entry);
      if (instance && typeof instance.setHealthy === 'function') {
        instance.setHealthy(url, healthy);
      }
    },
    recordFailure(target) {
      const url = toUrl(target);
      if (!url) return;
      const entry = stats.get(url) || { url, healthy: true, failures: 0 };
      entry.failures += 1;
      stats.set(url, entry);
      if (instance && typeof instance.recordFailure === 'function') {
        instance.recordFailure(url);
      }
    },
    recordSuccess(target) {
      const url = toUrl(target);
      if (!url) return;
      const entry = stats.get(url) || { url, healthy: true, failures: 0 };
      entry.failures = 0;
      entry.healthy = true;
      stats.set(url, entry);
      if (instance && typeof instance.recordSuccess === 'function') {
        instance.recordSuccess(url);
      }
    },
    getUpstreams() {
      if (instance && typeof instance.getStatus === 'function') {
        const rawStatus = instance.getStatus();
        if (Array.isArray(rawStatus) && rawStatus.length) {
          return rawStatus.map((item) => {
            const url = toUrl(item) || '';
            const local = stats.get(url);
            return {
              url,
              healthy: item?.healthy !== false,
              failures: item?.failures ?? item?.failureCount ?? local?.failures ?? 0,
            };
          });
        }
      }
      return targetList.map((url) => stats.get(url) || { url, healthy: true, failures: 0 });
    },
  };
}

function createCircuitBreakerAdapter(mod) {
  const instance = resolveInstance(mod, 'CircuitBreaker', [config.circuitBreaker || {}]);
  let consecutiveFailures = 0;
  let state = 'CLOSED';

  return {
    isOpen(target) {
      if (instance && typeof instance.isOpen === 'function') {
        return Boolean(instance.isOpen(target));
      }
      return state === 'OPEN';
    },
    recordFailure(target) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= (config.circuitBreaker?.failureThreshold || 5)) {
        state = 'OPEN';
      }
      if (instance && typeof instance.recordFailure === 'function') {
        instance.recordFailure(target);
      }
    },
    recordSuccess(target) {
      consecutiveFailures = 0;
      state = 'CLOSED';
      if (instance && typeof instance.recordSuccess === 'function') {
        instance.recordSuccess(target);
      }
    },
    getStatus() {
      if (instance && typeof instance.getStatus === 'function') {
        const s = instance.getStatus();
        if (s && s.state) return { state: s.state, failures: s.failures ?? consecutiveFailures };
      }
      return { state, failures: consecutiveFailures };
    },
  };
}

// Initialize modules after config
const logger = createLoggerAdapter(LoggerMod);
const metrics = createMetricsAdapter(MetricsMod);
const firewall = new Firewall(config.firewall || {});
const rateLimiter = createRateLimiterAdapter();
const loadBalancer = createLoadBalancerAdapter(LoadBalancerMod, targets);
const circuitBreaker = createCircuitBreakerAdapter(CircuitBreakerMod);

const recentRequests = [];
const MAX_RECENT_REQUESTS = 20;
const sseClients = new Set();

function formatTime(isoString) {
  const d = new Date(isoString);
  return d.toLocaleTimeString('en-GB', { hour12: false });
}

function getDashboardPayload(extra = {}) {
  const snap = metrics.getSnapshot();
  const upstreams = loadBalancer.getUpstreams();
  const cb = circuitBreaker.getStatus();

  return {
    ...snap,
    circuitBreaker: cb,
    upstreams,
    targets: upstreams,
    recentRequests,
    ...extra,
  };
}

function broadcastSSE(event, payload = {}) {
  const frame = `data: ${JSON.stringify(getDashboardPayload({ type: event, ...payload }))}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

function pushRecentRequest(entry) {
  const timestamp = entry.timestamp || new Date().toISOString();
  const normalized = {
    timestamp,
    time: formatTime(timestamp),
    method: entry.method || 'GET',
    url: entry.url || entry.path || '/',
    target: entry.target || '-',
    statusCode: Number(entry.statusCode ?? entry.status ?? 0),
    latencyMs: Number(entry.latencyMs ?? entry.durationMs ?? 0),
    ip: entry.ip || '',
    reason: entry.reason,
  };

  recentRequests.unshift(normalized);
  if (recentRequests.length > MAX_RECENT_REQUESTS) {
    recentRequests.length = MAX_RECENT_REQUESTS;
  }
  broadcastSSE('request', { request: normalized });
}

function serveDashboard(res) {
  const dashboardPath = path.join(__dirname, 'public', 'dashboard.html');
  fs.readFile(dashboardPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Dashboard not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(content);
  });
}

function proxyToUpstream(req, res, targetUrl, startTime) {
  const parsed = new URL(targetUrl);
  const reqUrl = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
  const clientIP = firewall.getClientIP(req);
  const fullPath = `${reqUrl.pathname}${reqUrl.search}`;
  let timedOut = false;

  const options = {
    hostname: parsed.hostname,
    port: parsed.port || 80,
    path: fullPath,
    method: req.method,
    timeout: PROXY_TIMEOUT_MS,
    headers: {
      ...req.headers,
      host: parsed.host,
      'x-forwarded-for': clientIP,
    },
  };

  const upstreamReq = http.request(options, (upstreamRes) => {
    const durationMs = Math.round(Date.now() - startTime);
    const statusCode = upstreamRes.statusCode || 502;

    if (statusCode >= 500) {
      circuitBreaker.recordFailure(targetUrl);
      loadBalancer.recordFailure(targetUrl);
    } else {
      circuitBreaker.recordSuccess(targetUrl);
      loadBalancer.recordSuccess(targetUrl);
    }

    metrics.recordRequest(statusCode, durationMs);

    const entry = {
      timestamp: new Date().toISOString(),
      method: req.method,
      url: fullPath,
      ip: clientIP,
      target: targetUrl,
      statusCode,
      latencyMs: durationMs,
    };
    pushRecentRequest(entry);
    logger.log({ event: 'PROXY_RESPONSE', ...entry });

    res.writeHead(statusCode, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstreamReq.setTimeout(PROXY_TIMEOUT_MS, () => {
    timedOut = true;
    upstreamReq.destroy(new Error(`Upstream timeout after ${PROXY_TIMEOUT_MS}ms`));
  });

  upstreamReq.on('error', (err) => {
    const durationMs = Math.round(Date.now() - startTime);
    const statusCode = timedOut ? 504 : 502;

    circuitBreaker.recordFailure(targetUrl);
    loadBalancer.recordFailure(targetUrl);
    metrics.recordRequest(statusCode, durationMs);

    const entry = {
      timestamp: new Date().toISOString(),
      method: req.method,
      url: fullPath,
      ip: clientIP,
      target: targetUrl,
      statusCode,
      latencyMs: durationMs,
      error: err.message,
    };
    pushRecentRequest(entry);
    logger.log({
      event: timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR',
      ...entry,
    });

    if (!res.headersSent) {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    }
    res.end(
      JSON.stringify({
        error: timedOut ? 'Gateway Timeout' : 'Bad Gateway',
        upstream: targetUrl,
      })
    );
  });

  req.pipe(upstreamReq);
}

const server = http.createServer((req, res) => {
  const startTime = Date.now();
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `localhost:${PORT}`}`);
  const pathname = reqUrl.pathname;
  const fullPath = `${reqUrl.pathname}${reqUrl.search}`;

  if (pathname === '/logo.png') {
    const logoPath = path.join(__dirname, 'public', 'logo.png');
    fs.readFile(logoPath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Logo not found' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-cache',
      });
      res.end(content);
    });
    return;
  }

  if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
    const logoPath = path.join(__dirname, 'public', 'logo.png');
    fs.readFile(logoPath, (err, content) => {
      if (err) {
        res.writeHead(204);
        res.end();
        return;
      }
      const dataUri = `data:image/png;base64,${content.toString('base64')}`;
      const svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">',
        '<defs><clipPath id="eg-circle"><circle cx="32" cy="32" r="32"/></clipPath></defs>',
        `<image href="${dataUri}" width="64" height="64" preserveAspectRatio="xMidYMid slice" clip-path="url(#eg-circle)"/>`,
        '</svg>',
      ].join('');

      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(svg);
    });
    return;
  }

  if (pathname === '/__edgeguard/dashboard') {
    return serveDashboard(res);
  }

  if (pathname === '/__edgeguard/health') {
    const upstreams = loadBalancer.getUpstreams();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      uptimeSec: Math.floor(process.uptime()),
      circuitBreaker: circuitBreaker.getStatus(),
      upstreams,
      targets: upstreams,
    }));
    return;
  }

  if (pathname === '/__edgeguard/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getDashboardPayload()));
    return;
  }

  if (pathname === '/__edgeguard/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify(getDashboardPayload({ type: 'init' }))}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  const fwResult = firewall.check(req);
  if (!fwResult.allowed) {
    const durationMs = Math.round(Date.now() - startTime);
    metrics.recordRequest(403, durationMs);

    const entry = {
      timestamp: new Date().toISOString(),
      method: req.method,
      url: fullPath,
      ip: fwResult.clientIP,
      userAgent: fwResult.userAgent,
      target: 'firewall',
      statusCode: 403,
      reason: fwResult.reason,
      latencyMs: durationMs,
    };
    pushRecentRequest(entry);
    logger.log({ event: 'FIREWALL_BLOCK', ...entry });

    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'Forbidden',
      message: 'Request blocked by EdgeGuard Firewall',
      reason: fwResult.reason,
    }));
    return;
  }

  const clientIP = fwResult.clientIP;
  if (!rateLimiter.allow(clientIP)) {
    const durationMs = Math.round(Date.now() - startTime);
    metrics.recordRequest(429, durationMs);

    const entry = {
      timestamp: new Date().toISOString(),
      method: req.method,
      url: fullPath,
      ip: clientIP,
      target: 'rate-limiter',
      statusCode: 429,
      latencyMs: durationMs,
    };
    pushRecentRequest(entry);
    logger.log({ event: 'RATE_LIMITED', ...entry });

    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Too Many Requests' }));
    return;
  }

  const target = loadBalancer.next();
  if (!target) {
    metrics.recordRequest(503, Math.round(Date.now() - startTime));
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Service Unavailable', message: 'No healthy upstream targets' }));
    return;
  }

  if (circuitBreaker.isOpen(target)) {
    metrics.recordRequest(503, Math.round(Date.now() - startTime));
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Service Unavailable', message: `Circuit open for ${target}` }));
    return;
  }

  proxyToUpstream(req, res, target, startTime);
});

const rawLB = loadBalancer.raw;
const lbForChecker =
  rawLB && Array.isArray(rawLB.targets)
    ? rawLB
    : {
        targets: targets.map((url) => ({ url, healthy: true })),
        setHealthy(target, healthy) {
          loadBalancer.setHealthy(target, healthy);
        },
      };

const healthChecker = resolveInstance(HealthCheckerMod, 'HealthChecker', [
  lbForChecker,
  {
    intervalMs: config.healthCheckIntervalMs || 10000,
    onResult: (target, healthy) => {
      const url = typeof target === 'string' ? target : target?.url;
      loadBalancer.setHealthy(url, healthy);
      broadcastSSE('health', { target: url, healthy, timestamp: new Date().toISOString() });
    },
  },
]);

if (healthChecker && typeof healthChecker.start === 'function') {
  try {
    healthChecker.start();
  } catch (err) {
    console.error('[healthChecker] start failed:', err.message);
  }
}

server.listen(PORT, () => {
  logger.log({ event: 'SERVER_START', port: PORT, targets });
  console.log(`[edgeguard] listening on http://localhost:${PORT}`);
  console.log(`[edgeguard] dashboard: http://localhost:${PORT}/__edgeguard/dashboard`);
});