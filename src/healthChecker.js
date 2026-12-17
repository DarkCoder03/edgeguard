const http = require('http');
const { logEvent } = require('./logger');

class HealthChecker {
  constructor(loadBalancer, { intervalMs = 10000, timeoutMs = 2000, path = '/' } = {}) {
    this.loadBalancer = loadBalancer;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.path = path;
    this.timer = null;
  }

  pingTarget(target) {
    return new Promise((resolve) => {
      const options = {
        hostname: target.url.hostname,
        port: target.url.port || 80,
        path: this.path,
        method: 'GET',
        timeout: this.timeoutMs,
      };

      const req = http.request(options, (res) => {
        res.resume(); // Drain response data to free memory
        resolve(res.statusCode < 500);
      });

      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });

      req.on('error', () => {
        resolve(false);
      });

      req.end();
    });
  }

  async checkAll() {
    for (const target of this.loadBalancer.targets) {
      const isUp = await this.pingTarget(target);
      const wasHealthy = target.healthy;
      target.lastChecked = Date.now();

      if (isUp) {
        this.loadBalancer.markSuccess(target.url.href);
        if (!wasHealthy) {
          logEvent('INFO', 'Upstream target recovered', { target: target.url.href });
        }
      } else {
        this.loadBalancer.markFailure(target.url.href);
        if (wasHealthy && !target.healthy) {
          logEvent('WARN', 'Upstream target marked unhealthy', { target: target.url.href });
        }
      }
    }
  }

  start() {
    if (this.timer) return;
    this.checkAll();
    this.timer = setInterval(() => this.checkAll(), this.intervalMs);
    logEvent('INFO', 'Active health checker started', { intervalMs: this.intervalMs });
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = HealthChecker;
