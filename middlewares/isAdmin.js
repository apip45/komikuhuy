/**
 * ===========================================
 * AF-Komik V2 - Legacy Admin Middleware Shim
 * ===========================================
 *
 * Re-exports canonical role middlewares from ./role.middleware
 * so any remaining imports verify req.user.role consistently.
 */

const { isAdmin, isAdminAPI } = require('./role.middleware');

module.exports = {
  isAdmin,
  isAdminAPI
};
