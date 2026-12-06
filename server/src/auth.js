/* SyncPulse 2.0 server — authentication primitives (docs/PROTOCOL.md §3).
 *
 *  - PBKDF2-SHA256 key derivation (32 byte key)
 *  - proof = HMAC-SHA256(key, nonce + "|" + roomId), base64url
 *  - one-shot challenges with CHALLENGE_TTL_MS
 *  - signed reconnect tickets with TICKET_TTL_MS and mandatory rotation
 *  - per-IP failure lockout (AUTH_FAIL_LIMIT / AUTH_FAIL_WINDOW_MS)
 *  - constant time comparison via crypto.timingSafeEqual
 */
'use strict';

const crypto = require('node:crypto');

const NONCE_BYTES = 32;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const MAX_TRACKED_IPS = 20000;

function toBase64url(value) {
  return Buffer.from(value).toString('base64url');
}

function fromBase64url(value) {
  return Buffer.from(String(value), 'base64url');
}

/** key = PBKDF2-SHA256(passcode, salt, iterations, 32B) */
function deriveKey(passcode, salt, iterations) {
  const saltBuffer = Buffer.isBuffer(salt) ? salt : fromBase64url(salt);
  return crypto.pbkdf2Sync(Buffer.from(String(passcode), 'utf8'), saltBuffer, iterations, KEY_BYTES, 'sha256');
}

/** proof = HMAC-SHA256(key, nonce + "|" + roomId) */
function computeProof(key, nonce, roomId) {
  return crypto
    .createHmac('sha256', key)
    .update(`${nonce}|${roomId}`, 'utf8')
    .digest();
}

