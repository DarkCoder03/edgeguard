// test/loadTest.js
const http = require('http');

const config = require('../config.json');

const PORT = config.port || config.proxyPort || 8080;
const TOTAL_REQUESTS = Number(process.env.REQUESTS || 1000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 50);
const TARGET_PATH = process.env.PATH_URL || '/';
const INCLUDE_BOT_PROBES = process.env.WITH_BOTS === '1';

const latencies = [];
const statusCounts = {};
let networkErrors = 0;

function recordStatus(code) {
  statusCounts[code] = (statusCounts[code] || 0) + 1;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function sendRequest(i) {
  return new Promise((resolve) => {
    const isBotProbe = INCLUDE_BOT_PROBES && i % 10 === 0;
    const headers = {
      'User-Agent': isBotProbe ? 'sqlmap/1.7' : 'EdgeGuardLoadTest/1.0',
      'X-Forwarded-For': `10.0.0.${(i % 25) + 1}`,
    };

    const start = performance.now();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: TARGET_PATH,
        method: 'GET',
        headers,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          const durationMs = performance.now() - start;
          latencies.push(durationMs);
          recordStatus(res.statusCode || 0);
          resolve();
        });
      }
    );

    req.on('error', () => {
      networkErrors += 1;
      resolve();
    });

    req.end();
  });
}

async function run() {
  console.log(
    `[loadTest] target=http://127.0.0.1:${PORT}${TARGET_PATH} requests=${TOTAL_REQUESTS} concurrency=${CONCURRENCY} withBots=${INCLUDE_BOT_PROBES}`
  );

  let nextIndex = 0;
  const startedAt = performance.now();

  async function worker() {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= TOTAL_REQUESTS) break;
      await sendRequest(current);
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, TOTAL_REQUESTS) }, () => worker());
  await Promise.all(workers);

  const elapsedSec = (performance.now() - startedAt) / 1000;
  const rps = elapsedSec > 0 ? TOTAL_REQUESTS / elapsedSec : 0;
  const avgMs = latencies.length
    ? latencies.reduce((a, b) => a + b, 0) / latencies.length
    : 0;

  const summary = {
    totalRequests: TOTAL_REQUESTS,
    concurrency: CONCURRENCY,
    durationSec: Number(elapsedSec.toFixed(2)),
    rps: Number(rps.toFixed(2)),
    avgLatencyMs: Number(avgMs.toFixed(2)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    statusCounts,
    networkErrors,
  };

  console.log('\n=== EdgeGuard Benchmark Summary ===');
  console.log(JSON.stringify(summary, null, 2));
}

run().catch((err) => {
  console.error('[loadTest] failed:', err);
  process.exit(1);
});