/**
 * ===========================================
 * AF-Komik V2 - Smart Logger (Pino Adapter)
 * ===========================================
 *
 * Backward-compatible wrapper around the centralized Pino logger.
 * Preserves existing logger.info(message, meta) signatures across all
 * controllers, services, and models while routing through Pino with:
 * - Zero duplicate console logging (single pino-pretty target in dev)
 * - Automatic AsyncLocalStorage reqId/userId context via mixin
 * - Native sensitive-field redaction
 * - Dedicated security/audit logging via logger.audit(event, meta)
 */

let baseLogger = null;
let auditLogger = null;
let flushLogs = async () => {};
let configMeta = {
  engine: 'pino',
  environment: process.env.NODE_ENV || 'development',
  isDevelopment: (process.env.NODE_ENV || 'development') !== 'production',
  isProduction: process.env.NODE_ENV === 'production',
  level: process.env.LOG_LEVEL || 'info',
  logsDir: process.env.LOG_DIR || 'logs',
  maxSize: process.env.LOG_MAX_SIZE || '10m',
  retentionDays: parseInt(process.env.LOG_RETENTION_DAYS, 10) || 14,
  errorRetentionDays: parseInt(process.env.LOG_ERROR_RETENTION_DAYS, 10) || 30
};
let loggerInitialized = false;

try {
  const loggerConfig = require('../config/logger');
  baseLogger = loggerConfig.logger;
  auditLogger = loggerConfig.auditLogger;
  flushLogs = loggerConfig.flushLogs;
  configMeta = loggerConfig.configMeta;
  loggerInitialized = Boolean(baseLogger);
} catch (error) {
  console.error('[SMART_LOGGER] Failed to initialize Pino logger:', error.message);
  loggerInitialized = false;
}

/**
 * Normalize legacy (message, meta) arguments into Pino's (mergingObj, msg) pair.
 *
 * @param {*} message
 * @param {*} meta
 * @returns {{ mergingObj: Object, safeMessage: string }}
 */
const normalizeLogArgs = (message, meta) => {
  let mergingObj = {};
  let safeMessage;

  if (message instanceof Error) {
    mergingObj = { err: message };
    safeMessage = message.message || message.name || 'Error';
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      mergingObj = { ...meta, err: message };
    } else if (meta !== undefined && meta !== null) {
      mergingObj.detail = meta;
    }
    return { mergingObj, safeMessage };
  }

  safeMessage = message == null
    ? '[No message]'
    : (typeof message === 'string' ? message : String(message));

  if (meta instanceof Error) {
    mergingObj = { err: meta };
  } else if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    mergingObj = meta;
  } else if (meta !== undefined && meta !== null) {
    mergingObj = { detail: meta };
  }

  return { mergingObj, safeMessage };
};

/**
 * Fallback writer used only if Pino initialization failed.
 */
const writeFallback = (level, safeMessage, mergingObj) => {
  const method = (level === 'error' || level === 'fatal')
    ? 'error'
    : (level === 'warn' ? 'warn' : 'log');
  try {
    console[method](`[${level.toUpperCase()}] ${safeMessage}`, mergingObj);
  } catch (e) {
    console[method](`[${level.toUpperCase()}] ${safeMessage}`);
  }
};

/**
 * Emit a log record through Pino (exact 2-arg call prevents printf parsing).
 */
const emit = (target, level, bindings, message, meta) => {
  const { mergingObj, safeMessage } = normalizeLogArgs(message, meta);
  const payload = bindings ? { ...bindings, ...mergingObj } : mergingObj;

  if (!loggerInitialized || !target || typeof target[level] !== 'function') {
    writeFallback(level, safeMessage, payload);
    return;
  }

  try {
    target[level](payload, safeMessage);
  } catch (error) {
    writeFallback(level, safeMessage, payload);
  }
};

const createAdapter = (targetLogger, bindings = null) => ({
  debug(message, meta) {
    emit(targetLogger, 'debug', bindings, message, meta);
  },

  info(message, meta) {
    emit(targetLogger, 'info', bindings, message, meta);
  },

  warn(message, meta) {
    emit(targetLogger, 'warn', bindings, message, meta);
  },

  error(message, meta) {
    emit(targetLogger, 'error', bindings, message, meta);
  },

  fatal(message, meta) {
    emit(targetLogger, 'fatal', bindings, message, meta);
  },

  http(message, meta) {
    const httpBindings = bindings ? { ...bindings, category: 'http' } : { category: 'http' };
    emit(targetLogger, 'info', httpBindings, message, meta);
  },

  audit(event, meta = {}) {
    const eventName = event == null ? 'unknown_event' : String(event);
    const metaObj = (meta && typeof meta === 'object' && !Array.isArray(meta))
      ? meta
      : (meta != null ? { detail: meta } : {});
    const payload = {
      ...(bindings || {}),
      category: 'audit',
      event: eventName,
      ...metaObj
    };

    if (!loggerInitialized || !auditLogger) {
      writeFallback('info', eventName, payload);
      return;
    }

    try {
      auditLogger.info(payload, eventName);
      if (baseLogger) {
        baseLogger.info(payload, eventName);
      }
    } catch (error) {
      writeFallback('info', eventName, payload);
    }
  },

  child(childBindings = {}) {
    const merged = bindings ? { ...bindings, ...childBindings } : { ...childBindings };
    return createAdapter(targetLogger, merged);
  },

  flush() {
    return flushLogs();
  },

  getConfig() {
    return {
      ...configMeta,
      pinoEnabled: loggerInitialized
    };
  },

  isHealthy() {
    return loggerInitialized && baseLogger != null;
  },

  pino: targetLogger
});

const smartLogger = createAdapter(baseLogger);

module.exports = smartLogger;
