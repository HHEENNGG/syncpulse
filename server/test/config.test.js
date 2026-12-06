'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadConfig, ConfigError, DEFAULTS, PROTOCOL_VERSION, SUPPORTED_VERSIONS } = require('../src/config.js');

test('defaults match docs/PROTOCOL.md §6', () => {
  const config = loadConfig({});
  assert.equal(config.protocolVersion, PROTOCOL_VERSION);
  assert.equal(PROTOCOL_VERSION, 3);
  assert.deepEqual([...SUPPORTED_VERSIONS], [3]);

  assert.equal(config.port, 8090);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.maxMessageBytes, 16384);
  assert.equal(config.rateLimitPer10s, 60);
  assert.equal(config.actionRatePer10s, 20);
  assert.equal(config.connRatePerMin, 30);
  assert.equal(config.authFailLimit, 10);
  assert.equal(config.authFailWindowMs, 5 * 60 * 1000);
  assert.equal(config.maxPeers, 20);
  assert.equal(config.maxRooms, 1000);
  assert.equal(config.maxConnections, 2000);
  assert.equal(config.roomTtlMs, 5 * 60 * 1000);
  assert.equal(config.challengeTtlMs, 60 * 1000);
  assert.equal(config.ticketTtlMs, 15 * 60 * 1000);
  assert.equal(config.bufferMaxHoldMs, 20 * 1000);
  assert.equal(config.resumeDelayMs, 200);
  assert.equal(config.kdfIterations, 210000);
  assert.equal(config.storage, 'memory');
  assert.equal(config.logLevel, 'info');
  assert.equal(config.logFormat, 'json');
  assert.equal(config.allowLegacyAuth, false);
  assert.equal(config.trustProxy, false);
  assert.equal(config.storageDebounceMs, 500);
});

test('DEFAULTS table is exported and frozen', () => {
  assert.equal(DEFAULTS.MAX_PEERS, 20);
  assert.equal(Object.isFrozen(DEFAULTS), true);
});

test('environment overrides are applied', () => {
  const config = loadConfig({
    PORT: '9000',
    HOST: '127.0.0.1',
    MAX_PEERS: '4',
    MAX_ROOMS: '7',
    RATE_LIMIT_PER_10S: '5',
    ACTION_RATE_PER_10S: '6',
    CONN_RATE_PER_MIN: '7',
    AUTH_FAIL_LIMIT: '8',
    AUTH_FAIL_WINDOW_MS: '9000',
    BUFFER_MAX_HOLD_MS: '1500',
    RESUME_DELAY_MS: '0',
    KDF_ITERATIONS: '100000',
    STORAGE: 'file',
    STORAGE_FILE: 'custom/rooms.json',
    STORAGE_DEBOUNCE_MS: '10',
    LOG_LEVEL: 'debug',
    LOG_FORMAT: 'pretty',
    ALLOW_LEGACY_AUTH: '1',
    TRUST_PROXY: 'true',
    TICKET_SECRET: 'a-secret'
  });
  assert.equal(config.port, 9000);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.maxPeers, 4);
  assert.equal(config.maxRooms, 7);
  assert.equal(config.rateLimitPer10s, 5);
  assert.equal(config.actionRatePer10s, 6);
  assert.equal(config.connRatePerMin, 7);
  assert.equal(config.authFailLimit, 8);
  assert.equal(config.authFailWindowMs, 9000);
  assert.equal(config.bufferMaxHoldMs, 1500);
  assert.equal(config.resumeDelayMs, 0);
  assert.equal(config.kdfIterations, 100000);
  assert.equal(config.storage, 'file');
  assert.equal(config.storageFile, path.resolve(process.cwd(), 'custom/rooms.json'));
  assert.equal(config.storageDebounceMs, 10);
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.logFormat, 'pretty');
  assert.equal(config.allowLegacyAuth, true);
  assert.equal(config.trustProxy, true);
  assert.equal(config.ticketSecret, 'a-secret');
  assert.equal(config.generatedTicketSecret, false);
});

