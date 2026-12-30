/**
 * ===========================================
 * AF-Komik V2 - Scraper Proxy Config Model (MongoDB)
 * ===========================================
 *
 * Stores Webshare Free / standard proxy pool configuration for the
 * multi-branch Full Scraper (singleton keyed by 'default').
 *
 * Follows DB separation rules: comic content lives in MySQL,
 * operational/user/proxy configuration lives in MongoDB.
 */

const mongoose = require('mongoose');

const DEFAULT_KEY = 'default';

const proxyItemSchema = new mongoose.Schema({
  id: {
    type: String,
    required: true,
    trim: true
  },
  url: {
    type: String,
    required: true,
    trim: true
  },
  maskedUrl: {
    type: String,
    required: true,
    trim: true
  },
  protocol: {
    type: String,
    enum: ['http', 'https', 'socks4', 'socks5', 'socks5h'],
    default: 'http'
  },
  host: {
    type: String,
    required: true,
    trim: true
  },
  port: {
    type: Number,
    required: true
  },
  hasAuth: {
    type: Boolean,
    default: false
  },
  source: {
    type: String,
    enum: ['manual', 'webshare'],
    default: 'manual'
  },
  enabled: {
    type: Boolean,
    default: true
  },
  lastStatus: {
    type: String,
    enum: ['untested', 'ok', 'blocked', 'dead'],
    default: 'untested'
  },
  latencyMs: {
    type: Number,
    default: null
  },
  lastCheckedAt: {
    type: Date,
    default: null
  },
  lastError: {
    type: String,
    default: null
  }
}, { _id: false });

const scraperProxyConfigSchema = new mongoose.Schema({
  key: {
    type: String,
    default: DEFAULT_KEY,
    unique: true,
    required: true,
    trim: true
  },
  enabled: {
    type: Boolean,
    default: false
  },
  assignmentMode: {
    type: String,
    enum: ['off', 'per_branch', 'shared_group', 'single_shared', 'rotate'],
    default: 'off'
  },
  branchesPerProxy: {
    type: Number,
    default: 2
  },
  defaultProtocol: {
    type: String,
    enum: ['http', 'https', 'socks4', 'socks5', 'socks5h'],
    default: 'http'
  },
  webshareDownloadUrl: {
    type: String,
    default: '',
    trim: true
  },
  maxConsecutiveFailures: {
    type: Number,
    default: 3
  },
  cooldownMinutes: {
    type: Number,
    default: 10
  },
  proxies: {
    type: [proxyItemSchema],
    default: []
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
}, {
  timestamps: true,
  collection: 'scraper_proxy_configs'
});

/**
 * Atomically retrieve or create the singleton proxy config document.
 *
 * @returns {Promise<Object>}
 */
scraperProxyConfigSchema.statics.getOrCreateDefault = async function () {
  return this.findOneAndUpdate(
    { key: DEFAULT_KEY },
    { $setOnInsert: { key: DEFAULT_KEY } },
    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: true
    }
  );
};

const ScraperProxyConfig = mongoose.model('ScraperProxyConfig', scraperProxyConfigSchema);
ScraperProxyConfig.DEFAULT_KEY = DEFAULT_KEY;

module.exports = ScraperProxyConfig;
