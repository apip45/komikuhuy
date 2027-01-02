/**
 * ===========================================
 * AF-Komik V2 - Scraper Schedule Model (MongoDB)
 * ===========================================
 *
 * Stores the periodic scraper schedule configuration (singleton document
 * keyed by 'periodic_latest') and the last 20 execution summaries.
 *
 * Follows DB separation rules: comic content lives in MySQL,
 * operational/user/scheduler configuration lives in MongoDB.
 */

const mongoose = require('mongoose');

const DEFAULT_KEY = 'periodic_latest';
const MAX_HISTORY_ENTRIES = 20;

const runSummarySchema = new mongoose.Schema({
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
  durationMs: { type: Number, default: 0 },
  status: {
    type: String,
    enum: ['completed', 'failed', 'timeout', 'skipped', 'stopped', 'paused_proxy_exhausted'],
    required: true
  },
  trigger: {
    type: String,
    enum: ['scheduled', 'manual'],
    default: 'scheduled'
  },
  sources: {
    type: [String],
    default: []
  },
  exitCode: { type: Number, default: null },
  summary: { type: String, default: '' },
  details: { type: mongoose.Schema.Types.Mixed, default: null }
}, { _id: false });

const scraperScheduleSchema = new mongoose.Schema({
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

  timezone: {
    type: String,
    default: () => process.env.SCRAPER_DEFAULT_TIMEZONE || 'Asia/Jakarta',
    trim: true
  },

  scheduleType: {
    type: String,
    enum: ['daily', 'every_hours', 'every_minutes', 'cron'],
    default: 'daily'
  },

  config: {
    times: {
      type: [String],
      default: () => [process.env.SCRAPER_DEFAULT_TIME || '07:00']
    },
    intervalHours: {
      type: Number,
      default: 6
    },
    minuteOffset: {
      type: Number,
      default: 0
    },
    intervalMinutes: {
      type: Number,
      default: 30
    },
    cronExpression: {
      type: String,
      default: '0 7 * * *',
      trim: true
    }
  },

  scraperOptions: {
    sources: {
      type: [String],
      default: () => ['shinigami']
    },
    pages: {
      type: Number,
      default: 5
    },
    limit: {
      type: Number,
      default: 100
    },
    skipImages: {
      type: Boolean,
      default: false
    },
    updateOngoing: {
      type: Boolean,
      default: false
    },
    ongoingLimit: {
      type: Number,
      default: 50
    },
    ongoingHours: {
      type: Number,
      default: 24
    },
    timeoutMinutes: {
      type: Number,
      default: () => Math.max(5, parseInt(process.env.SCRAPER_DEFAULT_TIMEOUT_MINUTES, 10) || 45)
    },
    retryOnFailure: {
      type: Boolean,
      default: true
    },
    retryDelayMinutes: {
      type: Number,
      default: 5
    }
  },

  lastRun: {
    type: runSummarySchema,
    default: null
  },

  history: {
    type: [runSummarySchema],
    default: []
  },

  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
}, {
  timestamps: true,
  collection: 'scraper_schedules'
});

/**
 * Atomically get or create the singleton periodic schedule document.
 *
 * @returns {Promise<Object>}
 */
scraperScheduleSchema.statics.getOrCreateDefault = async function () {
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

/**
 * Record a completed/failed/timeout/skipped run summary and keep only the
 * most recent 20 history items.
 *
 * @param {Object} runSummary
 * @returns {Promise<Object|null>}
 */
scraperScheduleSchema.statics.recordRun = async function (runSummary) {
  return this.findOneAndUpdate(
    { key: DEFAULT_KEY },
    {
      $set: { lastRun: runSummary },
      $push: {
        history: {
          $each: [runSummary],
          $slice: -MAX_HISTORY_ENTRIES
        }
      }
    },
    { new: true }
  );
};

const ScraperSchedule = mongoose.model('ScraperSchedule', scraperScheduleSchema);
ScraperSchedule.DEFAULT_KEY = DEFAULT_KEY;
ScraperSchedule.MAX_HISTORY_ENTRIES = MAX_HISTORY_ENTRIES;

module.exports = ScraperSchedule;