test('blank values fall back to the default', () => {
  const config = loadConfig({ PORT: '   ', MAX_PEERS: '', LOG_LEVEL: '' });
  assert.equal(config.port, 8090);
  assert.equal(config.maxPeers, 20);
  assert.equal(config.logLevel, 'info');
});

test('non-integer numbers are rejected', () => {
  assert.throws(() => loadConfig({ PORT: 'abc' }), ConfigError);
  assert.throws(() => loadConfig({ PORT: '80.5' }), ConfigError);
  assert.throws(() => loadConfig({ MAX_PEERS: 'many' }), ConfigError);
  assert.throws(() => loadConfig({ BUFFER_MAX_HOLD_MS: '1e3' }), ConfigError);
});

test('out-of-range numbers are rejected', () => {
  assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError);
  assert.throws(() => loadConfig({ PORT: '-1' }), ConfigError);
  assert.throws(() => loadConfig({ MAX_PEERS: '0' }), ConfigError);
  assert.throws(() => loadConfig({ MAX_MESSAGE_BYTES: '10' }), ConfigError);
  assert.throws(() => loadConfig({ RATE_LIMIT_PER_10S: '0' }), ConfigError);
  assert.throws(() => loadConfig({ RESUME_DELAY_MS: '-1' }), ConfigError);
  assert.throws(() => loadConfig({ KDF_ITERATIONS: '99999' }), ConfigError);
  assert.throws(() => loadConfig({ KDF_ITERATIONS: '2000001' }), ConfigError);
});

test('boolean parsing accepts the documented spellings only', () => {
  for (const truthy of ['1', 'true', 'TRUE', 'yes', 'on']) {
    assert.equal(loadConfig({ ALLOW_LEGACY_AUTH: truthy }).allowLegacyAuth, true, truthy);
  }
  for (const falsy of ['0', 'false', 'no', 'off']) {
    assert.equal(loadConfig({ ALLOW_LEGACY_AUTH: falsy }).allowLegacyAuth, false, falsy);
  }
  assert.throws(() => loadConfig({ ALLOW_LEGACY_AUTH: 'maybe' }), ConfigError);
  assert.throws(() => loadConfig({ TRUST_PROXY: '2' }), ConfigError);
});

test('enums are validated', () => {
  assert.equal(loadConfig({ STORAGE: 'REDIS' }).storage, 'redis');
  assert.throws(() => loadConfig({ STORAGE: 'sqlite' }), ConfigError);
  assert.throws(() => loadConfig({ LOG_LEVEL: 'verbose' }), ConfigError);
  assert.throws(() => loadConfig({ LOG_FORMAT: 'xml' }), ConfigError);
  assert.equal(loadConfig({ LOG_LEVEL: 'silent' }).logLevel, 'silent');
});

test('redis settings are validated', () => {
  assert.throws(() => loadConfig({ STORAGE: 'redis', REDIS_URL: 'http://localhost' }), ConfigError);
  assert.throws(() => loadConfig({ REDIS_PREFIX: 'bad prefix' }), ConfigError);
  const config = loadConfig({ STORAGE: 'redis', REDIS_URL: 'rediss://cache:6380', REDIS_PREFIX: 'sp.test' });
  assert.equal(config.redisUrl, 'rediss://cache:6380');
  assert.equal(config.redisPrefix, 'sp.test');
});

test('a missing TICKET_SECRET generates a random per-process secret', () => {
  const first = loadConfig({});
  const second = loadConfig({});
  assert.equal(first.generatedTicketSecret, true);
  assert.equal(first.ticketSecret.length, 64);
  assert.notEqual(first.ticketSecret, second.ticketSecret);
});

test('over-long strings are rejected', () => {
  assert.throws(() => loadConfig({ HOST: 'x'.repeat(256) }), ConfigError);
  assert.throws(() => loadConfig({ REDIS_PREFIX: 'x'.repeat(65) }), ConfigError);
});

test('the configuration object is frozen', () => {
  const config = loadConfig({});
  assert.equal(Object.isFrozen(config), true);
  assert.throws(() => {
    'use strict';
    config.port = 1;
  }, TypeError);
});

test('loadConfig requires an environment object', () => {
  assert.throws(() => loadConfig(null), ConfigError);
});
