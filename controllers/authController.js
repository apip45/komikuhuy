/**
 * ===========================================
 * AF-Komik V2 - Authentication Controller
 * ===========================================
 * 
 * Handles all authentication-related operations:
 * - User registration
 * - User login
 * - User logout
 * - Session management
 * 
 * This controller provides both:
 * - Web routes (EJS views with redirects)
 * - API routes (JSON responses)
 * 
 * Security Features:
 * - Password hashing with bcrypt (handled in User model)
 * - Session-based authentication
 * - Input validation
 * - Brute force protection (future)
 * 
 * Session Data Structure:
 * req.session = {
 *   userId: ObjectId,      // MongoDB user ID
 *   userRole: string,      // 'user' or 'admin'
 *   username: string,      // User's username
 *   returnTo: string       // URL to redirect after login (optional)
 * }
 */

const User = require('../models/mongo/User');
const logger = require('../utils/smartLogger');
const { 
  successResponse, 
  errorResponse, 
  created, 
  badRequest, 
  unauthorized, 
  conflict, 
  serverError 
} = require('../utils/apiResponse');

/**
 * Validate and sanitize redirect target so only internal app paths are allowed.
 * Rejects protocol-relative URLs, external origins, control chars, and auth pages.
 *
 * @param {any} rawPath - Candidate redirect path
 * @returns {string|null} Safe internal path or null
 */
const getSafeRedirectPath = (rawPath) => {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('/')) return null;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
  if (/[\r\n]/.test(trimmed)) return null;
  if (/^\/(login|register)(\/|\?|$)/i.test(trimmed)) return null;
  return trimmed;
};

// ===========================================
// WEB CONTROLLERS (EJS Views)
// ===========================================

/**
 * Render login page
 * 
 * @route GET /login
 * @access Public
 */
const getLoginPage = (req, res) => {
  logger.debug('[AUTH] Rendering login page');
  
  // If already logged in, redirect to home or intended destination
  if (req.session && req.session.userId) {
    logger.debug('[AUTH] User already logged in, redirecting to home');
    const safeTarget = getSafeRedirectPath(req.query.redirect) || '/';
    return res.redirect(safeTarget);
  }
  
  // Get any flash messages or errors
  const error = req.query.error || null;
  const success = req.query.success || null;
  const redirect = getSafeRedirectPath(req.query.redirect) || getSafeRedirectPath(req.session?.returnTo) || '';
  
  res.render('pages/login', {
    title: 'Login - AF-Komik',
    error: error,
    success: success,
    redirect: redirect
  });
};

/**
 * Render registration page
 * 
 * @route GET /register
 * @access Public
 */
const getRegisterPage = (req, res) => {
  logger.debug('[AUTH] Rendering registration page');
  
  // If already logged in, redirect to home
  if (req.session && req.session.userId) {
    logger.debug('[AUTH] User already logged in, redirecting to home');
    return res.redirect('/');
  }
  
  // Get any flash messages or errors
  const error = req.query.error || null;
  
  res.render('pages/register', {
    title: 'Register - AF-Komik',
    error: error
  });
};

/**
 * Handle user registration (Web)
 * 
 * @route POST /register
 * @access Public
 * 
 * Flow:
 * 1. Validate input fields
 * 2. Check if email/username already exists
 * 3. Create new user (password hashed automatically)
 * 4. Log in the user (create session)
 * 5. Redirect to home page
 */
