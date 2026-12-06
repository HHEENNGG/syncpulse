'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const Backoff = require('../lib/backoff.js');

test('computeDelay stays within [minMs, maxMs] for any attempt', () => {
  for (let attempt = 0; attempt < 40; attempt++) {
    for (const random of [() => 0, () => 0.5, () => 1]) {
      const delay = Backoff.computeDelay(attempt, { baseMs: 1000, maxMs: 30000, minMs: 250, jitter: 0.25 }, random);
      assert.ok(delay >= 250 && delay <= 30000, `attempt ${attempt} -> ${delay}`);
      assert.equal(delay, Math.round(delay));
    }
  }
});

test('computeDelay grows exponentially then caps', () => {
  const opts = { baseMs: 1000, maxMs: 30000, jitter: 0 };
  assert.equal(Backoff.computeDelay(0, opts, () => 0.5), 1000);
  assert.equal(Backoff.computeDelay(1, opts, () => 0.5), 2000);
  assert.equal(Backoff.computeDelay(2, opts, () => 0.5), 4000);
  assert.equal(Backoff.computeDelay(10, opts, () => 0.5), 30000);
  assert.equal(Backoff.computeDelay(100000, opts, () => 0.5), 30000); // no Infinity
});

test('jitter spreads the delay symmetrically', () => {
  const opts = { baseMs: 1000, maxMs: 30000, jitter: 0.25 };
  assert.equal(Backoff.computeDelay(0, opts, () => 0), 750);
  assert.equal(Backoff.computeDelay(0, opts, () => 1), 1250);
});

test('create/reset drive the attempt counter', () => {
  const b = Backoff.create({ baseMs: 100, minMs: 50, maxMs: 10000, jitter: 0 });
  assert.equal(b.attempts(), 0);
  assert.equal(b.next(), 100);
  assert.equal(b.next(), 200);
  assert.equal(b.next(), 400);
  assert.equal(b.attempts(), 3);
  b.reset();
  assert.equal(b.attempts(), 0);
  assert.equal(b.next(), 100);
});

test('invalid options fall back to sane defaults', () => {
  const b = Backoff.create({ baseMs: -5, maxMs: 'x', factor: 0, jitter: 9 });
  const o = b.options();
  assert.ok(o.baseMs >= 1);
  assert.ok(o.maxMs >= o.baseMs);
  assert.ok(o.factor >= 1);
  assert.ok(o.jitter >= 0 && o.jitter <= 1);
  const delay = b.next();
  assert.ok(Number.isFinite(delay) && delay >= 0);
});
