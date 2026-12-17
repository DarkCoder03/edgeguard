const http = require('http');

const TARGET_HOST = 'localhost';
const TARGET_PORT = 8081;
const PROXY_PORT = 8080;

const server = http.createServer((req, res) => {
  const start = Date.now();

  const options = {
    hostname: TARGET_HOST,
    port: TARGET_PORT,
    path: req.url,
    method: req.method,
    headers: req.headers,
  };

  const proxyReq = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });

    proxyRes.on('end', () => {
      console.log(`[DONE] ${req.method} ${req.url} -> ${proxyRes.statusCode} (${Date.now() - start}ms)`);
    });
  });

  proxyReq.on('error', (err) => {
    console.error(`[ERROR] ${err.message}`);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad Gateway: Target unreachable' }));
  });

  req.pipe(proxyReq, { end: true });
});

server.listen(PROXY_PORT, () => {
  console.log(`EdgeGuard running on http://localhost:${PROXY_PORT}`);
});