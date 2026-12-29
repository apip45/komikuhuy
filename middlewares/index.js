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

// HTTP performance, security headers, and rate limiting
const { compressionMiddleware } = require('./compression.middleware');
const { securityHeaders } = require('./security.middleware');
const {
  createRateLimiter,
  authWebLimiter,
  authApiLimiter,
  apiGeneralLimiter
} = require('./rateLimit.middleware');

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

  // Performance & security middlewares
  compressionMiddleware,
  securityHeaders,
  createRateLimiter,
  authWebLimiter,
  authApiLimiter,
  apiGeneralLimiter
};
