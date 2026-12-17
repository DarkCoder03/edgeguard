class MetricsCollector {
  constructor() {
    this.totalRequests = 0;
    this.blockedRequests = 0;
    this.errorRequests = 0;
    this.statusCodes = new Map();
    this.latencies = [];
    this.maxSamples = 500;
  }

  recordRequest(statusCode, latencyMs) {
    this.totalRequests += 1;
    this.statusCodes.set(statusCode, (this.statusCodes.get(statusCode) || 0) + 1);

    if (statusCode === 429) this.blockedRequests += 1;
    if (statusCode >= 500) this.errorRequests += 1;

    this.latencies.push(latencyMs);
    if (this.latencies.length > this.maxSamples) {
      this.latencies.shift();
    }
  }

  getPercentile(p) {
    if (this.latencies.length === 0) return 0;
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
  }

  snapshot() {
    const avgLatency =
      this.latencies.length === 0
        ? 0
        : Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length);

    return {
      totalRequests: this.totalRequests,
      blockedRequests: this.blockedRequests,
      errorRequests: this.errorRequests,
      avgLatencyMs: avgLatency,
      p95LatencyMs: this.getPercentile(95),
      p99LatencyMs: this.getPercentile(99),
      statusCodes: Object.fromEntries(this.statusCodes),
    };
  }
}

module.exports = MetricsCollector;
