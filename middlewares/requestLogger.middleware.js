/**
 * ===========================================
 * AF-Komik V2 - Request Context & HTTP Logger Middleware
 * ===========================================
 *
 * - requestContextMiddleware: assigns/propagates X-Request-Id and initializes
 *   AsyncLocalStorage context for all downstream logs.
 * - httpLoggerMiddleware: structured HTTP access logging powered by pino-http
 *   with automatic level mapping (5xx=error, 4xx=warn, 2xx/3xx=info),
 *   noise filtering (/api/health, static assets), and safe serializers.
 */

const crypto = require('crypto');
const pinoHttp = require('pino-http');
const requestContext = require('../utils/requestContext');
const logger = require('../utils/smartLogger');

const REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{8,128}$/;

/**
 * Resolve a safe correlation request ID from incoming header or generate UUIDv4.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
const resolveRequestId = (req) => {
  const incoming = req && req.headers ? req.headers['x-request-id'] : null;
  if (typeof incoming === 'string') {
    const trimmed = incoming.trim();
    if (REQUEST_ID_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
};

/**
 * Skip auto access logging for health checks and static assets.
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
const shouldIgnoreAutoLog = (req) => {
  const rawUrl = String((req && (req.originalUrl || req.url)) || '');
  const pathname = rawUrl.split('?')[0];
  if (pathname === '/api/health' || pathname === '/favicon.ico') {
    return true;
  }
  return (
    pathname.startsWith('/css/') ||
    pathname.startsWith('/js/') ||
    pathname.startsWith('/images/')
  );
};

/**
 * Express middleware establishing AsyncLocalStorage request context
 * and setting the X-Request-Id response header.
 */
const requestContextMiddleware = (req, res, next) => {
  const reqId = resolveRequestId(req);
  req.id = reqId;
  res.setHeader('X-Request-Id', reqId);

  const ip = req.ip || req.socket?.remoteAddress || null;
  requestContext.runWithContext({ reqId, ip }, () => next());
};

/**
 * Factory creating the pino-http access logging middleware.
 * Accepts an optional custom Pino logger for unit testing.
 *
 * @param {import('pino').Logger|null} [customPinoLogger=null]
 * @returns {Function} Express middleware
 */
const createHttpLogger = (customPinoLogger = null) => {
  const targetPino = customPinoLogger || logger.pino;
  if (!targetPino) {
    return (req, res, next) => next();
  }

  return pinoHttp({
    logger: targetPino,
    genReqId: (req) => req.id || resolveRequestId(req),
    customLogLevel: (req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    autoLogging: {
      ignore: shouldIgnoreAutoLog
    },
    customProps: (req) => ({
      category: 'http',
      userId: req.user && req.user._id
        ? String(req.user._id)
        : (req.session && req.session.userId ? String(req.session.userId) : null)
    }),
    customSuccessMessage: (req, res) => `${req.method} ${req.originalUrl || req.url} ${res.statusCode}`,
    customErrorMessage: (req, res, err) =>
      `${req.method} ${req.originalUrl || req.url} ${res.statusCode} - ${err ? err.message : 'Request failed'}`,
    wrapSerializers: false,
    serializers: {
      req: (req) => ({
        method: req.method,
        url: req.originalUrl || req.url,
        remoteAddress: req.ip || req.socket?.remoteAddress || null,
        userAgent: (req.headers && req.headers['user-agent']) || null
      }),
      res: (res) => ({
        statusCode: res.statusCode
      })
    }
  });
};

const httpLoggerMiddleware = createHttpLogger();

module.exports = {
  requestContextMiddleware,
  httpLoggerMiddleware,
  createHttpLogger,
  resolveRequestId,
  shouldIgnoreAutoLog
};
