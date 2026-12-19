# EdgeGuard — Project Context

## Overview
- **Project:** EdgeGuard — Zero-dependency Node.js reverse proxy, load balancer, and API gateway.
- **Tech Stack:** Node.js (native `http` module), Server-Sent Events (SSE), pure HTML/CSS/SVG + Lucide icons.
- **Goal:** Systems-level resume-worthy project + consistent GitHub contribution streak.

## Current File Structure
- `config.json` — Proxy port & upstream targets configuration.
- `server.js` — Main proxy server wiring all modules, SSE stream (`/__edgeguard/events`), metrics (`/__edgeguard/metrics`), health (`/__edgeguard/health`), dashboard (`/__edgeguard/dashboard`), and in-memory `recentRequests` ring buffer (last 20 requests).
- `src/loadBalancer.js` — Round-robin load balancer with health tracking & failure counts.
- `src/rateLimiter.js` — Per-IP Token-Bucket rate limiter with periodic idle cleanup.
- `src/circuitBreaker.js` — Closed → Open → Half-Open state machine.
- `src/metrics.js` — In-memory metrics collector (total, 429 blocked, 5xx errors, avg, p95, p99 latency, status codes).
- `src/logger.js` — Structured JSON request & event logger.
- `src/healthChecker.js` — Active background upstream ping checker (every 10s).
- `public/dashboard.html` — Telemetry UI with:
  - Collapsible hover-rail sidebar (3 detached floating cards: logo/tagline, centered nav options, compact SSE/version footer).
  - Dark/Light mode toggle (saved in `localStorage`).
  - Directional slide-up / slide-down tab transitions (`Overview`, `Raw Metrics`, `Health`).
  - Balanced full-width layout (`max-width: 1480px; margin: 0 auto`).
  - KPI cards, SVG RPS sparkline, upstream target health cards, status code distribution bars, and Live Request Feed table.
- `test/dummyBackends.js` — Two local test backends (`:8081`, `:8082`).

## Pending / Next Modules to Build
1. **Config-Driven Bot & IP Firewall (`src/firewall.js`)** — Block suspicious User-Agents & blacklisted IPs with `403 Forbidden`.
2. **Sliding-Window Rate Limiter (`src/slidingWindow.js`)** — Alternative algorithm to Token-Bucket.
3. **Load Testing & Benchmark Script (`test/loadTest.js`)** — Concurrent request benchmarking for `README.md`.
4. **Custom PNG Logo** — Drop into `public/logo.png` and wire into `.logo-slot` in `dashboard.html`.
5. **README.md** — Architecture diagram, features, benchmark numbers, and dashboard screenshots.



Yeh mera EdgeGuard project hai, yahan se aage continue karte hain — next module [firewall / loadTest / slidingWindow] banao.