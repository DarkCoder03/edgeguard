// src/firewall.js

class Firewall {
  constructor(config = {}) {
    this.enabled = Boolean(config.enabled);
    this.blockedIPs = new Set(
      (config.blockedIPs || []).map((ip) => this.normalizeIP(ip))
    );
    this.blockedUserAgents = (config.blockedUserAgents || []).map((ua) =>
      ua.toLowerCase()
    );
    this.allowEmptyUserAgent =
      config.allowEmptyUserAgent !== undefined
        ? Boolean(config.allowEmptyUserAgent)
        : true;
  }

  /**
   * Normalizes IP addresses (strips IPv6-mapped IPv4 prefix like ::ffff:)
   */
  normalizeIP(ip) {
    if (!ip) return '';
    return ip.trim().replace(/^::ffff:/, '');
  }

  /**
   * Extracts client IP from headers or socket
   */
  getClientIP(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
      return this.normalizeIP(forwarded.split(',')[0]);
    }
    return this.normalizeIP(req.socket?.remoteAddress || '');
  }

  /**
   * Evaluates an incoming HTTP request against firewall rules.
   * Returns { allowed: true } or { allowed: false, reason, clientIP, userAgent }
   */
  check(req) {
    const clientIP = this.getClientIP(req);
    const userAgent = (req.headers['user-agent'] || '').trim();

    if (!this.enabled) {
      return { allowed: true, clientIP, userAgent };
    }

    // 1. Check IP blacklist (O(1) Set lookup)
    if (this.blockedIPs.has(clientIP)) {
      return {
        allowed: false,
        reason: 'BLOCKED_IP',
        clientIP,
        userAgent,
      };
    }

    // 2. Check empty User-Agent
    if (!userAgent && !this.allowEmptyUserAgent) {
      return {
        allowed: false,
        reason: 'EMPTY_USER_AGENT',
        clientIP,
        userAgent: '(empty)',
      };
    }

    // 3. Check User-Agent signatures (case-insensitive substring match)
    const lowerUA = userAgent.toLowerCase();
    for (const signature of this.blockedUserAgents) {
      if (lowerUA.includes(signature)) {
        return {
          allowed: false,
          reason: `BLOCKED_USER_AGENT:${signature}`,
          clientIP,
          userAgent,
        };
      }
    }

    return { allowed: true, clientIP, userAgent };
  }

  /**
   * Dynamically reload rules at runtime without restarting the proxy
   */
  updateRules(config = {}) {
    this.enabled = Boolean(config.enabled);
    this.blockedIPs = new Set(
      (config.blockedIPs || []).map((ip) => this.normalizeIP(ip))
    );
    this.blockedUserAgents = (config.blockedUserAgents || []).map((ua) =>
      ua.toLowerCase()
    );
    if (config.allowEmptyUserAgent !== undefined) {
      this.allowEmptyUserAgent = Boolean(config.allowEmptyUserAgent);
    }
  }
}

module.exports = Firewall;