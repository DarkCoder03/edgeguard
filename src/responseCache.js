'use strict';
class ResponseCache {
  constructor(options = {}) {
    this.ttlMs = Number(options.ttlMs || 5000);
    this.maxEntries = Number(options.maxEntries || 200);
    this.store = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  makeKey(method, fullPath) { return `${String(method || 'GET').toUpperCase()}:${fullPath}`; }
  get(method, fullPath) {
    if (String(method || 'GET').toUpperCase() !== 'GET') return null;
    const e = this.store.get(this.makeKey(method, fullPath));
    if (!e) { this.misses += 1; return null; }
    if (Date.now() > e.expiresAt) { this.store.delete(this.makeKey(method, fullPath)); this.misses += 1; return null; }
    this.hits += 1;
    return e;
  }
  set(method, fullPath, payload) {
    if (String(method || 'GET').toUpperCase() !== 'GET') return;
    if (payload.statusCode < 200 || payload.statusCode >= 300) return;
    const k = this.makeKey(method, fullPath);
    if (this.store.size >= this.maxEntries) { const oldest = this.store.keys().next().value; if (oldest) this.store.delete(oldest); }
    this.store.set(k, { statusCode: payload.statusCode, headers: payload.headers, body: payload.body, expiresAt: Date.now() + this.ttlMs });
  }
  stats() {
    const total = this.hits + this.misses;
    return { entries: this.store.size, hits: this.hits, misses: this.misses, hitRate: total ? Number(((this.hits / total) * 100).toFixed(1)) : 0 };
  }
}
module.exports = ResponseCache;
