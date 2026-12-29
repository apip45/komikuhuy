/**
 * ===========================================
 * AF-Komik V2 - In-Memory Rate Limit Middleware
 * ===========================================
 *
 * Lightweight, zero-dependency sliding window rate limiter optimized
 * for single-VPS deployments (capped Map + unref'd cleanup timer).
 */

const logger = require('../utils/smartLogger');

const DEFAULT_MAX_ENTRIES = 10000;

/**
 * Create a rate-limiting Express middleware.
 *
 * @param {Object} options
 * @param {number} options.windowMs - Window duration in milliseconds
 * @param {number} options.max - Max requests per window per client IP
 * @param {string} [options.message] - Default error message for JSON 429
 * @param {Function} [options.onLimit] - Custom handler (req, res) when limited
 * @param {Function} [options.skip] - Return true to bypass limiting for req
 * @param {number} [options.maxEntries] - Max tracked IP keys in memory
 * @returns {Function} Express middleware with .resetStore() helper
 */
const createRateLimiter = ({
  windowMs = 60 * 1000,
  max = 60,
  message = 'Terlalu banyak permintaan. Silakan coba lagi nanti.',
  onLimit = null,
  skip = null,
  maxEntries = DEFAULT_MAX_ENTRIES
} = {}) => {
  const store = new Map();

  // Periodic sweep of expired entries; unref so it never blocks shutdown/tests
  const cleanupIntervalMs = Math.max(30 * 1000, Math.min(windowMs, 5 * 60 * 1000));
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (now >= entry.resetAt) {
        store.delete(key);
      }
    }
  }, cleanupIntervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  const limiter = (req, res, next) => {
    if (typeof skip === 'function' && skip(req)) {
      return next();
    }

    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let entry = store.get(key);

    if (!entry || now >= entry.resetAt) {
      if (!entry && store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) {
          store.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + windowMs };
      store.set(key, entry);
    }

    entry.count += 1;

    const remaining = Math.max(0, max - entry.count);
    const resetSeconds = Math.ceil(entry.resetAt / 1000);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetSeconds));

    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));

      logger.audit('security.rate_limit_exceeded', {
        ip: key,
        method: req.method || null,
        path: req.originalUrl || req.path || null,
        limit: max,
        windowMs,
        retryAfter
      });

      if (typeof onLimit === 'function') {
        return onLimit(req, res, retryAfter);
      }

      return res.status(429).json({
        status: 'error',
        message,
        data: null
      });
    }

    return next();
  };

  limiter.resetStore = () => {
    store.clear();
  };

  return limiter;
};

const authWebLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Terlalu banyak percobaan. Silakan coba lagi beberapa menit lagi.',
  onLimit: (req, res) => {
    const isRegister = typeof req.path === 'string' && req.path.includes('register');
    const errorMsg = 'Terlalu banyak percobaan. Silakan coba lagi beberapa menit lagi.';
    if (isRegister) {
      return res.status(429).render('pages/register', {
        title: 'Register - AF-Komik',
        error: errorMsg
      });
    }
    return res.status(429).render('pages/login', {
      title: 'Login - AF-Komik',
      error: errorMsg,
      success: null,
      redirect: req.body?.redirect || ''
    });
  }
});

const authApiLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Terlalu banyak percobaan autentikasi. Coba lagi nanti.'
});

const apiGeneralLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: 'Terlalu banyak permintaan API. Coba lagi sebentar.',
  skip: (req) => req.path === '/health' || String(req.originalUrl || '').startsWith('/api/health')
});

module.exports = {
  createRateLimiter,
  authWebLimiter,
  authApiLimiter,
  apiGeneralLimiter
};
