function formatTimestamp() {
  return new Date().toISOString();
}

function logRequest({ method, url, target, statusCode, latencyMs, clientIp }) {
  const entry = {
    time: formatTimestamp(),
    level: statusCode >= 500 ? 'ERROR' : statusCode >= 400 ? 'WARN' : 'INFO',
    clientIp,
    method,
    url,
    target,
    statusCode,
    latencyMs,
  };
  console.log(JSON.stringify(entry));
}

function logEvent(level, message, meta = {}) {
  console.log(JSON.stringify({
    time: formatTimestamp(),
    level,
    message,
    ...meta,
  }));
}

module.exports = { logRequest, logEvent };
