/* SyncPulse 2.0 — wire protocol v3 helpers (UMD, pure logic).
 *
 * Implements docs/PROTOCOL.md: client message construction, server message
 * validation/sanitization, error-code catalogue (user text + reconnect policy)
 * and the PBKDF2-SHA256 / HMAC-SHA256 proof + verifier computation.
 * Crypto uses WebCrypto (crypto.subtle), available in MV3 service workers and
 * in Node >= 19 — no DOM / chrome / WebSocket dependency.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SyncPulseProtocol = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var PROTOCOL_VERSION = 3;
  var CLIENT_ID = 'syncpulse-ext/2.2.0';

  var MAX_NAME_LEN = 24;
  var MAX_URL_LEN = 2048;
  var MAX_TITLE_LEN = 200;
  var MAX_MESSAGE_BYTES = 16384;
  var MIN_RATE = 0.25;
  var MAX_RATE = 4;
  var MAX_VIDEO_TIME = 604800; /* 7 days, seconds */
  var MIN_ITERATIONS = 1;
  var MAX_ITERATIONS = 2000000;
  var MAX_PEERS = 64;
  var TICKET_TTL_MS = 15 * 60 * 1000;

  var OPS = Object.freeze(['play', 'pause', 'seek', 'rate']);
  var BUFFER_REASONS = Object.freeze(['buffer', 'ad', 'stall']);
  var SERVER_TYPES = Object.freeze([
    'HELLO_OK', 'CHALLENGE', 'JOINED', 'ROOM_STATE', 'PONG', 'LEFT', 'ERROR'
  ]);
  var B64URL_RE = /^[A-Za-z0-9_-]+$/;

  /* ---------- error catalogue (PROTOCOL §5.5) ----------
   * action:
   *   'stop'      fatal for the session: do not auto-reconnect, tell the user
   *   'challenge' drop the ticket and fall back to the challenge flow
   *   'backoff'   close and reconnect with exponential backoff
   *   'ignore'    non-fatal field error, keep the connection
   */
  var ERROR_CATALOG = Object.freeze({
    BAD_MESSAGE: { fatal: true, action: 'backoff', text: '消息格式错误' },
    PAYLOAD_TOO_LARGE: { fatal: true, action: 'backoff', text: '消息过大' },
    RATE_LIMIT: { fatal: true, action: 'backoff', text: '操作过于频繁，已被服务端限流' },
    UNSUPPORTED_VERSION: { fatal: true, action: 'stop', text: '服务端协议版本不兼容，请升级扩展或服务端' },
    NOT_JOINED: { fatal: true, action: 'backoff', text: '尚未加入房间' },
    ALREADY_JOINED: { fatal: true, action: 'backoff', text: '已经加入房间' },
    BAD_ROOM_ID: { fatal: false, action: 'stop', text: '房间号格式不合法' },
    ROOM_FULL: { fatal: true, action: 'stop', text: '房间人数已满' },
    ROOM_CAPACITY: { fatal: true, action: 'stop', text: '服务端房间数量已达上限' },
    AUTH_FAILED: { fatal: true, action: 'stop', text: '房间密码不正确' },
    AUTH_LOCKED: { fatal: true, action: 'stop', text: '认证失败次数过多，请稍后再试' },
    TICKET_INVALID: { fatal: true, action: 'challenge', text: '重连票据已失效，正在重新认证' },
    BAD_ACTION: { fatal: false, action: 'ignore', text: '动作字段不合法' },
    BAD_BUFFER_STATE: { fatal: false, action: 'ignore', text: '缓冲状态字段不合法' },
    SERVER_SHUTDOWN: { fatal: true, action: 'backoff', text: '服务端正在重启，稍后自动重连' },
    INTERNAL: { fatal: true, action: 'backoff', text: '服务端内部错误' }
  });

  var UNKNOWN_ERROR = Object.freeze({ fatal: false, action: 'ignore', text: '未知错误' });

  /* ---------- small helpers ---------- */

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
  }

  function numOr(v, fallback) {
    var n = num(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function cleanText(v, max) {
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  }

  function cleanName(v) {
    var text = cleanText(v, MAX_NAME_LEN);
    return text || '成员';
  }

  function clampRateValue(v) {
    var n = num(v);
    if (!Number.isFinite(n)) return 1;
    if (n < MIN_RATE) return MIN_RATE;
    if (n > MAX_RATE) return MAX_RATE;
    return n;
  }

  function clampVideoTime(v) {
    var n = num(v);
    if (!Number.isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > MAX_VIDEO_TIME) return MAX_VIDEO_TIME;
    return n;
  }

  /* ---------- base64url ---------- */

  function base64urlEncode(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    var b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64urlDecode(text) {
    var t = String(text).replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4 !== 0) t += '=';
    var bin = typeof atob === 'function' ? atob(t) : Buffer.from(t, 'base64').toString('binary');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function getSubtle() {
    var c = typeof crypto !== 'undefined' && crypto ? crypto : (typeof globalThis !== 'undefined' ? globalThis.crypto : null);
    return c && c.subtle ? c.subtle : null;
  }

  /* ---------- client -> server builders ---------- */

  function buildHello(opts) {
    var src = isPlainObject(opts) ? opts : {};
    var msg = { type: 'HELLO', v: PROTOCOL_VERSION, client: CLIENT_ID };
    var name = cleanText(src.name, MAX_NAME_LEN);
    if (name) msg.name = name;
    return msg;
  }

  function buildAuthRequest(roomId) {
    return { type: 'AUTH_REQUEST', roomId: cleanText(roomId, 40) };
  }

  /** AUTH form (a)/(b): challenge answer, plus verifier when creating a room. */
  function buildAuthProof(input) {
    var src = isPlainObject(input) ? input : {};
    var roomId = cleanText(src.roomId, 40);
    var nonce = typeof src.nonce === 'string' ? src.nonce : '';
    var proof = typeof src.proof === 'string' ? src.proof : '';
    if (!roomId || !nonce || !proof) return null;
    var msg = {
      type: 'AUTH',
      roomId: roomId,
      name: cleanName(src.name),
      nonce: nonce,
      proof: proof
    };
    if (typeof src.verifier === 'string' && src.verifier) msg.verifier = src.verifier;
    return msg;
  }

  /** AUTH form (c): reconnect with a server-issued ticket. */
  function buildAuthTicket(input) {
    var src = isPlainObject(input) ? input : {};
    var roomId = cleanText(src.roomId, 40);
    var ticket = typeof src.ticket === 'string' ? src.ticket.trim() : '';
    if (!roomId || !ticket) return null;
    return { type: 'AUTH', roomId: roomId, name: cleanName(src.name), ticket: ticket.slice(0, 512) };
  }

  function buildPing(t0) {
    var t = num(t0);
    return { type: 'PING', t0: Number.isFinite(t) ? t : Date.now() };
  }

  /** ACTION builder — returns null when the payload violates PROTOCOL §5.2. */
  function buildAction(input) {
    var src = isPlainObject(input) ? input : {};
    if (OPS.indexOf(src.op) < 0) return null;
    var videoTime = num(src.videoTime);
    if (!Number.isFinite(videoTime) || videoTime < 0 || videoTime > MAX_VIDEO_TIME) return null;
    var msg = { type: 'ACTION', op: src.op, videoTime: videoTime };
    var rate = num(src.rate);
    if (src.op === 'rate') {
      if (!Number.isFinite(rate) || rate < MIN_RATE || rate > MAX_RATE) return null;
      msg.rate = rate;
    } else if (Number.isFinite(rate) && rate >= MIN_RATE && rate <= MAX_RATE) {
      msg.rate = rate;
    }
    var url = cleanText(src.url, MAX_URL_LEN);
    if (url) msg.url = url;
    var title = cleanText(src.title, MAX_TITLE_LEN);
    if (title) msg.title = title;
    var clientSeq = num(src.clientSeq);
    if (Number.isFinite(clientSeq) && clientSeq >= 0) msg.clientSeq = Math.floor(clientSeq);
    return msg;
  }

  /** BUFFER_STATE builder — returns null when the payload violates PROTOCOL §5.3. */
  function buildBufferState(input) {
    var src = isPlainObject(input) ? input : {};
    if (typeof src.isBuffering !== 'boolean') return null;
    var currentTime = num(src.currentTime);
    if (!Number.isFinite(currentTime) || currentTime < 0 || currentTime > MAX_VIDEO_TIME) return null;
    var reason = BUFFER_REASONS.indexOf(src.reason) >= 0 ? src.reason : 'buffer';
    return { type: 'BUFFER_STATE', isBuffering: src.isBuffering, currentTime: currentTime, reason: reason };
  }

  function buildLeave() {
    return { type: 'LEAVE' };
  }

  /* ---------- server -> client parsing ---------- */

  /** Parse + structurally validate an inbound frame; null when unusable. */
  function parseServerMessage(raw) {
    var text = typeof raw === 'string' ? raw : (raw && typeof raw.data === 'string' ? raw.data : null);
    if (typeof text !== 'string' || text === '' || text.length > MAX_MESSAGE_BYTES * 4) return null;
    var msg;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      return null;
    }
    if (!isPlainObject(msg) || typeof msg.type !== 'string' || msg.type === '') return null;
    return msg;
  }

  function isKnownServerType(type) {
    return SERVER_TYPES.indexOf(type) >= 0;
  }

  function sanitizeChallenge(msg) {
    if (!isPlainObject(msg) || msg.type !== 'CHALLENGE') return null;
    var roomId = cleanText(msg.roomId, 40);
    var nonce = typeof msg.nonce === 'string' ? msg.nonce : '';
    var salt = typeof msg.salt === 'string' ? msg.salt : '';
    var iterations = num(msg.iterations);
    var kdf = typeof msg.kdf === 'string' ? msg.kdf : '';
    var mode = msg.mode === 'create' ? 'create' : 'join';
    if (!roomId || !B64URL_RE.test(nonce) || !B64URL_RE.test(salt)) return null;
    if (!Number.isFinite(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) return null;
    if (kdf && kdf !== 'pbkdf2-sha256') return null;
    return {
      roomId: roomId,
      nonce: nonce,
      salt: salt,
      iterations: Math.floor(iterations),
      kdf: kdf || 'pbkdf2-sha256',
      mode: mode
    };
  }

  function sanitizePeers(input) {
    var out = [];
    if (!Array.isArray(input)) return out;
    for (var i = 0; i < input.length && out.length < MAX_PEERS; i++) {
      var p = input[i];
      if (!isPlainObject(p)) continue;
      out.push({
        id: cleanText(p.id, 128),
        name: cleanText(p.name, MAX_NAME_LEN) || '成员',
        buffering: p.buffering === true,
        stalled: p.stalled === true
      });
    }
    return out;
  }

  /** Normalize a roomState snapshot; null when it is not usable at all. */
  function sanitizeRoomState(input) {
    if (!isPlainObject(input)) return null;
    var seq = num(input.seq);
    if (!Number.isFinite(seq) || seq < 0) return null; /* seq is mandatory (PROTOCOL §4) */
    var state = {
      roomId: cleanText(input.roomId, 40),
      seq: Math.floor(seq),
      playing: input.playing === true,
      anchorVideoTime: clampVideoTime(input.anchorVideoTime),
      anchorServerTime: numOr(input.anchorServerTime, 0),
      rate: clampRateValue(input.rate),
      url: cleanText(input.url, MAX_URL_LEN),
      title: cleanText(input.title, MAX_TITLE_LEN),
      peers: sanitizePeers(input.peers),
      lastActor: cleanText(input.lastActor, 120),
      lastActorId: cleanText(input.lastActorId, 64),
      updatedAt: numOr(input.updatedAt, 0),
      resumeAt: numOr(input.resumeAt, 0)
    };
    var lastClientSeq = num(input.lastClientSeq);
    if (Number.isFinite(lastClientSeq)) state.lastClientSeq = Math.floor(lastClientSeq);
    return state;
  }

  function sanitizeJoined(msg) {
    if (!isPlainObject(msg) || msg.type !== 'JOINED') return null;
    var peerId = cleanText(msg.peerId, 128);
    var ticket = typeof msg.ticket === 'string' ? msg.ticket.trim().slice(0, 512) : '';
    if (!peerId) return null;
    return {
      peerId: peerId,
      ticket: ticket,
      serverTime: numOr(msg.serverTime, NaN),
      roomState: isPlainObject(msg.roomState) ? msg.roomState : null
    };
  }

  function sanitizeHelloOk(msg) {
    if (!isPlainObject(msg) || msg.type !== 'HELLO_OK') return null;
    return {
      protocolVersion: numOr(msg.protocolVersion, NaN),
      serverTime: numOr(msg.serverTime, NaN),
      maxPeers: numOr(msg.maxPeers, NaN),
      maxMessageBytes: numOr(msg.maxMessageBytes, NaN)
    };
  }

  function sanitizePong(msg) {
    if (!isPlainObject(msg) || msg.type !== 'PONG') return null;
    var t0 = num(msg.t0);
    var t1 = num(msg.t1);
    var t2 = num(msg.t2);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || !Number.isFinite(t2)) return null;
    return { t0: t0, t1: t1, t2: t2 };
  }

  /* ---------- error policy ---------- */

  function errorInfo(code) {
    return Object.prototype.hasOwnProperty.call(ERROR_CATALOG, code) ? ERROR_CATALOG[code] : UNKNOWN_ERROR;
  }

  function describeError(code) {
    if (typeof code !== 'string' || code === '') return UNKNOWN_ERROR.text;
    var info = errorInfo(code);
    return info === UNKNOWN_ERROR ? '未知错误（' + code + '）' : info.text;
  }

  /**
   * What should the client do with this ERROR frame?
   * -> 'stop' | 'challenge' | 'backoff' | 'ignore'
   * Unknown codes fall back to the frame's own `fatal` flag.
   */
  function reconnectDecision(code, frameFatal) {
    if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CATALOG, code)) {
      return ERROR_CATALOG[code].action;
    }
    return frameFatal === true ? 'backoff' : 'ignore';
  }

  function isFatalCode(code) {
    return errorInfo(code).fatal === true;
  }

  function shouldStopReconnect(code) {
    return reconnectDecision(code) === 'stop';
  }

  /* ---------- auth crypto ---------- */

  /** key = PBKDF2-SHA256(passcode, salt, iterations, 32 bytes) */
  async function deriveKey(passcode, saltB64u, iterations) {
    var subtle = getSubtle();
    if (!subtle) throw new Error('webcrypto-unavailable');
    var enc = new TextEncoder();
    var baseKey = await subtle.importKey(
      'raw',
      enc.encode(typeof passcode === 'string' ? passcode : ''),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    var bits = await subtle.deriveBits(
      { name: 'PBKDF2', salt: base64urlDecode(saltB64u), iterations: Math.floor(iterations), hash: 'SHA-256' },
      baseKey,
      256
    );
    return new Uint8Array(bits);
  }

  /**
   * proof = HMAC-SHA256(key, nonce + "|" + roomId), base64url
   * verifier = key, base64url (only sent when the challenge mode is "create")
   */
  async function computeProof(passcode, challenge, roomId) {
    var ch = isPlainObject(challenge) ? challenge : {};
    if (typeof ch.salt !== 'string' || typeof ch.nonce !== 'string') throw new Error('bad-challenge');
    var subtle = getSubtle();
    if (!subtle) throw new Error('webcrypto-unavailable');
    var key = await deriveKey(passcode, ch.salt, ch.iterations);
    var data = new TextEncoder().encode(String(ch.nonce) + '|' + String(roomId));
    var hmacKey = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    var sig = await subtle.sign('HMAC', hmacKey, data);
    var proofBytes = new Uint8Array(sig);
    return {
      key: key,
      proof: base64urlEncode(proofBytes),
      verifier: base64urlEncode(key)
    };
  }

  /** True when a stored ticket can still be used for AUTH form (c). */
  function ticketUsable(ticket, roomId, nowMs) {
    if (!isPlainObject(ticket)) return false;
    if (typeof ticket.ticket !== 'string' || ticket.ticket === '') return false;
    if (cleanText(ticket.roomId, 40) !== cleanText(roomId, 40)) return false;
    var exp = num(ticket.exp);
    var now = Number.isFinite(num(nowMs)) ? num(nowMs) : Date.now();
    return Number.isFinite(exp) && exp > now + 5000;
  }

  return {
    PROTOCOL_VERSION: PROTOCOL_VERSION,
    CLIENT_ID: CLIENT_ID,
    MAX_NAME_LEN: MAX_NAME_LEN,
    MAX_URL_LEN: MAX_URL_LEN,
    MAX_TITLE_LEN: MAX_TITLE_LEN,
    MAX_MESSAGE_BYTES: MAX_MESSAGE_BYTES,
    MIN_RATE: MIN_RATE,
    MAX_RATE: MAX_RATE,
    MAX_VIDEO_TIME: MAX_VIDEO_TIME,
    MAX_ITERATIONS: MAX_ITERATIONS,
    TICKET_TTL_MS: TICKET_TTL_MS,
    OPS: OPS,
    BUFFER_REASONS: BUFFER_REASONS,
    SERVER_TYPES: SERVER_TYPES,
    ERROR_CATALOG: ERROR_CATALOG,
    buildHello: buildHello,
    buildAuthRequest: buildAuthRequest,
    buildAuthProof: buildAuthProof,
    buildAuthTicket: buildAuthTicket,
    buildPing: buildPing,
    buildAction: buildAction,
    buildBufferState: buildBufferState,
    buildLeave: buildLeave,
    parseServerMessage: parseServerMessage,
    isKnownServerType: isKnownServerType,
    sanitizeChallenge: sanitizeChallenge,
    sanitizeRoomState: sanitizeRoomState,
    sanitizeJoined: sanitizeJoined,
    sanitizeHelloOk: sanitizeHelloOk,
    sanitizePong: sanitizePong,
    sanitizePeers: sanitizePeers,
    errorInfo: errorInfo,
    describeError: describeError,
    reconnectDecision: reconnectDecision,
    isFatalCode: isFatalCode,
    shouldStopReconnect: shouldStopReconnect,
    base64urlEncode: base64urlEncode,
    base64urlDecode: base64urlDecode,
    deriveKey: deriveKey,
    computeProof: computeProof,
    ticketUsable: ticketUsable
  };
});