const registerWeb = async (req, res) => {
  logger.debug('[AUTH] Processing web registration...');
  
  try {
    const { username, email, password, confirmPassword } = req.body;
    
    // ===========================================
    // Input Validation
    // ===========================================
    
    // Check required fields
    if (!username || !email || !password || !confirmPassword) {
      logger.debug('[AUTH] ✗ Registration failed: Missing required fields');
      return res.redirect('/register?error=' + encodeURIComponent('All fields are required'));
    }
    
    // Check password confirmation
    if (password !== confirmPassword) {
      logger.debug('[AUTH] ✗ Registration failed: Passwords do not match');
      return res.redirect('/register?error=' + encodeURIComponent('Passwords do not match'));
    }
    
    // Check password length
    if (password.length < 8) {
      logger.debug('[AUTH] ✗ Registration failed: Password too short');
      return res.redirect('/register?error=' + encodeURIComponent('Password must be at least 8 characters'));
    }
    
    // ===========================================
    // Check Existing Users
    // ===========================================
    
    // Check if email already exists
    const emailExists = await User.emailExists(email);
    if (emailExists) {
      logger.debug('[AUTH] ✗ Registration failed: Email already exists');
      logger.warn(`Registration attempt with existing email: ${email}`);
      return res.redirect('/register?error=' + encodeURIComponent('Email is already registered'));
    }
    
    // Check if username already exists
    const usernameExists = await User.usernameExists(username);
    if (usernameExists) {
      logger.debug('[AUTH] ✗ Registration failed: Username already exists');
      logger.warn(`Registration attempt with existing username: ${username}`);
      return res.redirect('/register?error=' + encodeURIComponent('Username is already taken'));
    }
    
    // ===========================================
    // Create New User
    // ===========================================
    
    logger.debug(`[AUTH] Creating new user: ${username}`);
    
    const newUser = await User.create({
      username: username.trim(),
      email: email.trim().toLowerCase(),
      password: password, // Will be hashed by pre-save middleware
      role: 'user',
      isActive: true,
      profile: {
        displayName: username
      }
    });
    
    logger.debug(`[AUTH] ✓ User created successfully: ${newUser._id}`);
    logger.info(`New user registered: ${username} (${email})`);
    
    // ===========================================
    // Create Session (Auto Login)
    // ===========================================
    
    req.session.userId = newUser._id;
    req.session.userRole = newUser.role;
    req.session.username = newUser.username;
    
    logger.debug(`[AUTH] ✓ Session created for new user: ${newUser._id}`);
    logger.info(`Session created for user: ${username}`);
    
    // Update last login
    await newUser.updateLastLogin();
    logger.audit('auth.register', {
      channel: 'web',
      userId: String(newUser._id),
      username: newUser.username,
      ip: req.ip || null
    });
    
    // Redirect to home page
    res.redirect('/?success=' + encodeURIComponent('Welcome to AF-Komik!'));
    
  } catch (error) {
    logger.error('[AUTH] ✗ Registration error:', error.message);
    logger.error('Registration error:', error);
    
    // Handle mongoose validation errors
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(e => e.message);
      return res.redirect('/register?error=' + encodeURIComponent(messages.join(', ')));
    }
    
    // Handle duplicate key errors
    if (error.code === 11000) {
      return res.redirect('/register?error=' + encodeURIComponent('Username or email already exists'));
    }
    
    res.redirect('/register?error=' + encodeURIComponent('Registration failed. Please try again.'));
  }
};

/**
 * Handle user login (Web)
 * 
 * @route POST /login
 * @access Public
 * 
 * Flow:
 * 1. Validate input
 * 2. Find user by email or username
 * 3. Verify password
 * 4. Create session
 * 5. Redirect to intended destination or home
 */
