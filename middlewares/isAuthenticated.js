/**
 * ===========================================
 * AF-Komik V2 - Legacy Auth Middleware Shim
 * ===========================================
 *
 * Re-exports canonical auth middlewares from ./auth.middleware
 * so any remaining imports verify user existence and isActive status in MongoDB.
 */

const { isAuthenticated, isAuthenticatedAPI } = require('./auth.middleware');

module.exports = {
  isAuthenticated,
  isAuthenticatedAPI
};