/** Length mismatch returns false instead of throwing (§3.5). */
function timingSafeEqualBuffer(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Resolve the HMAC key a room verifier represents. */
function verifierKey(verifier) {
  if (!verifier || typeof verifier !== 'object' || typeof verifier.value !== 'string') return null;
  if (verifier.type === 'legacy') {
    if (!/^[a-fA-F0-9]{64}$/.test(verifier.value)) return null;
    return Buffer.from(verifier.value, 'hex');
  }
  const key = fromBase64url(verifier.value);
  return key.length === KEY_BYTES ? key : null;
}

/** §8 — v2 rooms store sha256(passcode) as hex. */
function legacyVerifier(passcode) {
  return {
    type: 'legacy',
    value: crypto.createHash('sha256').update(String(passcode), 'utf8').digest('hex')
  };
}

function randomSalt() {
  return toBase64url(crypto.randomBytes(SALT_BYTES));
}

/**
 * @param {object} options
 * @param {object} options.config
 * @param {object} [options.logger]
 * @param {object} [options.metrics]
 * @param {() => number} [options.now]
 */
function createAuth(options) {
  const config = options.config;
  const logger = options.logger || null;
  const metrics = options.metrics || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const secret = Buffer.from(String(config.ticketSecret), 'utf8');

  const challenges = new Map(); // nonce -> {roomId, mode, salt, iterations, expiresAt}
  const revoked = new Map(); // ticket body -> expiry
  const failures = new Map(); // ip -> number[]

  function log(level, message, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  }

  function pruneChallenges(t) {
    for (const [nonce, challenge] of challenges) {
      if (challenge.expiresAt <= t) challenges.delete(nonce);
    }
  }

  function createChallenge({ roomId, mode, salt, iterations }) {
    const t = now();
    pruneChallenges(t);
    const nonce = toBase64url(crypto.randomBytes(NONCE_BYTES));
    const expiresAt = t + config.challengeTtlMs;
    challenges.set(nonce, { roomId, mode, salt, iterations, expiresAt });
    return { roomId, nonce, salt, iterations, kdf: 'pbkdf2-sha256', mode, expiresAt };
  }

  /** One-shot: the challenge is removed whether or not it validates. */
  function consumeChallenge(nonce, roomId) {
    const t = now();
    if (typeof nonce !== 'string' || !challenges.has(nonce)) return { ok: false, reason: 'unknown' };
    const challenge = challenges.get(nonce);
    challenges.delete(nonce);
    if (challenge.expiresAt <= t) return { ok: false, reason: 'expired' };
    if (challenge.roomId !== roomId) return { ok: false, reason: 'room-mismatch' };
    return { ok: true, challenge };
  }

  function verifyProof(verifier, nonce, roomId, proof) {
    const key = verifierKey(verifier);
    if (!key) return false;
    const expected = computeProof(key, nonce, roomId);
    const provided = fromBase64url(proof);
    return timingSafeEqualBuffer(expected, provided);
  }

  function verifierEquals(a, b) {
    const left = verifierKey(a);
    const right = verifierKey(b);
    if (!left || !right) return false;
    return timingSafeEqualBuffer(left, right);
  }

  function issueTicket({ rid, pid }) {
    const payload = { rid, pid, exp: now() + config.ticketTtlMs };
    const body = toBase64url(Buffer.from(JSON.stringify(payload), 'utf8'));
    const signature = toBase64url(crypto.createHmac('sha256', secret).update(body, 'utf8').digest());
    return `${body}.${signature}`;
  }

  function pruneRevoked(t) {
    for (const [body, expiresAt] of revoked) {
      if (expiresAt <= t) revoked.delete(body);
    }
  }

  /** @returns {{ok: true, payload: object} | {ok: false, reason: string}} */
  function verifyTicket(ticket, options2 = {}) {
    if (typeof ticket !== 'string') return { ok: false, reason: 'malformed' };
    const index = ticket.indexOf('.');
    if (index <= 0 || index !== ticket.lastIndexOf('.')) return { ok: false, reason: 'malformed' };
    const body = ticket.slice(0, index);
    const signature = ticket.slice(index + 1);
    if (body === '' || signature === '') return { ok: false, reason: 'malformed' };
    const expected = crypto.createHmac('sha256', secret).update(body, 'utf8').digest();
    if (!timingSafeEqualBuffer(expected, fromBase64url(signature))) {
      return { ok: false, reason: 'forged' };
    }
    let payload;
    try {
      payload = JSON.parse(fromBase64url(body).toString('utf8'));
    } catch (err) {
      return { ok: false, reason: 'malformed' };
    }
    if (
      !payload ||
      typeof payload !== 'object' ||
      typeof payload.rid !== 'string' ||
      typeof payload.pid !== 'string' ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp)
    ) {
      return { ok: false, reason: 'malformed' };
    }
    const t = now();
    if (payload.exp <= t) return { ok: false, reason: 'expired' };
    if (options2.roomId && payload.rid !== options2.roomId) return { ok: false, reason: 'room-mismatch' };
    if (revoked.has(body)) return { ok: false, reason: 'revoked' };
    return { ok: true, payload };
  }

  /** Ticket rotation: a consumed ticket must never be accepted twice. */
  function revokeTicket(ticket) {
    if (typeof ticket !== 'string') return;
    const index = ticket.indexOf('.');
    if (index <= 0) return;
    const body = ticket.slice(0, index);
    revoked.set(body, now() + config.ticketTtlMs);
    pruneRevoked(now());
  }

  function pruneFailures(t) {
    if (failures.size <= MAX_TRACKED_IPS) return;
    for (const [ip, list] of failures) {
      const kept = list.filter((stamp) => t - stamp < config.authFailWindowMs);
      if (kept.length === 0) failures.delete(ip);
      else failures.set(ip, kept);
    }
  }

  function recordAuthFailure(ip) {
    const t = now();
    const list = failures.get(ip) || [];
    const kept = list.filter((stamp) => t - stamp < config.authFailWindowMs);
    kept.push(t);
    failures.set(ip, kept);
    pruneFailures(t);
    const locked = kept.length >= config.authFailLimit;
    if (locked) log('warn', 'address locked after repeated auth failures', { ip, failures: kept.length });
    return { count: kept.length, locked };
  }

  function isAuthLocked(ip) {
    const t = now();
    const list = failures.get(ip);
    if (!list) return false;
    const kept = list.filter((stamp) => t - stamp < config.authFailWindowMs);
    if (kept.length === 0) {
      failures.delete(ip);
      return false;
    }
    if (kept.length !== list.length) failures.set(ip, kept);
    return kept.length >= config.authFailLimit;
  }

  function recordAuthSuccess(ip) {
    failures.delete(ip);
  }

  function close() {
    challenges.clear();
    revoked.clear();
    failures.clear();
  }

  return {
    createChallenge,
    consumeChallenge,
    verifyProof,
    verifierEquals,
    issueTicket,
    verifyTicket,
    revokeTicket,
    recordAuthFailure,
    isAuthLocked,
    recordAuthSuccess,
    close,
    stats() {
      return { challenges: challenges.size, revoked: revoked.size, trackedIps: failures.size };
    },
    metrics
  };
}

module.exports = {
  NONCE_BYTES,
  SALT_BYTES,
  KEY_BYTES,
  toBase64url,
  fromBase64url,
  deriveKey,
  computeProof,
  timingSafeEqualBuffer,
  verifierKey,
  legacyVerifier,
  randomSalt,
  createAuth
};
