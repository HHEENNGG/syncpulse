'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Sync = require('../lib/syncmath.js');

test('projectTime anchors paused rooms and projects playing rooms', () => {
  const paused = { playing: false, anchorVideoTime: 42, anchorServerTime: 1000, rate: 2 };
  assert.equal(Sync.projectTime(paused, 999999), 42);
  const playing = { playing: true, anchorVideoTime: 10, anchorServerTime: 100000, rate: 1.5 };
  assert.equal(Sync.projectTime(playing, 102000), 13); // 10 + 2s * 1.5
  assert.equal(Sync.projectTime(playing, 99000), 10); // never negative elapsed
  assert.equal(Sync.projectTime(null, 0), 0);
});

test('estimateOffset recovers clock offset from NTP-style samples', () => {
  // server clock is +500ms ahead; each hop takes 20ms
  const samples = [];
  for (let i = 0; i < 6; i++) {
    const t0 = 1000 + i * 100;
    samples.push({ t0, t1: t0 + 20 + 500, t2: t0 + 20 + 500 + 5, t3: t0 + 45 });
  }
  const { offsetMs, rttMs } = Sync.estimateOffset(samples);
  assert.ok(Math.abs(offsetMs - 500) <= 5, `offset ${offsetMs}`);
  assert.ok(rttMs >= 0 && rttMs <= 45, `rtt ${rttMs}`);
  assert.deepEqual(Sync.estimateOffset([]), { offsetMs: 0, rttMs: 0 });
  assert.deepEqual(Sync.estimateOffset([{ t0: 'x' }]), { offsetMs: 0, rttMs: 0 });
});

test('estimateOffset prefers low-RTT samples', () => {
  const good = { t0: 0, t1: 510, t2: 515, t3: 30 };   // offset 500, rtt 25
  const bad = { t0: 0, t1: 900, t2: 905, t3: 800 };   // offset 500 but rtt 795
  const skewed = { t0: 0, t1: 2000, t2: 2005, t3: 3000 }; // offset ~502.5, rtt 2995
  const { offsetMs } = Sync.estimateOffset([bad, skewed, good, good, good]);
  assert.ok(Math.abs(offsetMs - 500) <= 5);
});

test('classifyDrift picks none / nudge / seek by magnitude', () => {
  const tol = Sync.DEFAULT_TOLERANCE;
  assert.equal(Sync.classifyDrift(0.01, tol).mode, 'none');
  const nudge = Sync.classifyDrift(0.2, tol);
  assert.equal(nudge.mode, 'nudge');
  assert.ok(nudge.rateFactor > 1 && nudge.rateFactor <= 1 + tol.maxNudge);
  const behind = Sync.classifyDrift(-0.2, tol);
  assert.ok(behind.rateFactor < 1 && behind.rateFactor >= 1 - tol.maxNudge);
  const soft = Sync.classifyDrift(0.8, tol);
  assert.equal(soft.mode, 'seek');
  assert.equal(soft.hard, false);
  const hard = Sync.classifyDrift(3, tol);
  assert.equal(hard.mode, 'seek');
  assert.equal(hard.hard, true);
});

test('isNewerState enforces strictly increasing seq', () => {
  assert.equal(Sync.isNewerState({ seq: 1 }, 0), true);
  assert.equal(Sync.isNewerState({ seq: 1 }, 1), false);
  assert.equal(Sync.isNewerState({ seq: 0 }, -1), true);
  assert.equal(Sync.isNewerState({ seq: 'x' }, 0), false);
  assert.equal(Sync.isNewerState(null, 0), false);
});

test('normalizeMediaUrl strips tracking params and fragments', () => {
  const url = 'https://www.bilibili.com/video/BV1xx?spm_id_from=333.788&vd_source=abc&p=2#reply';
  assert.equal(Sync.normalizeMediaUrl(url), 'https://www.bilibili.com/video/BV1xx?p=2');
  const yt = 'https://www.youtube.com/watch?v=abc&t=120s&pp=ygUI&si=xyz';
  assert.equal(Sync.normalizeMediaUrl(yt, ['pp', 'si']), 'https://www.youtube.com/watch?v=abc');
  assert.equal(Sync.normalizeMediaUrl('not a url'), 'not a url');
  assert.equal(Sync.normalizeMediaUrl(''), '');
});

test('clampRate and isValidVideoTime guard protocol ranges', () => {
  assert.equal(Sync.clampRate(0.01), 0.25);
  assert.equal(Sync.clampRate(99), 4);
  assert.equal(Sync.clampRate('x'), 1);
  assert.equal(Sync.isValidVideoTime(0), true);
  assert.equal(Sync.isValidVideoTime(604800), true);
  assert.equal(Sync.isValidVideoTime(-1), false);
  assert.equal(Sync.isValidVideoTime(604801), false);
  assert.equal(Sync.isValidVideoTime(NaN), false);
});
