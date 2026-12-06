/* SyncPulse 2.0 server — environment configuration.
 *
 * Every tunable from docs/PROTOCOL.md §6 has an environment variable and a
 * documented default. loadConfig() validates the whole surface up front so a
 * misconfigured deployment fails at boot instead of at the first connection.
 */
'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const PROTOCOL_VERSION = 3;
const SUPPORTED_VERSIONS = Object.freeze([3]);

const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error', 'silent']);
const LOG_FORMATS = Object.freeze(['json', 'pretty']);
const STORAGE_KINDS = Object.freeze(['memory', 'file', 'redis']);

/** Documented defaults (docs/PROTOCOL.md §6 plus operational settings). */
const DEFAULTS = Object.freeze({
  PORT: 8090,
  HOST: '0.0.0.0',
  MAX_MESSAGE_BYTES: 16384,
  RATE_LIMIT_PER_10S: 60,
  ACTION_RATE_PER_10S: 20,
  CONN_RATE_PER_MIN: 30,
  AUTH_FAIL_LIMIT: 10,
  AUTH_FAIL_WINDOW_MS: 5 * 60 * 1000,
  MAX_PEERS: 20,
  MAX_ROOMS: 1000,
  MAX_CONNECTIONS: 2000,
  ROOM_TTL_MS: 5 * 60 * 1000,
  CHALLENGE_TTL_MS: 60 * 1000,
  TICKET_TTL_MS: 15 * 60 * 1000,
  BUFFER_MAX_HOLD_MS: 20 * 1000,
  RESUME_DELAY_MS: 200,
  KDF_ITERATIONS: 210000,
  STORAGE: 'memory',
  STORAGE_FILE: 'data/rooms.json',
  STORAGE_DEBOUNCE_MS: 500,
  REDIS_URL: 'redis://127.0.0.1:6379',
  REDIS_PREFIX: 'syncpulse',
  LOG_LEVEL: 'info',
  LOG_FORMAT: 'json',
  ALLOW_LEGACY_AUTH: '0',
  TRUST_PROXY: '0',
  TICKET_SECRET: ''
});

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function rawOf(env, name) {
  const value = env[name];
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text === '' ? undefined : text;
}

