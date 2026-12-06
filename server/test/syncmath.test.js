'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const syncmath = require('../../extension/lib/syncmath.js');
const protocol = require('../src/protocol.js');
const { createRoomManager } = require('../src/roomManager.js');
const { createMemoryStorage } = require('../src/storage/memory.js');
const { createNullLogger } = require('../src/logger.js');
const { createMetrics } = require('../src/metrics.js');
const { testConfig, createClock } = require('./helpers.js');

const SRC_DIR = path.resolve(__dirname, '../src');
const EXTENSION_MODULE = path.resolve(__dirname, '../../extension/lib/syncmath.js');

function sourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

test('the shared math module is the one the extension ships', () => {
  assert.equal(require.resolve('../../extension/lib/syncmath.js'), EXTENSION_MODULE);
  assert.equal(typeof syncmath.projectTime, 'function');
  assert.equal(typeof syncmath.normalizeMediaUrl, 'function');
  assert.equal(typeof syncmath.isValidVideoTime, 'function');
  assert.equal(typeof syncmath.clampRate, 'function');
  assert.equal(typeof syncmath.isNewerState, 'function');
  assert.deepEqual(
    require.cache[require.resolve('../../extension/lib/syncmath.js')].exports,
    syncmath,
    'the server and the tests share one module instance'
  );
});

test('server sources require the extension module instead of reimplementing it', () => {
  const files = sourceFiles(SRC_DIR);
  assert.ok(files.length >= 12, `expected the full source tree, found ${files.length}`);

  const requiring = files.filter((file) => fs.readFileSync(file, 'utf8').includes('extension/lib/syncmath.js'));
  assert.deepEqual(
    requiring.map((file) => path.relative(SRC_DIR, file).replace(/\\/g, '/')).sort(),
    ['protocol.js', 'roomManager.js']
  );

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const forbidden of ['function projectTime', 'function normalizeMediaUrl', 'function clampRate', 'function isValidVideoTime', 'function isNewerState']) {
      assert.equal(text.includes(forbidden), false, `${path.basename(file)} must not define ${forbidden}`);
    }
  }
});

test('protocol ranges come straight from the shared module', () => {
  assert.equal(protocol.MIN_RATE, syncmath.MIN_RATE);
  assert.equal(protocol.MAX_RATE, syncmath.MAX_RATE);
  assert.equal(protocol.MAX_VIDEO_TIME, syncmath.MAX_VIDEO_TIME);

  for (const value of [0, 0.001, 1, 604800, 604800.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined]) {
    assert.equal(protocol.validateAction({ op: 'seek', videoTime: value }).ok, syncmath.isValidVideoTime(value), String(value));
  }
});

test('protocol url normalisation is the shared normalizeMediaUrl', () => {
  const raw = 'https://www.bilibili.com/video/BV1xx?spm_id_from=333&from=search&vd_source=abc&p=2';
  const result = protocol.validateAction({ op: 'play', videoTime: 0, url: raw });
  assert.equal(result.ok, true);
  assert.equal(result.value.url, syncmath.normalizeMediaUrl(raw));
  assert.equal(result.value.url.includes('spm_id_from'), false);
  assert.equal(result.value.url.includes('p=2'), true);

  const withExtra = protocol.validateAction({ op: 'play', videoTime: 0, url: raw });
  assert.equal(withExtra.value.url, syncmath.normalizeMediaUrl(raw, []));
});

test('roomManager projects anchors with the shared projectTime', async () => {
  const clock = createClock();
  const config = testConfig();
  const rooms = createRoomManager({
    config,
    logger: createNullLogger(),
    metrics: createMetrics(),
    storage: createMemoryStorage(),
    now: clock.now
  });
  await rooms.createRoom('room-01', { type: 'v3', value: Buffer.alloc(32, 1).toString('base64url') }, {
    salt: Buffer.alloc(16, 1).toString('base64url'),
    iterations: 100000
  });
  rooms.join('room-01', 'p1', '小明', null);

  for (const [op, videoTime, rate] of [
    ['play', 0, undefined],
    ['play', 123.456, 1.5],
    ['rate', 42, 0.5],
    ['seek', 604800, 2],
    ['pause', 7.7, 4]
  ]) {
    rooms.applyAction('room-01', 'p1', { op, videoTime, rate });
    const state = rooms.snapshotState(rooms.getRoom('room-01'));
    for (const offset of [0, 1, 250, 1000, 60000]) {
      const at = clock.now() + offset;
      assert.equal(rooms.projectRoomTime('room-01', at), syncmath.projectTime(state, at));
    }
  }
  rooms.close();
});

test('projectTime semantics match the documented anchor model', () => {
  const base = { anchorVideoTime: 100, anchorServerTime: 1000, rate: 2 };
  assert.equal(syncmath.projectTime(Object.assign({ playing: true }, base), 1000), 100);
  assert.equal(syncmath.projectTime(Object.assign({ playing: true }, base), 1500), 101);
  assert.equal(syncmath.projectTime(Object.assign({ playing: false }, base), 1500), 100);
  assert.equal(syncmath.projectTime(Object.assign({ playing: true }, base), 0), 100, 'a clock behind the anchor clamps to the anchor');
});

test('clampRate bounds the accepted rate range', () => {
  assert.equal(syncmath.clampRate(0.1), syncmath.MIN_RATE);
  assert.equal(syncmath.clampRate(99), syncmath.MAX_RATE);
  assert.equal(syncmath.clampRate(1.25), 1.25);
});

test('isNewerState guards the monotonic seq contract', () => {
  assert.equal(syncmath.isNewerState({ seq: 5 }, 4), true);
  assert.equal(syncmath.isNewerState({ seq: 4 }, 4), false);
  assert.equal(syncmath.isNewerState({ seq: 3 }, 4), false);
});
