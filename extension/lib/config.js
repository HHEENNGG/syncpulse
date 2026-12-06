/* SyncPulse 2.0 — config & settings (UMD, pure logic).
 *
 * UMD: classic service worker via importScripts() -> globalThis.SyncPulseConfig,
 * content script via <script>/manifest js array -> globalThis.SyncPulseConfig,
 * Node CommonJS via require() -> module.exports.
 * No DOM / chrome / WebSocket APIs in here so it can be unit tested.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SyncPulseConfig = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------- storage keys (docs/INTERNAL_API.md §2) ---------- */

  var STORAGE_KEYS = Object.freeze({
    CONFIG: 'syncPulseConfig',
    SETTINGS: 'syncPulseSettings',
    BOUND_TAB: 'syncPulseBoundTabId',
    TICKET: 'syncPulseTicket',
    MANUAL_VIDEO: 'syncPulseManualVideo'
  });

  /* Extra key (not in INTERNAL_API §2): persists "should the service worker
   * auto-reconnect after being recycled" so a fatal auth error does not turn
   * into an endless reconnect loop across service worker restarts. */
  var AUTO_RECONNECT_KEY = 'syncPulseAutoReconnect';

  /* ---------- limits ---------- */

  var ROOM_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;
  var MAX_URL_LEN = 2048;
  var MAX_PASSCODE_LEN = 128;
  var MAX_PEER_NAME_LEN = 24;
  var MAX_TITLE_LEN = 200;
  var MAX_SELECTOR_LEN = 1024;
  var MAX_MANUAL_ENTRIES = 64;

  var HUD_POSITIONS = Object.freeze(['top-right', 'top-left', 'bottom-right', 'bottom-left']);
  var SYNC_INTERVAL_RANGE = Object.freeze([1000, 5000]);
  var TOLERANCE_RANGES = Object.freeze({
    none: Object.freeze([0.02, 0.5]),
    nudge: Object.freeze([0.1, 2]),
    seek: Object.freeze([0.5, 10]),
    maxNudge: Object.freeze([0.01, 0.2])
  });

  /* ---------- defaults ---------- */

  var DEFAULT_CONFIG = Object.freeze({
    serverUrl: 'ws://127.0.0.1:8090',
    roomId: '',
    passcode: '',
    peerName: '观众'
  });

  var DEFAULT_TOLERANCE = Object.freeze({ none: 0.08, nudge: 0.35, seek: 1.2, maxNudge: 0.05 });

  var DEFAULT_SETTINGS = Object.freeze({
    hudEnabled: true,
    hudPosition: 'top-right',
    actionToast: true,
    autoFollowRoomUrl: false,
    autoOpenOnJoin: true,
    suppressDuringAds: true,
    notifications: true,
    syncIntervalMs: 1000,
    tolerance: DEFAULT_TOLERANCE
  });

  /* ---------- primitives ---------- */

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function boolOr(v, fallback) {
    return typeof v === 'boolean' ? v : fallback;
  }

  function toNumber(v) {
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && v.trim() !== '') return Number(v);
    return NaN;
  }

  function clampNumber(v, min, max, fallback) {
    var n = toNumber(v);
    if (!Number.isFinite(n)) return fallback;
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  function round4(n) {
    return Math.round(n * 10000) / 10000;
  }

  function cleanText(v, max) {
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  }

  /* ---------- settings ---------- */

  function sanitizeTolerance(input) {
    var src = isPlainObject(input) ? input : {};
    var t = {
      none: round4(clampNumber(src.none, TOLERANCE_RANGES.none[0], TOLERANCE_RANGES.none[1], DEFAULT_TOLERANCE.none)),
      nudge: round4(clampNumber(src.nudge, TOLERANCE_RANGES.nudge[0], TOLERANCE_RANGES.nudge[1], DEFAULT_TOLERANCE.nudge)),
      seek: round4(clampNumber(src.seek, TOLERANCE_RANGES.seek[0], TOLERANCE_RANGES.seek[1], DEFAULT_TOLERANCE.seek)),
      maxNudge: round4(clampNumber(src.maxNudge, TOLERANCE_RANGES.maxNudge[0], TOLERANCE_RANGES.maxNudge[1], DEFAULT_TOLERANCE.maxNudge))
    };
    /* Invariant: none < nudge < seek. Clamping alone cannot guarantee it, so
     * repair the ordering with the smallest legal step. */
    if (!(t.nudge > t.none)) {
      t.nudge = round4(Math.min(TOLERANCE_RANGES.nudge[1], Math.max(TOLERANCE_RANGES.nudge[0], t.none + 0.05)));
    }
    if (!(t.seek > t.nudge)) {
      t.seek = round4(Math.min(TOLERANCE_RANGES.seek[1], Math.max(TOLERANCE_RANGES.seek[0], t.nudge + 0.1)));
    }
    return t;
  }

  /** Drop unknown fields, clamp every value, keep the documented invariants. */
  function sanitizeSettings(input) {
    var src = isPlainObject(input) ? input : {};
    return {
      hudEnabled: boolOr(src.hudEnabled, DEFAULT_SETTINGS.hudEnabled),
      hudPosition: HUD_POSITIONS.indexOf(src.hudPosition) >= 0 ? src.hudPosition : DEFAULT_SETTINGS.hudPosition,
      actionToast: boolOr(src.actionToast, DEFAULT_SETTINGS.actionToast),
      autoFollowRoomUrl: boolOr(src.autoFollowRoomUrl, DEFAULT_SETTINGS.autoFollowRoomUrl),
      autoOpenOnJoin: boolOr(src.autoOpenOnJoin, DEFAULT_SETTINGS.autoOpenOnJoin),
      suppressDuringAds: boolOr(src.suppressDuringAds, DEFAULT_SETTINGS.suppressDuringAds),
      notifications: boolOr(src.notifications, DEFAULT_SETTINGS.notifications),
      syncIntervalMs: Math.round(clampNumber(src.syncIntervalMs, SYNC_INTERVAL_RANGE[0], SYNC_INTERVAL_RANGE[1], DEFAULT_SETTINGS.syncIntervalMs)),
      tolerance: sanitizeTolerance(src.tolerance)
    };
  }

  /* ---------- config ---------- */

  function isValidRoomId(v) {
    return typeof v === 'string' && ROOM_ID_RE.test(v);
  }

  function isValidServerUrl(v) {
    if (typeof v !== 'string' || v === '' || v.length > MAX_URL_LEN) return false;
    var u;
    try {
      u = new URL(v);
    } catch (err) {
      return false;
    }
    return (u.protocol === 'ws:' || u.protocol === 'wss:') && Boolean(u.hostname);
  }

  /** Normalize types/lengths only — format validation lives in validateConfig(). */
  function sanitizeConfig(input) {
    var src = isPlainObject(input) ? input : {};
    var serverUrl = cleanText(src.serverUrl, MAX_URL_LEN);
    if (!isValidServerUrl(serverUrl)) serverUrl = DEFAULT_CONFIG.serverUrl;
    var peerName = cleanText(src.peerName, MAX_PEER_NAME_LEN) || DEFAULT_CONFIG.peerName;
    return {
      serverUrl: serverUrl,
      roomId: cleanText(src.roomId, 40),
      passcode: typeof src.passcode === 'string' ? src.passcode.slice(0, MAX_PASSCODE_LEN) : '',
      peerName: peerName
    };
  }

  /** Format check used by POPUP_CONNECT before touching the socket. */
  function validateConfig(input) {
    var src = isPlainObject(input) ? input : {};
    var serverUrl = cleanText(src.serverUrl, MAX_URL_LEN);
    if (!isValidServerUrl(serverUrl)) {
      return { ok: false, code: 'BAD_SERVER_URL', error: '服务端地址必须以 ws:// 或 wss:// 开头' };
    }
    var roomId = typeof src.roomId === 'string' ? src.roomId.trim() : '';
    if (!isValidRoomId(roomId)) {
      return { ok: false, code: 'BAD_ROOM_ID', error: '房间号需为 3–40 位字母、数字、- 或 _' };
    }
    return { ok: true, code: '', error: '' };
  }

  /* ---------- ticket / manual video selection ---------- */

  function sanitizeTicket(input) {
    if (!isPlainObject(input)) return null;
    var roomId = cleanText(input.roomId, 40);
    var tk = cleanText(input.ticket, 512);
    var exp = toNumber(input.exp);
    if (!isValidRoomId(roomId) || !tk) return null;
    return { roomId: roomId, ticket: tk, exp: Number.isFinite(exp) ? exp : 0 };
  }

  function sanitizeManualVideoMap(input) {
    var out = {};
    if (!isPlainObject(input)) return out;
    var keys = Object.keys(input);
    var kept = 0;
    for (var i = 0; i < keys.length; i++) {
      if (kept >= MAX_MANUAL_ENTRIES) break;
      var origin = keys[i];
      if (typeof origin !== 'string' || origin === '' || origin.length > 256) continue;
      var entry = input[origin];
      if (!isPlainObject(entry)) continue;
      var index = toNumber(entry.index);
      var selector = typeof entry.selector === 'string' ? entry.selector.slice(0, MAX_SELECTOR_LEN) : '';
      var hasIndex = Number.isFinite(index) && index >= 0;
      if (!hasIndex && !selector) continue;
      out[origin] = { index: hasIndex ? Math.floor(index) : 0, selector: selector };
      kept++;
    }
    return out;
  }

  return {
    STORAGE_KEYS: STORAGE_KEYS,
    AUTO_RECONNECT_KEY: AUTO_RECONNECT_KEY,
    ROOM_ID_RE: ROOM_ID_RE,
    HUD_POSITIONS: HUD_POSITIONS,
    SYNC_INTERVAL_RANGE: SYNC_INTERVAL_RANGE,
    TOLERANCE_RANGES: TOLERANCE_RANGES,
    MAX_URL_LEN: MAX_URL_LEN,
    MAX_PASSCODE_LEN: MAX_PASSCODE_LEN,
    MAX_PEER_NAME_LEN: MAX_PEER_NAME_LEN,
    MAX_TITLE_LEN: MAX_TITLE_LEN,
    MAX_MANUAL_ENTRIES: MAX_MANUAL_ENTRIES,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    DEFAULT_TOLERANCE: DEFAULT_TOLERANCE,
    isValidRoomId: isValidRoomId,
    isValidServerUrl: isValidServerUrl,
    sanitizeSettings: sanitizeSettings,
    sanitizeTolerance: sanitizeTolerance,
    sanitizeConfig: sanitizeConfig,
    validateConfig: validateConfig,
    sanitizeTicket: sanitizeTicket,
    sanitizeManualVideoMap: sanitizeManualVideoMap,
    clampNumber: clampNumber,
    cleanText: cleanText
  };
});
