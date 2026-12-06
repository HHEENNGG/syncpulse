/* SyncPulse 2.0 server — wire protocol v3 validation (docs/PROTOCOL.md).
 *
 * Every validator returns {ok, code, message, value}:
 *   ok=true  -> value holds the normalised message, code/message are null
 *   ok=false -> code is a §5.5 error code, message is human readable
 *
 * Range checks for videoTime / rate / URL normalisation are delegated to the
 * shared extension module (extension/lib/syncmath.js) so the server and the
 * extension can never disagree.
 */
'use strict';

const syncmath = require('../../extension/lib/syncmath.js');

const { MIN_RATE, MAX_RATE, MAX_VIDEO_TIME, isValidVideoTime, normalizeMediaUrl } = syncmath;

const PROTOCOL_VERSION = 3;
const SUPPORTED_VERSIONS = Object.freeze([3]);
const KDF = 'pbkdf2-sha256';

const ROOM_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const LEGACY_HASH_RE = /^[a-fA-F0-9]{64}$/;

const ACTION_OPS = Object.freeze(['play', 'pause', 'seek', 'rate']);
const BUFFER_REASONS = Object.freeze(['buffer', 'ad', 'stall']);

const MAX_NAME = 24;
const MAX_CLIENT = 64;
const MAX_URL = 2048;
const MAX_TITLE = 200;
const MAX_ERROR_MESSAGE = 200;
const DEFAULT_NAME = '成员';

/** §5.5 — every error code, its fatality and the WebSocket close code used. */
const ERROR_CODES = Object.freeze({
  BAD_MESSAGE: Object.freeze({ fatal: true, closeCode: 1002 }),
  PAYLOAD_TOO_LARGE: Object.freeze({ fatal: true, closeCode: 1009 }),
  RATE_LIMIT: Object.freeze({ fatal: true, closeCode: 1008 }),
  UNSUPPORTED_VERSION: Object.freeze({ fatal: true, closeCode: 1002 }),
  NOT_JOINED: Object.freeze({ fatal: true, closeCode: 1008 }),
  ALREADY_JOINED: Object.freeze({ fatal: true, closeCode: 1008 }),
  BAD_ROOM_ID: Object.freeze({ fatal: false, closeCode: null }),
  ROOM_FULL: Object.freeze({ fatal: true, closeCode: 1008 }),
  ROOM_CAPACITY: Object.freeze({ fatal: true, closeCode: 1008 }),
  AUTH_FAILED: Object.freeze({ fatal: true, closeCode: 1008 }),
  AUTH_LOCKED: Object.freeze({ fatal: true, closeCode: 1008 }),
  TICKET_INVALID: Object.freeze({ fatal: true, closeCode: 1008 }),
  BAD_ACTION: Object.freeze({ fatal: false, closeCode: null }),
  BAD_BUFFER_STATE: Object.freeze({ fatal: false, closeCode: null }),
  SERVER_SHUTDOWN: Object.freeze({ fatal: true, closeCode: 1001 }),
  INTERNAL: Object.freeze({ fatal: true, closeCode: 1011 })
});

function ok(value) {
  return { ok: true, code: null, message: null, value };
}

function fail(code, message) {
  return { ok: false, code, message, value: null };
}

function truncateMessage(message) {
  const text = typeof message === 'string' && message !== '' ? message : 'error';
  return text.slice(0, MAX_ERROR_MESSAGE);
}

function isFatal(code) {
  const def = ERROR_CODES[code];
  return def ? def.fatal : true;
}

function closeCodeFor(code) {
  const def = ERROR_CODES[code];
  return def && def.closeCode !== null ? def.closeCode : 1008;
}

function isValidRoomId(value) {
  return typeof value === 'string' && ROOM_ID_RE.test(value);
}

/** Strict base64url decode: rejects padding, whitespace and non-canonical input. */
function decodeBase64url(value) {
  if (typeof value !== 'string' || value === '' || !BASE64URL_RE.test(value)) return null;
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.length === 0) return null;
  if (buffer.toString('base64url') !== value) return null;
  return buffer;
}

function isValidRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= MIN_RATE && value <= MAX_RATE;
}

