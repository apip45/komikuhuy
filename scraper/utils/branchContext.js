/**
 * ===========================================
 * AF-Komik Scraper - Branch Async Context
 * ===========================================
 *
 * Isolates per-branch runtime state (branchId, proxyManager, userAgent)
 * across async HTTP calls via Node.js AsyncLocalStorage without altering
 * scraper module function signatures.
 */

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

/**
 * Execute an async or sync function inside an isolated branch context.
 *
 * @param {Object} context
 * @param {number|string|null} context.branchId
 * @param {Object|null} [context.proxyManager=null]
 * @param {string|null} [context.userAgent=null]
 * @param {Function} fn
 * @returns {*}
 */
const runWithBranchContext = (context = {}, fn) => {
  const store = {
    ...context,
    branchId: context.branchId !== undefined ? context.branchId : null,
    proxyManager: context.proxyManager || null,
    userAgent: context.userAgent || null
  };
  return storage.run(store, fn);
};

/**
 * Get the current branch context store, or null if outside a branch.
 *
 * @returns {Object|null}
 */
const getBranchContext = () => storage.getStore() || null;

/**
 * Get the active branch ID, or null if outside a branch.
 *
 * @returns {number|string|null}
 */
const getActiveBranchId = () => {
  const ctx = storage.getStore();
  return ctx ? ctx.branchId : null;
};

/**
 * Get the log prefix for the active branch (e.g., "[B1] "), or empty string.
 *
 * @returns {string}
 */
const getBranchPrefix = () => {
  const ctx = storage.getStore();
  return ctx && ctx.branchId !== null && ctx.branchId !== undefined
    ? `[B${ctx.branchId}] `
    : '';
};

module.exports = {
  runWithBranchContext,
  getBranchContext,
  getActiveBranchId,
  getBranchPrefix
};
