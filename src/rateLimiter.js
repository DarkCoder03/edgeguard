class TokenBucketRateLimiter {
  constructor({ capacity = 60, refillRate = 1 } = {}) {
    this.capacity = capacity;     // Max burst tokens
    this.refillRate = refillRate; // Tokens added per second
    this.buckets = new Map();
  }

  allowRequest(clientIp) {
    const now = Date.now();
    let bucket = this.buckets.get(clientIp);

    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefill: now };
      this.buckets.set(clientIp, bucket);
    }

    const elapsedSeconds = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSeconds * this.refillRate);
    bucket.lastRefill = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfter: 0,
      };
    }

    const retryAfter = Math.ceil((1 - bucket.tokens) / this.refillRate);
    return {
      allowed: false,
      remaining: 0,
      retryAfter,
    };
  }

  cleanup(maxIdleMs = 10 * 60 * 1000) {
    const now = Date.now();
    for (const [ip, bucket] of this.buckets.entries()) {
      if (now - bucket.lastRefill > maxIdleMs) {
        this.buckets.delete(ip);
      }
    }
  }
}

module.exports = TokenBucketRateLimiter;