const loginWeb = async (req, res) => {
  logger.debug('[AUTH] Processing web login...');
  
  try {
    const { email, password, remember, redirect } = req.body;
    const safeRedirect = getSafeRedirectPath(redirect);
    const buildLoginErrorUrl = (msg) => {
      const qs = `error=${encodeURIComponent(msg)}`;
      return safeRedirect ? `/login?${qs}&redirect=${encodeURIComponent(safeRedirect)}` : `/login?${qs}`;
    };
    
    // ===========================================
    // Input Validation
    // ===========================================
    
    if (!email || !password) {
      logger.debug('[AUTH] ✗ Login failed: Missing credentials');
      return res.redirect(buildLoginErrorUrl('Email and password are required'));
    }
    
    // ===========================================
    // Find User
    // ===========================================
    
    // Find user by email or username (email field accepts both)
    logger.debug(`[AUTH] Looking up user: ${email}`);
    const user = await User.findByCredentials(email);
    
    if (!user) {
      logger.warn(`Failed login attempt - user not found: ${email}`);
      logger.audit('auth.login_failed', {
        channel: 'web',
        identifier: String(email || '').trim().toLowerCase(),
        reason: 'user_not_found',
        ip: req.ip || null
      });
      return res.redirect(buildLoginErrorUrl('Invalid email or password'));
    }
    
    // Check if account is active
    if (!user.isActive) {
      logger.warn(`Login attempt on deactivated account: ${email}`);
      logger.audit('auth.login_failed', {
        channel: 'web',
        userId: String(user._id),
        username: user.username,
        reason: 'account_deactivated',
        ip: req.ip || null
      });
      return res.redirect(buildLoginErrorUrl('Your account has been deactivated'));
    }
    
    // ===========================================
    // Verify Password
    // ===========================================
    
    logger.debug('[AUTH] Verifying password...');
    const isPasswordValid = await user.comparePassword(password);
    
    if (!isPasswordValid) {
      logger.warn(`Failed login attempt - wrong password: ${email}`);
      logger.audit('auth.login_failed', {
        channel: 'web',
        userId: String(user._id),
        username: user.username,
        reason: 'invalid_password',
        ip: req.ip || null
      });
      return res.redirect(buildLoginErrorUrl('Invalid email or password'));
    }
    
    // ===========================================
    // Create Session
    // ===========================================
    
    logger.debug(`[AUTH] ✓ Password verified for user: ${user.username}`);
    
    // Store user data in session
    req.session.userId = user._id;
    req.session.userRole = user.role;
    req.session.username = user.username;
    
    // Handle "Remember Me" option
    if (remember) {
      // Extend session to 30 days
      req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000; // 30 days
      logger.debug('[AUTH] Remember me enabled - session extended to 30 days');
    }
    
    logger.debug(`[AUTH] ✓ Session created: ${user._id}`);
    logger.info(`User logged in: ${user.username} (${user.email})`);
    
    // Update last login timestamp
    await user.updateLastLogin();
    logger.audit('auth.login_success', {
      channel: 'web',
      userId: String(user._id),
      username: user.username,
      role: user.role,
      remember: Boolean(remember),
      ip: req.ip || null
    });
    
    // ===========================================
    // Redirect
    // ===========================================
    
    // Redirect to validated redirect target, session returnTo, or home
    const returnTo = safeRedirect || getSafeRedirectPath(req.session.returnTo) || '/';
    delete req.session.returnTo; // Clean up
    
    logger.debug(`[AUTH] Redirecting to: ${returnTo}`);
    res.redirect(returnTo);
    
  } catch (error) {
    logger.error('[AUTH] ✗ Login error:', error.message);
    logger.error('Login error:', error);
    res.redirect('/login?error=' + encodeURIComponent('Login failed. Please try again.'));
  }
};

/**
 * Handle user logout (Web)
 * 
 * @route POST /logout
 * @access Private (requires authentication)
 * 
 * Flow:
 * 1. Log the logout action
 * 2. Destroy session
 * 3. Clear session cookie
 * 4. Redirect to home page
 */
const logoutWeb = (req, res) => {
  const username = req.session.username || 'Unknown';
  const userId = req.session.userId;
  
  logger.debug(`[AUTH] Processing logout for user: ${username}`);
  
  // Destroy the session
  req.session.destroy((err) => {
    if (err) {
      logger.error('[AUTH] ✗ Error destroying session:', err.message);
      logger.error('Logout error:', err);
      return res.redirect('/?error=' + encodeURIComponent('Logout failed'));
    }
    
    logger.info(`User logged out: ${username}`);
    logger.audit('auth.logout', {
      channel: 'web',
      userId: userId ? String(userId) : null,
      username,
      ip: req.ip || null
    });
    
    // Clear the session cookie
    res.clearCookie('connect.sid');
    
    // Redirect to home page with success message
    res.redirect('/login?success=' + encodeURIComponent('You have been logged out'));
  });
};

/**
 * Render user profile page
 * 
 * @route GET /profile
 * @access Private (requires authentication)
 */
const getProfilePage = async (req, res) => {
  logger.debug('[AUTH] Rendering profile page');
  
  try {
    // Get user data from database
    const user = await User.findById(req.session.userId);
    
    if (!user) {
      logger.debug('[AUTH] ✗ User not found for profile');
      return res.redirect('/login?error=' + encodeURIComponent('Please log in again'));
    }
    
    res.render('pages/profile', {
      title: 'Profile - AF-Komik',
      user: user.getPublicProfile()
    });
    
  } catch (error) {
    logger.error('[AUTH] ✗ Error loading profile:', error.message);
    logger.error('Profile page error:', error);
    res.redirect('/?error=' + encodeURIComponent('Error loading profile'));
  }
};

// ===========================================
// API CONTROLLERS (JSON Responses)
// ===========================================

/**
 * Register new user (API)
 * 
 * @route POST /api/auth/register
 * @access Public
 * @returns {Object} JSON response with user data
 */