function intOf(env, name, min, max) {
  const raw = rawOf(env, name);
  if (raw === undefined) return DEFAULTS[name];
  if (!/^-?\d+$/.test(raw)) {
    throw new ConfigError(`${name} must be an integer, received "${raw}"`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ConfigError(`${name} is not a safe integer: ${raw}`);
  }
  if (value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}, received ${value}`);
  }
  return value;
}

function boolOf(env, name) {
  const raw = rawOf(env, name);
  if (raw === undefined) return DEFAULTS[name] === '1';
  const text = raw.toLowerCase();
  if (text === '1' || text === 'true' || text === 'yes' || text === 'on') return true;
  if (text === '0' || text === 'false' || text === 'no' || text === 'off') return false;
  throw new ConfigError(`${name} must be one of 1/0/true/false/yes/no/on/off, received "${raw}"`);
}

function enumOf(env, name, allowed) {
  const raw = rawOf(env, name);
  if (raw === undefined) return DEFAULTS[name];
  const text = raw.toLowerCase();
  if (!allowed.includes(text)) {
    throw new ConfigError(`${name} must be one of ${allowed.join('|')}, received "${raw}"`);
  }
  return text;
}

function strOf(env, name, maxLength) {
  const raw = rawOf(env, name);
  if (raw === undefined) return DEFAULTS[name];
  if (raw.length > maxLength) {
    throw new ConfigError(`${name} must be at most ${maxLength} characters, received ${raw.length}`);
  }
  return raw;
}

/**
 * Build a frozen, validated configuration object.
 * @param {Record<string, string|number|undefined>} env
 */
function loadConfig(env = process.env) {
  if (!env || typeof env !== 'object') {
    throw new ConfigError('loadConfig requires an environment object');
  }

  const storage = enumOf(env, 'STORAGE', STORAGE_KINDS);
  const ticketSecretRaw = strOf(env, 'TICKET_SECRET', 512);
  const generatedTicketSecret = ticketSecretRaw === '';
  const ticketSecret = generatedTicketSecret
    ? crypto.randomBytes(32).toString('hex')
    : ticketSecretRaw;

  const storageFile = strOf(env, 'STORAGE_FILE', 1024);

  const config = {
    protocolVersion: PROTOCOL_VERSION,
    supportedVersions: SUPPORTED_VERSIONS,

    port: intOf(env, 'PORT', 0, 65535),
    host: strOf(env, 'HOST', 255),

    // §6 rate limits and capacity
    maxMessageBytes: intOf(env, 'MAX_MESSAGE_BYTES', 1024, 1048576),
    rateLimitPer10s: intOf(env, 'RATE_LIMIT_PER_10S', 1, 1000000),
    actionRatePer10s: intOf(env, 'ACTION_RATE_PER_10S', 1, 1000000),
    connRatePerMin: intOf(env, 'CONN_RATE_PER_MIN', 1, 1000000),
    authFailLimit: intOf(env, 'AUTH_FAIL_LIMIT', 1, 1000000),
    authFailWindowMs: intOf(env, 'AUTH_FAIL_WINDOW_MS', 1, 86400000),
    maxPeers: intOf(env, 'MAX_PEERS', 1, 100000),
    maxRooms: intOf(env, 'MAX_ROOMS', 1, 1000000),
    maxConnections: intOf(env, 'MAX_CONNECTIONS', 1, 1000000),
    roomTtlMs: intOf(env, 'ROOM_TTL_MS', 1, 86400000),
    challengeTtlMs: intOf(env, 'CHALLENGE_TTL_MS', 1, 86400000),
    ticketTtlMs: intOf(env, 'TICKET_TTL_MS', 1, 86400000),
    bufferMaxHoldMs: intOf(env, 'BUFFER_MAX_HOLD_MS', 1, 86400000),
    resumeDelayMs: intOf(env, 'RESUME_DELAY_MS', 0, 60000),

    // §3.4 — PBKDF2 iteration count decided by the server (100000..2000000)
    kdfIterations: intOf(env, 'KDF_ITERATIONS', 100000, 2000000),

    ticketSecret,
    generatedTicketSecret,

    storage,
    storageFile: path.resolve(process.cwd(), storageFile),
    storageDebounceMs: intOf(env, 'STORAGE_DEBOUNCE_MS', 0, 60000),
    redisUrl: strOf(env, 'REDIS_URL', 2048),
    redisPrefix: strOf(env, 'REDIS_PREFIX', 64),

    logLevel: enumOf(env, 'LOG_LEVEL', LOG_LEVELS),
    logFormat: enumOf(env, 'LOG_FORMAT', LOG_FORMATS),

    allowLegacyAuth: boolOf(env, 'ALLOW_LEGACY_AUTH'),
    trustProxy: boolOf(env, 'TRUST_PROXY')
  };

  if (storage === 'redis' && !/^rediss?:\/\//i.test(config.redisUrl)) {
    throw new ConfigError(`REDIS_URL must start with redis:// or rediss:// when STORAGE=redis, received "${config.redisUrl}"`);
  }
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(config.redisPrefix)) {
    throw new ConfigError(`REDIS_PREFIX must match /^[A-Za-z0-9_.-]{1,64}$/, received "${config.redisPrefix}"`);
  }

  return Object.freeze(config);
}

module.exports = {
  PROTOCOL_VERSION,
  SUPPORTED_VERSIONS,
  LOG_LEVELS,
  LOG_FORMATS,
  STORAGE_KINDS,
  DEFAULTS,
  ConfigError,
  loadConfig
};
