// src/slidingWindow.js

class SlidingWindowRateLimiter {
  constructor(config = {}) {
    this.windowMs = config.windowMs || 60000; // 1 minute default
    this.maxRequests = config.maxRequests || config.limit || 120;
    this.cleanupIntervalMs = config.cleanupIntervalMs || 60000;
    this.buckets = new Map();

    this.cleanupTimer = setInterval(() => this.cleanup(), this.cleanupIntervalMs);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  /**
   * Weighted sliding window calculation:
   * estimate = prevCount * (1 - elapsedRatio) + currCount
   */
  allow(key, now = Date.now()) {
    if (!key) return { allowed: true, remaining: this.maxRequests, resetMs: this.windowMs };

    const windowSize = this.windowMs;
    const currentWindowStart = Math.floor(now / windowSize) * windowSize;
    const prevWindowStart = currentWindowStart - windowSize;
    const elapsedInWindow = now - currentWindowStart;
    const prevWeight = Math.max(0, (windowSize - elapsedInWindow) / windowSize);

    let entry = this.buckets.get(key);
    if (!entry) {
      entry = {
        prevWindowStart,
        prevCount: 0,
        currWindowStart: currentWindowStart,
        currCount: 0,
      };
      this.buckets.set(key, entry);
    } else if (entry.currWindowStart !== currentWindowStart) {
      if (entry.currWindowStart === prevWindowStart) {
        entry.prevCount = entry.currCount;
      } else {
        entry.prevCount = 0;
      }
      entry.prevWindowStart = prevWindowStart;
      entry.currWindowStart = currentWindowStart;
      entry.currCount = 0;
    }

    const weightedCount = entry.prevCount * prevWeight + entry.currCount;
    if (weightedCount + 1 > this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((currentWindowStart + windowSize - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        limit: this.maxRequests,
        weightedCount: Number(weightedCount.toFixed(2)),
        retryAfterSec,
      };
    }

    entry.currCount += 1;
    const updatedWeighted = entry.prevCount * prevWeight + entry.currCount;

    return {
      allowed: true,
      remaining: Math.max(0, Math.floor(this.maxRequests - updatedWeighted)),
      limit: this.maxRequests,
      weightedCount: Number(updatedWeighted.toFixed(2)),
      retryAfterSec: 0,
    };
  }

  cleanup(now = Date.now()) {
    const staleBefore = now - this.windowMs * 2;
    for (const [key, entry] of this.buckets.entries()) {
      if (entry.currWindowStart < staleBefore) {
        this.buckets.delete(key);
      }
    }
  }

  destroy() {
    clearInterval(this.cleanupTimer);
  }
}

module.exports = SlidingWindowRateLimiter;