function cleanName(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().slice(0, MAX_NAME);
  return text === '' ? undefined : text;
}

/** §1/§2 — structural validation of one text frame. */
function parseMessage(text) {
  if (typeof text !== 'string') {
    return fail('BAD_MESSAGE', 'message must be a UTF-8 JSON text frame');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return fail('BAD_MESSAGE', 'message is not valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail('BAD_MESSAGE', 'message must be a JSON object');
  }
  if (typeof value.type !== 'string' || value.type === '') {
    return fail('BAD_MESSAGE', 'message must contain a non-empty string "type"');
  }
  return ok(value);
}

/** §3.1 */
function validateHello(message) {
  const v = message.v;
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    return fail('UNSUPPORTED_VERSION', 'HELLO.v must be an integer protocol version');
  }
  let client = '';
  if (message.client !== undefined) {
    if (typeof message.client !== 'string') {
      return fail('BAD_MESSAGE', 'HELLO.client must be a string');
    }
    client = message.client.trim().slice(0, MAX_CLIENT);
  }
  const name = cleanName(message.name);
  return ok({ v, client, name });
}

/**
 * Version negotiation. v is the highest version the client supports; the
 * server answers with the highest version both sides support.
 */
function resolveVersion(v, options = {}) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return { ok: false, protocolVersion: null, legacy: false };
  if (v === 2 && options.allowLegacy) return { ok: true, protocolVersion: 2, legacy: true };
  if (v >= PROTOCOL_VERSION) return { ok: true, protocolVersion: PROTOCOL_VERSION, legacy: false };
  return { ok: false, protocolVersion: null, legacy: false };
}

/** §3.3 */
function validateAuthRequest(message) {
  if (!isValidRoomId(message.roomId)) {
    return fail('BAD_ROOM_ID', 'roomId must match /^[A-Za-z0-9_-]{3,40}$/');
  }
  return ok({ roomId: message.roomId });
}

/** §3.5 — dispatch on field presence: ticket | proof(+verifier). */
function validateAuth(message) {
  if (!isValidRoomId(message.roomId)) {
    return fail('BAD_ROOM_ID', 'roomId must match /^[A-Za-z0-9_-]{3,40}$/');
  }
  const name = cleanName(message.name);

  if (message.ticket !== undefined) {
    if (typeof message.ticket !== 'string' || message.ticket === '' || message.ticket.length > 1024) {
      return fail('TICKET_INVALID', 'ticket must be a non-empty opaque string');
    }
    return ok({ form: 'ticket', roomId: message.roomId, name, ticket: message.ticket });
  }

  if (typeof message.proof !== 'string' || typeof message.nonce !== 'string') {
    return fail('BAD_MESSAGE', 'AUTH requires either "ticket" or both "nonce" and "proof"');
  }
  const proof = decodeBase64url(message.proof);
  if (!proof || proof.length !== 32) {
    return fail('AUTH_FAILED', 'proof must be base64url of 32 bytes');
  }
  const nonce = decodeBase64url(message.nonce);
  if (!nonce || nonce.length !== 32) {
    return fail('AUTH_FAILED', 'nonce must be base64url of 32 bytes');
  }
  let verifier;
  if (message.verifier !== undefined) {
    if (typeof message.verifier !== 'string') {
      return fail('AUTH_FAILED', 'verifier must be a base64url string');
    }
    const bytes = decodeBase64url(message.verifier);
    if (!bytes || bytes.length !== 32) {
      return fail('AUTH_FAILED', 'verifier must be base64url of 32 bytes');
    }
    verifier = message.verifier;
  }
  return ok({
    form: 'proof',
    roomId: message.roomId,
    name,
    nonce: message.nonce,
    proof: message.proof,
    verifier
  });
}

/** §5.1 — an invalid PING is dropped silently (§1: ignore type-mismatched messages). */
function validatePing(message) {
  const t0 = message.t0;
  if (typeof t0 !== 'number' || !Number.isFinite(t0) || t0 < 0) {
    return fail('BAD_MESSAGE', 'PING.t0 must be a non-negative finite number');
  }
  return ok({ t0 });
}

