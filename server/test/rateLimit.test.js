'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSlidingWindow } = require('../src/rateLimit.js');
const { createClock } = require('./helpers.js');

function makeLimiter(limit, windowMs, options = {}) {
  const clock = createClock();
  const limiter = createSlidingWindow(Object.assign({ limit, windowMs, now: clock.now }, options));
  return { clock, limiter };
}

test('a sliding window allows exactly `limit` hits inside the window', () => {
  const { limiter } = makeLimiter(3, 1000);
  assert.deepEqual(limiter.allow('k'), { allowed: true, remaining: 2, resetAt: 1700000000000 + 1000, count: 1 });
  assert.equal(limiter.allow('k').allowed, true);
  assert.equal(limiter.allow('k').allowed, true);
  const denied = limiter.allow('k');
  assert.equal(denied.allowed, false);
  assert.equal(denied.remaining, 0);
  assert.equal(denied.count, 3);
  assert.equal(limiter.size(), 1);
});

test('a denied hit is not recorded', () => {
  const { limiter } = makeLimiter(1, 1000);
  assert.equal(limiter.allow('k').allowed, true);
  assert.equal(limiter.allow('k').allowed, false);
  assert.equal(limiter.peek('k').count, 1);
});

test('the window slides: old hits stop counting', () => {
  const { clock, limiter } = makeLimiter(2, 1000);
  limiter.allow('k');
  clock.advance(500);
  limiter.allow('k');
  assert.equal(limiter.allow('k').allowed, false);

  clock.advance(500); // first hit is now exactly 1000ms old
  assert.equal(limiter.allow('k').allowed, true);
  assert.equal(limiter.peek('k').count, 2);

  clock.advance(1000);
  assert.equal(limiter.peek('k').count, 0);
  assert.equal(limiter.size(), 0, 'an empty bucket is dropped');
});

test('keys are independent', () => {
  const { limiter } = makeLimiter(1, 1000);
  assert.equal(limiter.allow('a').allowed, true);
  assert.equal(limiter.allow('b').allowed, true);
  assert.equal(limiter.allow('a').allowed, false);
  assert.equal(limiter.allow('b').allowed, false);
  assert.equal(limiter.size(), 2);
});

test('peek does not record a hit and reset clears one key', () => {
  const { limiter } = makeLimiter(2, 1000);
  assert.deepEqual(limiter.peek('k'), { count: 0, remaining: 2, resetAt: 0 });
  limiter.allow('k');
  assert.equal(limiter.peek('k').count, 1);
  assert.equal(limiter.peek('k').remaining, 1);

  limiter.reset('k');
  assert.equal(limiter.peek('k').count, 0);
  limiter.reset('missing');
});

test('prune and clear drop stale state', () => {
  const { clock, limiter } = makeLimiter(5, 1000);
  limiter.allow('a');
  limiter.allow('b');
  clock.advance(1000);
  limiter.prune();
  assert.equal(limiter.size(), 0);

  limiter.allow('c');
  limiter.clear();
  assert.equal(limiter.size(), 0);
});

test('maxKeys bounds the tracked key count', () => {
  const { limiter } = makeLimiter(5, 10000, { maxKeys: 3 });
  limiter.allow('a');
  limiter.allow('b');
  limiter.allow('c');
  limiter.allow('d');
  assert.equal(limiter.size(), 3);
  assert.equal(limiter.peek('a').count, 0, 'the oldest key was evicted');
  assert.equal(limiter.peek('d').count, 1);
});

test('resetAt reports when the oldest hit leaves the window', () => {
  const { clock, limiter } = makeLimiter(2, 1000);
  limiter.allow('k');
  clock.advance(400);
  const second = limiter.allow('k');
  assert.equal(second.resetAt, 1700000000000 + 1000);
  assert.equal(second.remaining, 0);
});

test('the limiter exposes its configuration', () => {
  const { limiter } = makeLimiter(7, 1234);
  assert.equal(limiter.limit, 7);
  assert.equal(limiter.windowMs, 1234);
});