const registerAPI = async (req, res) => {
  logger.debug('[AUTH-API] Processing API registration...');
  
  try {
    const { username, email, password } = req.body;
    
    // ===========================================
    // Input Validation
    // ===========================================
    
    if (!username || !email || !password) {
      logger.debug('[AUTH-API] ✗ Registration failed: Missing fields');
      return badRequest(res, 'All fields are required', {
        username: !username ? 'Username is required' : null,
        email: !email ? 'Email is required' : null,
        password: !password ? 'Password is required' : null
      });
    }
    
    if (password.length < 8) {
      logger.debug('[AUTH-API] ✗ Registration failed: Password too short');
      return badRequest(res, 'Password must be at least 8 characters');
    }
    
    // ===========================================
    // Check Existing Users
    // ===========================================
    
    const emailExists = await User.emailExists(email);
    if (emailExists) {
      logger.debug('[AUTH-API] ✗ Registration failed: Email exists');
      return conflict(res, 'Email is already registered', { email: 'Email is already registered' });
    }
    
    const usernameExists = await User.usernameExists(username);
    if (usernameExists) {
      logger.debug('[AUTH-API] ✗ Registration failed: Username exists');
      return conflict(res, 'Username is already taken', { username: 'Username is already taken' });
    }
    
    // ===========================================
    // Create User
    // ===========================================
    
    const newUser = await User.create({
      username: username.trim(),
      email: email.trim().toLowerCase(),
      password: password,
      role: 'user',
      isActive: true,
      profile: {
        displayName: username
      }
    });
    
    logger.debug(`[AUTH-API] ✓ User created: ${newUser._id}`);
    logger.info(`API: New user registered: ${username} (${email})`);
    
    // ===========================================
    // Create Session
    // ===========================================
    
    req.session.userId = newUser._id;
    req.session.userRole = newUser.role;
    req.session.username = newUser.username;
    
    await newUser.updateLastLogin();
    logger.audit('auth.register', {
      channel: 'api',
      userId: String(newUser._id),
      username: newUser.username,
      ip: req.ip || null
    });
    
    logger.debug(`[AUTH-API] ✓ Session created for: ${newUser.username}`);
    
    return created(res, 'User registered successfully', {
      user: newUser.getPublicProfile()
    });
    
  } catch (error) {
    logger.error('[AUTH-API] ✗ Registration error:', error.message);
    logger.error('API Registration error:', error);
    
    if (error.name === 'ValidationError') {
      const errors = {};
      Object.keys(error.errors).forEach(key => {
        errors[key] = error.errors[key].message;
      });
      return badRequest(res, 'Validation failed', errors);
    }
    
    if (error.code === 11000) {
      return conflict(res, 'Username or email already exists');
    }
    
    return serverError(res, 'Registration failed');
  }
};

/**
 * Login user (API)
 * 
 * @route POST /api/auth/login
 * @access Public
 * @returns {Object} JSON response with user data
 */
const loginAPI = async (req, res) => {
  logger.debug('[AUTH-API] Processing API login...');
  
  try {
    const { email, password } = req.body;
    
    // ===========================================
    // Input Validation
    // ===========================================
    
    if (!email || !password) {
      logger.debug('[AUTH-API] ✗ Login failed: Missing credentials');
      return badRequest(res, 'Email and password are required');
    }
    
    // ===========================================
    // Find and Verify User
    // ===========================================
    
    const user = await User.findByCredentials(email);
    
    if (!user) {
      logger.warn(`API: Failed login - user not found: ${email}`);
      logger.audit('auth.login_failed', {
        channel: 'api',
        identifier: String(email || '').trim().toLowerCase(),
        reason: 'user_not_found',
        ip: req.ip || null
      });
      return unauthorized(res, 'Invalid email or password');
    }
    
    if (!user.isActive) {
      logger.warn(`API: Failed login - account deactivated: ${user.username}`);
      logger.audit('auth.login_failed', {
        channel: 'api',
        userId: String(user._id),
        username: user.username,
        reason: 'account_deactivated',
        ip: req.ip || null
      });
      return unauthorized(res, 'Your account has been deactivated');
    }
    
    const isPasswordValid = await user.comparePassword(password);
    
    if (!isPasswordValid) {
      logger.warn(`API: Failed login - wrong password: ${email}`);
      logger.audit('auth.login_failed', {
        channel: 'api',
        userId: String(user._id),
        username: user.username,
        reason: 'invalid_password',
        ip: req.ip || null
      });
      return unauthorized(res, 'Invalid email or password');
    }
    
    // ===========================================
    // Create Session
    // ===========================================
    
    req.session.userId = user._id;
    req.session.userRole = user.role;
    req.session.username = user.username;
    
    await user.updateLastLogin();
    logger.audit('auth.login_success', {
      channel: 'api',
      userId: String(user._id),
      username: user.username,
      role: user.role,
      ip: req.ip || null
    });
    
    logger.info(`API: User logged in: ${user.username}`);
    
    return successResponse(res, 200, 'Login successful', {
      user: user.getPublicProfile()
    });
    
  } catch (error) {
    logger.error('[AUTH-API] ✗ Login error:', error.message);
    logger.error('API Login error:', error);
    return serverError(res, 'Login failed');
  }
};

