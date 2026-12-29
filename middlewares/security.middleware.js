/**
 * ===========================================
 * AF-Komik V2 - Security Headers Middleware
 * ===========================================
 *
 * Sets standard HTTP security headers with zero external dependencies.
 * Keeps X-Frame-Options as SAMEORIGIN so /admin/scraper can embed
 * /admin/scraper/console inside an iframe.
 */

const securityHeaders = (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-XSS-Protection', '0');

  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  next();
};

module.exports = {
  securityHeaders
};
