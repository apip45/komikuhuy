/**
 * ===========================================
 * AF-Komik V2 - Middlewares Index
 * ===========================================
 * 
 * Central export point for all middleware modules.
 * Import all middlewares from this file for convenience.
 * 
 * Usage:
 * const { isAuthenticated, isAdmin } = require('./middlewares');
 */

// Authentication middlewares - check if user is logged in
const { 
  isAuthenticated, 
  isAuthenticatedAPI,
  attachUser,
  redirectIfAuthenticated
} = require('./auth.middleware');

// Role/Authorization middlewares - check if user has required role
const { 
  isAdmin, 
  isAdminAPI, 
  hasRole,
  hasRoleAPI
} = require('./role.middleware');

// HTTP performance, security headers, rate limiting, and request logging
const { compressionMiddleware } = require('./compression.middleware');
const { securityHeaders } = require('./security.middleware');
const {
  createRateLimiter,
  authWebLimiter,
  authApiLimiter,
  apiGeneralLimiter
} = require('./rateLimit.middleware');
const {
  requestContextMiddleware,
  httpLoggerMiddleware,
  createHttpLogger
} = require('./requestLogger.middleware');

module.exports = {
  // Authentication middlewares
  isAuthenticated,
  isAuthenticatedAPI,
  attachUser,
  redirectIfAuthenticated,
  
  // Authorization middlewares
  isAdmin,
  isAdminAPI,
  hasRole,
  hasRoleAPI,

  // Performance, security, and logging middlewares
  compressionMiddleware,
  securityHeaders,
  createRateLimiter,
  authWebLimiter,
  authApiLimiter,
  apiGeneralLimiter,
  requestContextMiddleware,
  httpLoggerMiddleware,
  createHttpLogger
};
