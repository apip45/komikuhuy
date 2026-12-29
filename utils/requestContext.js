/**
 * ===========================================
 * AF-Komik V2 - Async Request Context
 * ===========================================
 *
 * Stores per-request correlation metadata (reqId, userId, username, ip)
 * using Node.js built-in AsyncLocalStorage so all downstream logs
 * automatically include request context without threading `req`.
 */

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

/**
 * Execute a function within a new isolated async request context.
 *
 * @param {Object} [initialContext={}] - Initial context metadata
 * @param {Function} fn - Callback to execute inside the context
 * @returns {*} Return value of fn
 */
const runWithContext = (initialContext = {}, fn) => {
  const store = initialContext && typeof initialContext === 'object'
    ? { ...initialContext }
    : {};
  return storage.run(store, fn);
};

/**
 * Get the current async request context object (empty object if outside a request).
 *
 * @returns {Object}
 */
const getContext = () => {
  return storage.getStore() || {};
};

/**
 * Merge additional metadata into the active async request context.
 *
 * @param {Object} [patch={}] - Fields to merge into the context
 * @returns {Object|null} Updated context store, or null if no active store
 */
const updateContext = (patch = {}) => {
  const store = storage.getStore();
  if (!store || !patch || typeof patch !== 'object') {
    return null;
  }
  Object.assign(store, patch);
  return store;
};

/**
 * Get the current request ID, or null if outside a request context.
 *
 * @returns {string|null}
 */
const getRequestId = () => {
  const store = storage.getStore();
  return store && store.reqId ? store.reqId : null;
};

module.exports = {
  runWithContext,
  getContext,
  updateContext,
  getRequestId
};
