/**
 * Test Smart Logger - Production Mode Simulation
 */

// Simulate production environment
process.env.NODE_ENV = 'production';

const logger = require('./utils/smartLogger');

console.log('\n' + '='.repeat(60));
console.log('Testing Smart Logger in PRODUCTION MODE');
console.log('='.repeat(60) + '\n');

// Show config
const config = logger.getConfig();
console.log('Configuration:');
console.log(JSON.stringify(config, null, 2));
console.log('');

console.log('Output Test:\n');
console.log('Note: In production mode, Pino writes NDJSON directly to rotated files');
console.log('      via pino-roll (default LOG_LEVEL=info, no pino-pretty console output)\n');
console.log('-'.repeat(60));

logger.debug('This DEBUG is ignored when LOG_LEVEL=info', { test: 'debug' });
logger.info('This INFO is written to app log (NDJSON)', { test: 'info' });
logger.warn('This WARNING is written to app log (NDJSON)', { test: 'warn' });
logger.error('This ERROR is written to app + error logs (NDJSON)', { test: 'error' });

console.log('-'.repeat(60));
console.log('\nExpected in production mode:');
console.log('  - No pino-pretty console transport');
console.log('  - info/warn/error written as NDJSON via pino-roll');
console.log('  - error also written to error log file');
console.log('='.repeat(60) + '\n');