/**
 * Logout user (API)
 * 
 * @route POST /api/auth/logout
 * @access Private
 * @returns {Object} JSON response
 */
const logoutAPI = (req, res) => {
  const username = req.session.username || 'Unknown';
  const userId = req.session.userId;
  
  logger.debug(`[AUTH-API] Processing API logout for: ${username}`);
  
  req.session.destroy((err) => {
    if (err) {
      logger.error('[AUTH-API] ✗ Logout error:', err.message);
      logger.error('API Logout error:', err);
      return serverError(res, 'Logout failed');
    }
    
    logger.info(`API: User logged out: ${username}`);
    logger.audit('auth.logout', {
      channel: 'api',
      userId: userId ? String(userId) : null,
      username,
      ip: req.ip || null
    });
    
    res.clearCookie('connect.sid');
    
    return successResponse(res, 200, 'Logged out successfully');
  });
};

/**
 * Get current user (API)
 * 
 * @route GET /api/auth/me
 * @access Private
 * @returns {Object} JSON response with user data
 */
const getCurrentUser = async (req, res) => {
  logger.debug('[AUTH-API] Getting current user...');
  
  try {
    const user = await User.findById(req.session.userId);
    
    if (!user) {
      logger.debug('[AUTH-API] ✗ User not found');
      return unauthorized(res, 'User not found');
    }
    
    logger.debug(`[AUTH-API] ✓ Current user: ${user.username}`);
    
    return successResponse(res, 200, 'User retrieved successfully', {
      user: user.getPublicProfile()
    });
    
  } catch (error) {
    logger.error('[AUTH-API] ✗ Get user error:', error.message);
    logger.error('API Get user error:', error);
    return serverError(res, 'Failed to get user data');
  }
};

/**
 * Update user profile (API)
 * 
 * @route PUT /api/auth/profile
 * @access Private (requires authentication)
 * @returns {Object} JSON response with updated user data
 */
const updateProfile = async (req, res) => {
  logger.debug('[AUTH-API] Processing profile update...');
  
  try {
    const { username, email, displayName } = req.body;
    
    // Get user from database
    const user = await User.findById(req.session.userId);
    
    if (!user) {
      logger.debug('[AUTH-API] ✗ User not found');
      return unauthorized(res, 'User not found');
    }
    
    // Validate input
    if (!username && !email && displayName === undefined) {
      logger.debug('[AUTH-API] ✗ No update fields provided');
      return badRequest(res, 'At least one field must be provided for update');
    }
    
    // Update profile
    try {
      await user.updateProfile({ username, email, displayName });
      
      // Update session if username changed
      if (username && username !== req.session.username) {
        req.session.username = username;
      }
      
      logger.debug(`[AUTH-API] ✓ Profile updated for: ${user.username}`);
      logger.info(`Profile updated: ${user.username}`);
      
      return successResponse(res, 200, 'Profile updated successfully', {
        user: user.getPublicProfile()
      });
      
    } catch (error) {
      if (error.code === 'USERNAME_TAKEN') {
        logger.debug('[AUTH-API] ✗ Username already taken');
        return conflict(res, 'Username is already taken', { username: 'Username is already taken' });
      }
      
      if (error.code === 'EMAIL_TAKEN') {
        logger.debug('[AUTH-API] ✗ Email already registered');
        return conflict(res, 'Email is already registered', { email: 'Email is already registered' });
      }
      
      throw error;
    }
    
  } catch (error) {
    logger.error('[AUTH-API] ✗ Profile update error:', error.message);
    logger.error('API Profile update error:', error);
    
    if (error.name === 'ValidationError') {
      const errors = {};
      Object.keys(error.errors).forEach(key => {
        errors[key] = error.errors[key].message;
      });
      return badRequest(res, 'Validation failed', errors);
    }
    
    return serverError(res, 'Failed to update profile');
  }
};