/** §5.2 */
function validateAction(message) {
  const op = message.op;
  if (typeof op !== 'string' || !ACTION_OPS.includes(op)) {
    return fail('BAD_ACTION', 'op must be one of play|pause|seek|rate');
  }
  if (!isValidVideoTime(message.videoTime)) {
    return fail('BAD_ACTION', `videoTime must be a finite number within [0, ${MAX_VIDEO_TIME}]`);
  }
  let rate;
  if (op === 'rate') {
    if (!isValidRate(message.rate)) {
      return fail('BAD_ACTION', `rate is required for op "rate" and must be within [${MIN_RATE}, ${MAX_RATE}]`);
    }
    rate = message.rate;
  } else if (message.rate !== undefined) {
    if (!isValidRate(message.rate)) {
      return fail('BAD_ACTION', `rate must be within [${MIN_RATE}, ${MAX_RATE}]`);
    }
    rate = message.rate;
  }

  let url;
  if (message.url !== undefined) {
    if (typeof message.url !== 'string') {
      return fail('BAD_ACTION', 'url must be a string');
    }
    url = normalizeMediaUrl(message.url.slice(0, MAX_URL));
  }

  let title;
  if (message.title !== undefined) {
    if (typeof message.title !== 'string') {
      return fail('BAD_ACTION', 'title must be a string');
    }
    title = message.title.trim().slice(0, MAX_TITLE);
  }

  let clientSeq;
  if (message.clientSeq !== undefined) {
    if (!Number.isInteger(message.clientSeq)) {
      return fail('BAD_ACTION', 'clientSeq must be an integer');
    }
    clientSeq = message.clientSeq;
  }

  return ok({ op, videoTime: message.videoTime, rate, url, title, clientSeq });
}

/** §5.3 */
function validateBufferState(message) {
  if (typeof message.isBuffering !== 'boolean') {
    return fail('BAD_BUFFER_STATE', 'isBuffering must be a boolean');
  }
  if (!isValidVideoTime(message.currentTime)) {
    return fail('BAD_BUFFER_STATE', `currentTime must be a finite number within [0, ${MAX_VIDEO_TIME}]`);
  }
  const reason = message.reason === undefined ? 'buffer' : message.reason;
  if (typeof reason !== 'string' || !BUFFER_REASONS.includes(reason)) {
    return fail('BAD_BUFFER_STATE', 'reason must be one of buffer|ad|stall');
  }
  return ok({ isBuffering: message.isBuffering, currentTime: message.currentTime, reason });
}

/** §5.4 */
function validateLeave() {
  return ok({});
}

/** §8 — v2 JOIN{roomId,passcodeHash,name}; only accepted with ALLOW_LEGACY_AUTH=1. */
function validateLegacyJoin(message) {
  if (!isValidRoomId(message.roomId)) {
    return fail('BAD_ROOM_ID', 'roomId must match /^[A-Za-z0-9_-]{3,40}$/');
  }
  const hash = message.passcodeHash;
  if (typeof hash !== 'string' || (hash !== '' && !LEGACY_HASH_RE.test(hash))) {
    return fail('AUTH_FAILED', 'passcodeHash must be empty or 64 hexadecimal characters');
  }
  const name = cleanName(message.name);
  return ok({ roomId: message.roomId, passcodeHash: hash.toLowerCase(), name });
}

module.exports = {
  PROTOCOL_VERSION,
  SUPPORTED_VERSIONS,
  KDF,
  ROOM_ID_RE,
  ACTION_OPS,
  BUFFER_REASONS,
  ERROR_CODES,
  MAX_NAME,
  MAX_CLIENT,
  MAX_URL,
  MAX_TITLE,
  MAX_ERROR_MESSAGE,
  DEFAULT_NAME,
  MIN_RATE,
  MAX_RATE,
  MAX_VIDEO_TIME,
  isValidRoomId,
  isValidRate,
  isValidVideoTime,
  decodeBase64url,
  truncateMessage,
  isFatal,
  closeCodeFor,
  parseMessage,
  validateHello,
  resolveVersion,
  validateAuthRequest,
  validateAuth,
  validatePing,
  validateAction,
  validateBufferState,
  validateLeave,
  validateLegacyJoin
};
