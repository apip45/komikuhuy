/**
 * ===========================================
 * AF-Komik V2 - Logger Configuration (Pino)
 * ===========================================
 *
 * Structured JSON logging powered by Pino with:
 * - Native sensitive-field redaction
 * - Safe Error/Axios serialization
 * - Automatic AsyncLocalStorage request context (reqId, userId, username)
 * - Daily + size-based file rotation via pino-roll (app, error, audit)
 * - Single colored pretty terminal output in development via pino-pretty
 */

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const requestContext = require('../utils/requestContext');

const NODE_ENV = process.env.NODE_ENV || 'development';
const isProduction = NODE_ENV === 'production';
const isTest = NODE_ENV === 'test';

const VALID_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);
const requestedLevel = String(process.env.LOG_LEVEL || (isProduction ? 'info' : 'debug')).trim().toLowerCase();
const logLevel = VALID_LEVELS.has(requestedLevel) ? requestedLevel : (isProduction ? 'info' : 'debug');

const logsDir = path.resolve(process.cwd(), process.env.LOG_DIR || 'logs');
const maxSize = process.env.LOG_MAX_SIZE || '10m';
const retentionDays = Math.max(1, parseInt(process.env.LOG_RETENTION_DAYS, 10) || 14);
const errorRetentionDays = Math.max(1, parseInt(process.env.LOG_ERROR_RETENTION_DAYS, 10) || 30);

if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

// Sensitive field paths redacted to [REDACTED] before serialization
const REDACT_PATHS = [
  'password',
  'confirmPassword',
  'currentPassword',
  'newPassword',
  'token',
  'secret',
  'apiKey',
  'cookie',
  'authorization',
  '*.password',
  '*.confirmPassword',
  '*.currentPassword',
  '*.newPassword',
  '*.token',
  '*.secret',
  '*.apiKey',
  '*.cookie',
  '*.authorization',
  'req.headers.cookie',
  'req.headers.authorization',
  'res.headers["set-cookie"]',
  'headers.cookie',
  'headers.authorization',
  'err.config.headers.Cookie',
  'err.config.headers.Authorization',
  'err.config.headers.cookie',
  'err.config.headers.authorization'
];

/**
 * Safe error serializer that prevents bulky or credential-bearing
 * Axios config/request/response objects from leaking into log files.
 *
 * @param {Error|any} err
 * @returns {Object}
 */
const errSerializer = (err) => {
  if (!err || typeof err !== 'object') {
    return err;
  }

  const serialized = pino.stdSerializers.err(err);
  const safeErr = {
    type: serialized.type || err.name || 'Error',
    message: serialized.message || err.message || String(err),
    stack: serialized.stack || err.stack
  };

  if (err.code !== undefined) safeErr.code = err.code;
  if (err.statusCode !== undefined) safeErr.statusCode = err.statusCode;
  if (err.errno !== undefined) safeErr.errno = err.errno;
  if (err.sqlState !== undefined) safeErr.sqlState = err.sqlState;
  if (err.sqlMessage !== undefined) safeErr.sqlMessage = err.sqlMessage;

  if (err.response && err.response.status !== undefined) {
    safeErr.httpStatus = err.response.status;
  }

  return safeErr;
};

/**
 * Build base Pino options shared across primary, audit, and test loggers.
 * Note: Do NOT add formatters.level here because Pino v10 disallows custom
 * level formatters when using pino.transport({ targets: [...] }).
 *
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
const createBaseOptions = (overrides = {}) => ({
  level: overrides.level || logLevel,
  base: {
    service: 'af-komik-v2',
    env: NODE_ENV
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: REDACT_PATHS,
    censor: '[REDACTED]'
  },
  serializers: {
    err: errSerializer
  },
  mixin() {
    const ctx = requestContext.getContext();
    const out = {};
    if (ctx.reqId != null) out.reqId = ctx.reqId;
    if (ctx.userId != null) out.userId = String(ctx.userId);
    if (ctx.username != null) out.username = ctx.username;
    return out;
  },
  ...overrides
});

/**
 * Create the primary application Pino logger.
 *
 * @param {Object|null} [customDestination=null] - Optional stream for unit tests
 * @returns {import('pino').Logger}
 */
