/* SyncPulse 2.0 — shared sync math (single source of truth).
 *
 * UMD: usable as a classic <script>/content script (exposes globalThis.SyncPulseSync),
 * as an MV3 classic service worker via importScripts(), and from Node CommonJS via require().
 * No DOM / WebSocket / chrome APIs in here — keep it pure so it can be unit tested.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SyncPulseSync = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MIN_RATE = 0.25;
  var MAX_RATE = 4;
  var MAX_VIDEO_TIME = 7 * 24 * 3600;

  var DEFAULT_TOLERANCE = Object.freeze({
    none: 0.08, // below this: do nothing
    nudge: 0.35, // at/above this: seek instead of rate nudging
    seek: 1.2, // at/above this: hard seek + reset playbackRate
    maxNudge: 0.05 // max relative playbackRate deviation while nudging
  });

  var TRACKING_PARAMS = [
    'spm_id_from',
    'from_source',
    'from',
    't',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'vd_source',
    'share_source',
    'share_medium',
    'share_plat',
    'share_session_id',
    'share_tag',
    'bbid',
    'ts'
  ];

  function num(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  /** Room playback position (seconds) at serverNowMs, per docs/PROTOCOL.md §4. */
  function projectTime(state, serverNowMs) {
    if (!state || typeof state !== 'object') return 0;
    var anchor = num(state.anchorVideoTime, 0);
    var rate = clampRate(num(state.rate, 1));
    if (!state.playing) return Math.max(0, anchor);
    var anchorServerTime = num(state.anchorServerTime, 0);
    var now = num(serverNowMs, anchorServerTime);
    var elapsedSec = Math.max(0, (now - anchorServerTime) / 1000);
    return Math.max(0, anchor + elapsedSec * rate);
  }

  /** NTP-style clock offset from [{t0,t1,t2,t3}] samples -> {offsetMs, rttMs}. */
  function estimateOffset(samples) {
    var valid = [];
    if (Array.isArray(samples)) {
      for (var i = 0; i < samples.length; i++) {
        var s = samples[i];
        if (!s || typeof s !== 'object') continue;
        var t0 = num(s.t0, NaN);
        var t1 = num(s.t1, NaN);
        var t2 = num(s.t2, NaN);
        var t3 = num(s.t3, NaN);
        if (!Number.isFinite(t0) || !Number.isFinite(t1) || !Number.isFinite(t2) || !Number.isFinite(t3)) continue;
        var rtt = Math.max(0, t3 - t0 - (t2 - t1));
        var offset = (t1 - t0 + (t2 - t3)) / 2;
        if (!Number.isFinite(rtt) || !Number.isFinite(offset)) continue;
        valid.push({ rtt: rtt, offset: offset });
      }
    }
    if (valid.length === 0) return { offsetMs: 0, rttMs: 0 };
    var byRtt = valid.slice().sort(function (a, b) { return a.rtt - b.rtt; });
    var keep = Math.max(1, Math.ceil(byRtt.length * 0.75));
    var best = byRtt.slice(0, keep).sort(function (a, b) { return a.offset - b.offset; });
    return { offsetMs: best[Math.floor(best.length / 2)].offset, rttMs: byRtt[0].rtt };
  }

  /** Clamp a playback rate into the protocol-allowed range; non-finite -> 1. */
  function clampRate(rate) {
    var r = num(rate, 1);
    if (r < MIN_RATE) return MIN_RATE;
    if (r > MAX_RATE) return MAX_RATE;
    return r;
  }

  /** Decide how to correct local playback given diffSec = expected - actual. */
  function classifyDrift(diffSec, opts) {
    var tol = Object.assign({}, DEFAULT_TOLERANCE, opts || {});
    var diff = num(diffSec, 0);
    var abs = Math.abs(diff);
    if (abs < tol.none) return { mode: 'none', rateFactor: 1, hard: false, diff: diff };
    if (abs >= tol.nudge) {
      return { mode: 'seek', rateFactor: 1, hard: abs >= tol.seek, diff: diff };
    }
    var delta = diff * 0.25;
    if (delta > tol.maxNudge) delta = tol.maxNudge;
    if (delta < -tol.maxNudge) delta = -tol.maxNudge;
    return { mode: 'nudge', rateFactor: 1 + delta, hard: false, diff: diff };
  }

  /** True when state.seq is strictly newer than lastSeq (stale snapshots must be dropped). */
  function isNewerState(state, lastSeq) {
    if (!state || typeof state !== 'object') return false;
    var seq = state.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return false;
    return seq > num(lastSeq, 0);
  }

  /** Strip tracking params and fragments so peers compare the same media URL. */
  function normalizeMediaUrl(raw, extraParams) {
    if (typeof raw !== 'string' || raw === '') return '';
    var text = raw.trim().slice(0, 2048);
    try {
      var u = new URL(text);
      var drop = TRACKING_PARAMS.concat(Array.isArray(extraParams) ? extraParams : []);
      for (var i = 0; i < drop.length; i++) {
        if (drop[i]) u.searchParams.delete(drop[i]);
      }
      u.hash = '';
      return u.toString();
    } catch (err) {
      return text;
    }
  }

  /** True when a video time value is acceptable for ACTION / BUFFER_STATE. */
  function isValidVideoTime(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_VIDEO_TIME;
  }

  return {
    MIN_RATE: MIN_RATE,
    MAX_RATE: MAX_RATE,
    MAX_VIDEO_TIME: MAX_VIDEO_TIME,
    DEFAULT_TOLERANCE: DEFAULT_TOLERANCE,
    TRACKING_PARAMS: TRACKING_PARAMS,
    projectTime: projectTime,
    estimateOffset: estimateOffset,
    clampRate: clampRate,
    classifyDrift: classifyDrift,
    isNewerState: isNewerState,
    normalizeMediaUrl: normalizeMediaUrl,
    isValidVideoTime: isValidVideoTime
  };
});