/**
 * Change user password (API)
 * 
 * @route PUT /api/auth/password
 * @access Private (requires authentication)
 * @returns {Object} JSON response
 */
const changePassword = async (req, res) => {
  logger.debug('[AUTH-API] Processing password change...');
  
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    
    // Validate input
    if (!currentPassword || !newPassword || !confirmPassword) {
      logger.debug('[AUTH-API] ✗ Missing password fields');
      return badRequest(res, 'All password fields are required', {
        currentPassword: !currentPassword ? 'Current password is required' : null,
        newPassword: !newPassword ? 'New password is required' : null,
        confirmPassword: !confirmPassword ? 'Confirm password is required' : null
      });
    }
    
    // Validate new password length
    if (newPassword.length < 8) {
      logger.debug('[AUTH-API] ✗ New password too short');
      return badRequest(res, 'New password must be at least 8 characters');
    }
    
    // Validate password confirmation
    if (newPassword !== confirmPassword) {
      logger.debug('[AUTH-API] ✗ Passwords do not match');
      return badRequest(res, 'New passwords do not match', {
        confirmPassword: 'Passwords do not match'
      });
    }
    
    // Get user from database
    const user = await User.findById(req.session.userId);
    
    if (!user) {
      logger.debug('[AUTH-API] ✗ User not found');
      return unauthorized(res, 'User not found');
    }
    
    // Change password
    try {
      await user.changePassword(currentPassword, newPassword);
      
      logger.info(`Password changed: ${user.username}`);
      logger.audit('auth.password_changed', {
        userId: String(user._id),
        username: user.username,
        ip: req.ip || null
      });
      
      return successResponse(res, 200, 'Password changed successfully', null);
      
    } catch (error) {
      if (error.code === 'INVALID_PASSWORD') {
        logger.audit('auth.password_change_failed', {
          userId: String(user._id),
          username: user.username,
          reason: 'invalid_current_password',
          ip: req.ip || null
        });
        return badRequest(res, 'Current password is incorrect', {
          currentPassword: 'Current password is incorrect'
        });
      }
      throw error;
    }
    
  } catch (error) {
    logger.error('[AUTH-API] ✗ Password change error:', error.message);
    logger.error('API Password change error:', error);
    return serverError(res, 'Failed to change password');
  }
};

/**
 * Get user statistics
 * 
 * @route GET /api/auth/stats
 * @access Private (requires authentication)
 * @returns {Object} JSON response with user statistics
 */
const getUserStats = async (req, res) => {
  logger.debug('[AUTH-API] Fetching user statistics...');
  
  try {
    const userId = req.session.userId;
    
    // Import models
    const { Bookmark, ReadChapter, ReadingHistory } = require('../models/mongo');
    
    // Get statistics
    const [
      bookmarksCount,
      uniqueComicsRead,
      chaptersRead
    ] = await Promise.all([
      Bookmark.countDocuments({ userId }),
      ReadingHistory.distinct('comicId', { userId }).then(arr => arr.length),
      ReadChapter.countDocuments({ userId })
    ]);
    
    logger.debug(`[AUTH-API] ✓ Stats fetched for user ${userId}`);
    
    return successResponse(res, 200, 'Statistics retrieved successfully', {
      stats: {
        bookmarks: bookmarksCount,
        comicsRead: uniqueComicsRead,
        chaptersRead: chaptersRead
      }
    });
    
  } catch (error) {
    logger.error('[AUTH-API] ✗ Get stats error:', error.message);
    logger.error('API Get stats error:', error);
    return serverError(res, 'Failed to get statistics');
  }
};

// ===========================================
// Export Controllers
// ===========================================

module.exports = {
  // Helpers
  getSafeRedirectPath,

  // Web controllers
  getLoginPage,
  getRegisterPage,
  registerWeb,
  loginWeb,
  logoutWeb,
  getProfilePage,
  
  // API controllers
  registerAPI,
  loginAPI,
  logoutAPI,
  getCurrentUser,
  updateProfile,
  changePassword,
  getUserStats
};
