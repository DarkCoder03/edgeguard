const { URL } = require('url');

class LoadBalancer {
  constructor(targets = []) {
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new Error('LoadBalancer requires at least one upstream target');
    }
    this.targets = targets.map((t) => ({
      url: new URL(t),
      healthy: true,
      failures: 0,
      lastChecked: Date.now(),
    }));
    this.currentIndex = 0;
  }

  getNextTarget() {
    const healthyTargets = this.targets.filter((t) => t.healthy);
    if (healthyTargets.length === 0) {
      return null;
    }

    const target = healthyTargets[this.currentIndex % healthyTargets.length];
    this.currentIndex = (this.currentIndex + 1) % healthyTargets.length;
    return target;
  }

  markFailure(targetUrl) {
    const target = this.targets.find((t) => t.url.href === targetUrl);
    if (!target) return;
    target.failures += 1;
    if (target.failures >= 3) {
      target.healthy = false;
    }
  }

  markSuccess(targetUrl) {
    const target = this.targets.find((t) => t.url.href === targetUrl);
    if (!target) return;
    target.failures = 0;
    target.healthy = true;
  }

  getStatus() {
    return this.targets.map((t) => ({
      url: t.url.href,
      healthy: t.healthy,
      failures: t.failures,
      lastChecked: t.lastChecked,
    }));
  }
}

module.exports = LoadBalancer;
