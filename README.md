# EdgeGuard

A lightweight, zero-dependency HTTP reverse proxy, load balancer, and API gateway built with Node.js.

## Features
- **HTTP Reverse Proxy:** Streams incoming requests directly to upstream servers using Node.js native `http` piping.
- **Latency Logging:** Tracks and logs upstream response status codes and turnaround time per request.
- **Graceful Error Handling:** Returns structured `502 Bad Gateway` JSON responses when upstream targets are unreachable.

## Quick Start

### Prerequisites
- Node.js (v18+ recommended)

### Run Locally
1. Clone the repository:
   ```bash
   git clone [https://github.com/DarkCoder03/edgeguard.git](https://github.com/DarkCoder03/edgeguard.git)
   cd edgeguard