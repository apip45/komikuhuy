/**
 * ===========================================
 * AF-Komik V2 - PM2 Process Configuration
 * ===========================================
 *
 * Tuned for 1GB RAM VPS environments.
 * Keep instances: 1 (fork mode) so in-memory node-cache,
 * croner periodic scheduler, and scraperRunnerService mutex
 * operate consistently within a single process.
 *
 * Usage:
 *   pm2 start ecosystem.config.js --env production
 *   pm2 reload ecosystem.config.js --env production
 *   pm2 save
 */

module.exports = {
  apps: [
    {
      name: 'af-komik-v2',
      script: './app.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '380M',
      node_args: '--max-old-space-size=384',
      kill_timeout: 10000,
      min_uptime: '10s',
      max_restarts: 10,
      env: {
        NODE_ENV: 'development',
        PORT: 3000
      },
      env_production: {
        NODE_ENV: 'production',
        PORT: 3000
      }
    }
  ]
};
