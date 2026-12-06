/* SyncPulse 2.0 server — sliding window rate limiting (docs/PROTOCOL.md §6).
 *
 * A sliding window keeps one timestamp list per key and drops entries older
 * than windowMs on every access, so a client cannot burst at a window
 * boundary the way a fixed window allows.
 */
'use strict';

/**
 * @param {object} options
 * @param {number} options.limit     allowed hits per window
 * @param {number} options.windowMs  window length in milliseconds
 * @param {() => number} [options.now]
 * @param {number} [options.maxKeys] upper bound on tracked keys (memory guard)
 */
function createSlidingWindow(options) {
  const limit = options.limit;
  const windowMs = options.windowMs;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const maxKeys = options.maxKeys || 10000;
  const buckets = new Map();

  function pruneKey(key, t) {
    const list = buckets.get(key);
    if (!list) return [];
    const cutoff = t - windowMs;
    let drop = 0;
    while (drop < list.length && list[drop] <= cutoff) drop += 1;
    if (drop > 0) list.splice(0, drop);
    if (list.length === 0) {
      buckets.delete(key);
      return [];
    }
    return list;
  }

  function enforceCap() {
    if (buckets.size <= maxKeys) return;
    let excess = buckets.size - maxKeys;
    for (const key of buckets.keys()) {
      if (excess <= 0) break;
      buckets.delete(key);
      excess -= 1;
    }
  }

  /** Record a hit. Returns {allowed, remaining, resetAt, count}. */
  function allow(key) {
    const t = now();
    const list = pruneKey(key, t);
    if (list.length >= limit) {
      buckets.set(key, list);
      return { allowed: false, remaining: 0, resetAt: list[0] + windowMs, count: list.length };
    }
    list.push(t);
    buckets.set(key, list);
    enforceCap();
    return {
      allowed: true,
      remaining: limit - list.length,
      resetAt: list[0] + windowMs,
      count: list.length
    };
  }

  /** Inspect without recording a hit. */
  function peek(key) {
    const t = now();
    const list = pruneKey(key, t);
    if (list.length === 0) buckets.delete(key);
    return { count: list.length, remaining: Math.max(0, limit - list.length), resetAt: list.length ? list[0] + windowMs : 0 };
  }

  function reset(key) {
    buckets.delete(key);
  }

  function prune() {
    const t = now();
    for (const key of [...buckets.keys()]) pruneKey(key, t);
  }

  function clear() {
    buckets.clear();
  }

  return {
    limit,
    windowMs,
    allow,
    peek,
    reset,
    prune,
    clear,
    size: () => buckets.size
  };
}

module.exports = { createSlidingWindow };
