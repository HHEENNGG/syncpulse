/* SyncPulse 2.0 — exponential backoff with jitter (UMD, pure logic).
 *
 * delay(attempt) = min(maxMs, baseMs * factor^attempt) * (1 +/- jitter)
 * clamped into [minMs, maxMs] and rounded to whole milliseconds.
 * `random` is injectable so unit tests can pin the jitter.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SyncPulseBackoff = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = Object.freeze({
    baseMs: 1000,
    maxMs: 30000,
    minMs: 250,
    factor: 2,
    jitter: 0.25
  });

  function merge(opts) {
    var src = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    var out = {
      baseMs: pickNum(src.baseMs, DEFAULTS.baseMs),
      maxMs: pickNum(src.maxMs, DEFAULTS.maxMs),
      minMs: pickNum(src.minMs, DEFAULTS.minMs),
      factor: pickNum(src.factor, DEFAULTS.factor),
      jitter: pickNum(src.jitter, DEFAULTS.jitter)
    };
    if (out.baseMs < 1) out.baseMs = 1;
    if (out.maxMs < out.baseMs) out.maxMs = out.baseMs;
    if (out.minMs < 0) out.minMs = 0;
    if (out.minMs > out.maxMs) out.minMs = out.maxMs;
    if (out.factor < 1) out.factor = 1;
    if (out.jitter < 0) out.jitter = 0;
    if (out.jitter > 1) out.jitter = 1;
    out.random = typeof src.random === 'function' ? src.random : Math.random;
    return out;
  }

  function pickNum(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  /** Delay in ms for a zero-based attempt counter. */
  function computeDelay(attempt, opts, random) {
    var o = merge(opts);
    var n = typeof attempt === 'number' && Number.isFinite(attempt) ? Math.floor(attempt) : 0;
    if (n < 0) n = 0;
    /* Guard against Infinity from a huge attempt count. */
    var raw = o.baseMs * Math.pow(o.factor, n);
    var capped = Number.isFinite(raw) ? Math.min(o.maxMs, raw) : o.maxMs;
    var r = typeof random === 'function' ? random() : o.random();
    var rr = typeof r === 'number' && Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
    var delay = capped * (1 + (rr * 2 - 1) * o.jitter);
    if (!Number.isFinite(delay)) delay = capped;
    return Math.max(o.minMs, Math.min(o.maxMs, Math.round(delay)));
  }

  /** Stateful helper: next() advances the attempt counter, reset() rewinds it. */
  function create(opts) {
    var o = merge(opts);
    var attempt = 0;
    return {
      next: function () {
        var delay = computeDelay(attempt, o, o.random);
        attempt += 1;
        return delay;
      },
      reset: function () {
        attempt = 0;
      },
      peek: function () {
        return computeDelay(attempt, o, o.random);
      },
      attempts: function () {
        return attempt;
      },
      options: function () {
        return { baseMs: o.baseMs, maxMs: o.maxMs, minMs: o.minMs, factor: o.factor, jitter: o.jitter };
      }
    };
  }

  return {
    DEFAULTS: DEFAULTS,
    computeDelay: computeDelay,
    create: create
  };
});
