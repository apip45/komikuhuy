/**
 * ===========================================
 * AF-Komik V2 - Admin API Routes
 * ===========================================
 * 
 * REST API routes for admin functionality.
 * All routes are protected with isAuthenticated + isAdminAPI.
 * 
 * Routes:
 * - GET  /api/admin/stats            - Get system statistics
 * - GET  /api/admin/users            - Get user list
 * - POST /api/admin/users/:id/role   - Update user role
 * - POST /api/admin/users/:id/reset-password - Reset password
 * - POST /api/admin/users/:id/toggle-status  - Toggle status
 * - GET  /api/admin/scraper/status   - Get scraper status
 * - POST /api/admin/scraper/full     - Run full scraper
 * - POST /api/admin/scraper/latest   - Run latest scraper
 * - POST /api/admin/scraper/:type/stop - Stop scraper
 * - GET  /api/admin/scraper/:type/output - Get live output
 * - GET  /api/admin/logs             - Get logs
 */

const express = require('express');
const router = express.Router();

// Middleware
const { isAuthenticatedAPI, isAdminAPI } = require('../../middlewares');

// Controllers
const { 
  AdminController, 
  UserAdminController, 
  ScraperAdminController,
  ComicAdminController
} = require('../../controllers/admin');

// Apply authentication and admin check to all routes
router.use(isAuthenticatedAPI);
router.use(isAdminAPI);

// ===========================================
// Statistics Routes
// ===========================================

/**
 * GET /api/admin/stats
 * Get comprehensive system statistics
 */
router.get('/stats', AdminController.getStats.bind(AdminController));

// ===========================================
// User Management Routes
// ===========================================

/**
 * GET /api/admin/users
 * Get paginated user list
 */
router.get('/users', UserAdminController.getUsers.bind(UserAdminController));

/**
 * POST /api/admin/users/:id/role
 * Update user role
 */
router.post('/users/:id/role', UserAdminController.updateUserRole.bind(UserAdminController));

/**
 * POST /api/admin/users/:id/reset-password
 * Reset user password
 */
router.post('/users/:id/reset-password', UserAdminController.resetUserPassword.bind(UserAdminController));

/**
 * POST /api/admin/users/:id/toggle-status
 * Toggle user active status
 */
router.post('/users/:id/toggle-status', UserAdminController.toggleUserStatus.bind(UserAdminController));

// ===========================================
// Comic Management & Override Routes
// (Keep static /bulk-override paths BEFORE /:param)
// ===========================================

/**
 * GET /api/admin/comics
 * List comics with search, filters, pagination, and linked sources
 */
router.get('/comics', ComicAdminController.listComics.bind(ComicAdminController));

/**
 * GET /api/admin/comics/bulk-override/status
 * Get bulk provider override job status, breakdown, and checkpoints
 */
router.get('/comics/bulk-override/status', ComicAdminController.getBulkOverrideStatus.bind(ComicAdminController));

/**
 * POST /api/admin/comics/bulk-override
 * Trigger bulk provider recovery job
 */
router.post('/comics/bulk-override', ComicAdminController.executeBulkOverride.bind(ComicAdminController));

/**
 * GET /api/admin/comics/:param
 * Get comic detail, linked sources, and paginated chapters
 */
router.get('/comics/:param', ComicAdminController.getComicDetail.bind(ComicAdminController));

/**
 * PUT /api/admin/comics/:param
 * Manually edit comic metadata/thumbnail fields
 */
router.put('/comics/:param', ComicAdminController.updateComic.bind(ComicAdminController));

/**
 * POST /api/admin/comics/:param/sources
 * Manually link a secondary provider mapping
 */
router.post('/comics/:param/sources', ComicAdminController.linkComicSource.bind(ComicAdminController));

/**
 * DELETE /api/admin/comics/:param/sources/:source
 * Unlink a secondary provider mapping
 */
router.delete('/comics/:param/sources/:source', ComicAdminController.unlinkComicSource.bind(ComicAdminController));

/**
 * POST /api/admin/comics/:param/override/preview
 * Dry-run preview for single comic override
 */
router.post('/comics/:param/override/preview', ComicAdminController.previewComicOverride.bind(ComicAdminController));

/**
 * POST /api/admin/comics/:param/override
 * Execute single comic override job in background
 */
router.post('/comics/:param/override', ComicAdminController.executeComicOverride.bind(ComicAdminController));

// ===========================================
// Scraper Routes
// ===========================================

/**
 * GET /api/admin/scraper/status
 * Get current scraper status
 */
router.get('/scraper/status', ScraperAdminController.getStatus);

/**
 * GET /api/admin/scraper/schedule
 * Get periodic scraper schedule and execution history
 */
router.get('/scraper/schedule', ScraperAdminController.getSchedule.bind(ScraperAdminController));

/**
 * PUT /api/admin/scraper/schedule
 * Update periodic scraper schedule configuration
 */
router.put('/scraper/schedule', ScraperAdminController.updateSchedule.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/schedule/toggle
 * Quickly enable or pause periodic scraper schedule
 */
router.post('/scraper/schedule/toggle', ScraperAdminController.toggleSchedule.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/schedule/run-now
 * Run periodic scraper immediately with current schedule options
 */
router.post('/scraper/schedule/run-now', ScraperAdminController.runScheduleNow.bind(ScraperAdminController));

/**
 * GET /api/admin/scraper/proxies
 * Get Webshare / standard proxy pool configuration (credentials masked)
 */
router.get('/scraper/proxies', ScraperAdminController.getProxies.bind(ScraperAdminController));

/**
 * PUT /api/admin/scraper/proxies
 * Update proxy pool configuration and proxy list
 */
router.put('/scraper/proxies', ScraperAdminController.updateProxies.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/proxies/sync-webshare
 * Sync proxy list from Webshare Free Download URL
 */
router.post('/scraper/proxies/sync-webshare', ScraperAdminController.syncWebshareProxies.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/proxies/test
 * Test connectivity and latency of all configured proxies
 */
router.post('/scraper/proxies/test', ScraperAdminController.testProxies.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/full
 * Trigger full scraper
 */
router.post('/scraper/full', ScraperAdminController.runFullScraper.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/latest
 * Trigger latest/periodic scraper
 */
router.post('/scraper/latest', ScraperAdminController.runLatestScraper.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/single
 * Trigger single comic scraper by parameter
 */
router.post('/scraper/single', ScraperAdminController.runSingleScraper.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/:type/stop
 * Stop running scraper
 */
router.post('/scraper/:type/stop', ScraperAdminController.stopScraper.bind(ScraperAdminController));

/**
 * POST /api/admin/scraper/stop
 * Stop any running scraper
 */
router.post('/scraper/stop', ScraperAdminController.stopAnyScraper.bind(ScraperAdminController));

/**
 * GET /api/admin/scraper/output
 * Get output from any running scraper
 */
router.get('/scraper/output', ScraperAdminController.getAnyOutput.bind(ScraperAdminController));

/**
 * GET /api/admin/scraper/:type/output
 * Get live scraper output
 */
router.get('/scraper/:type/output', ScraperAdminController.getOutput);

// ===========================================
// Logs Routes
// ===========================================

/**
 * GET /api/admin/logs
 * Get scraper logs
 */
router.get('/logs', ScraperAdminController.getLogs);

module.exports = router;