const createPinoLogger = (customDestination = null) => {
  if (customDestination) {
    return pino(createBaseOptions(), customDestination);
  }

  if (isTest) {
    return pino(
      createBaseOptions(),
      pino.destination({
        dest: path.join(logsDir, 'app.test.log'),
        mkdir: true,
        sync: true
      })
    );
  }

  const targets = [
    {
      target: 'pino-roll',
      level: logLevel,
      options: {
        file: path.join(logsDir, 'app'),
        frequency: 'daily',
        dateFormat: 'yyyy-MM-dd',
        size: maxSize,
        extension: '.log',
        mkdir: true,
        limit: {
          count: retentionDays,
          removeOtherLogFiles: true
        }
      }
    },
    {
      target: 'pino-roll',
      level: 'error',
      options: {
        file: path.join(logsDir, 'error'),
        frequency: 'daily',
        dateFormat: 'yyyy-MM-dd',
        size: maxSize,
        extension: '.log',
        mkdir: true,
        limit: {
          count: errorRetentionDays,
          removeOtherLogFiles: true
        }
      }
    }
  ];

  if (!isProduction) {
    targets.push({
      target: 'pino-pretty',
      level: logLevel,
      options: {
        colorize: true,
        translateTime: 'SYS:yyyy-mm-dd HH:MM:ss',
        ignore: 'pid,hostname'
      }
    });
  }

  return pino(createBaseOptions(), pino.transport({ targets }));
};

/**
 * Create the dedicated security/audit Pino logger.
 *
 * @param {Object|null} [customDestination=null] - Optional stream for unit tests
 * @returns {import('pino').Logger}
 */
const createAuditLogger = (customDestination = null) => {
  if (customDestination) {
    return pino(createBaseOptions({ level: 'info' }), customDestination);
  }

  if (isTest) {
    return pino(
      createBaseOptions({ level: 'info' }),
      pino.destination({
        dest: path.join(logsDir, 'audit.test.log'),
        mkdir: true,
        sync: true
      })
    );
  }

  return pino(
    createBaseOptions({ level: 'info' }),
    pino.transport({
      target: 'pino-roll',
      level: 'info',
      options: {
        file: path.join(logsDir, 'audit'),
        frequency: 'daily',
        dateFormat: 'yyyy-MM-dd',
        size: maxSize,
        extension: '.log',
        mkdir: true,
        limit: {
          count: errorRetentionDays,
          removeOtherLogFiles: true
        }
      }
    })
  );
};

const baseLogger = createPinoLogger();
const auditLogger = createAuditLogger();

/**
 * Flush buffered log records before process shutdown.
 *
 * @returns {Promise<void>}
 */
const flushLogs = () => {
  const flushOne = (inst) => new Promise((resolve) => {
    try {
      if (!inst || typeof inst.flush !== 'function') {
        return resolve();
      }
      if (inst.flush.length >= 1) {
        inst.flush(() => resolve());
      } else {
        inst.flush();
        setImmediate(resolve);
      }
    } catch (e) {
      resolve();
    }
  });

  return Promise.all([flushOne(baseLogger), flushOne(auditLogger)]).then(() => undefined);
};

const configMeta = {
  engine: 'pino',
  environment: NODE_ENV,
  isDevelopment: !isProduction,
  isProduction,
  isTest,
  level: logLevel,
  logsDir,
  maxSize,
  retentionDays,
  errorRetentionDays
};

module.exports = {
  logger: baseLogger,
  auditLogger,
  createPinoLogger,
  createAuditLogger,
  flushLogs,
  REDACT_PATHS,
  errSerializer,
  configMeta
};
