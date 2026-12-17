const http = require('http');

function createBackend(port, name) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      server: name,
      port,
      method: req.method,
      path: req.url,
      timestamp: new Date().toISOString(),
    }, null, 2));
  });

  server.listen(port, () => {
    console.log(`[${name}] listening on http://localhost:${port}`);
  });
}

createBackend(8081, 'backend-1');
createBackend(8082, 'backend-2');
