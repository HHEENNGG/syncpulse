'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRoomManager, RESUME_ACTOR, DEFAULT_NAME, MAX_NAME } = require('../src/roomManager.js');
const { createMemoryStorage } = require('../src/storage/memory.js');
const { createNullLogger } = require('../src/logger.js');
const { createMetrics } = require('../src/metrics.js');
const syncmath = require('../../extension/lib/syncmath.js');
const { testConfig, createClock } = require('./helpers.js');

const ROOM = 'room-01';
const VERIFIER = { type: 'v3', value: Buffer.alloc(32, 9).toString('base64url') };
const SALT = Buffer.alloc(16, 4).toString('base64url');

function makeManager(overrides = {}, options = {}) {
  const clock = options.clock || createClock();
  const storage = options.storage || createMemoryStorage();
  const metrics = options.metrics || createMetrics();
  const config = testConfig(overrides);
  const rooms = createRoomManager({
    config,
    logger: createNullLogger(),
    metrics,
    storage,
    now: clock.now,
    instanceId: options.instanceId
  });
  return { clock, config, storage, metrics, rooms };
}

async function makeRoom(rooms, roomId = ROOM, verifier = VERIFIER) {
  const created = await rooms.createRoom(roomId, verifier, { salt: SALT, iterations: 100000 });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.room;
}

function collector() {
  const packets = [];
  const send = (packet) => packets.push(packet);
  send.packets = packets;
  return send;
}

function joinPeer(rooms, roomId, peerId, name) {
  const send = collector();
  const result = rooms.join(roomId, peerId, name, send);
  assert.equal(result.ok, true, JSON.stringify(result));
  return { peer: result.peer, send };
}

// -------------------------------------------------------------- room lifecycle

test('createRoom persists the verifier and exposes it through getRoomMeta', async () => {
  const { rooms, storage } = makeManager();
  const room = await makeRoom(rooms);

  assert.equal(rooms.roomCount(), 1);
  assert.equal(rooms.getRoom(ROOM), room);
  assert.equal(room.playing, false);
  assert.equal(room.rate, 1);
  assert.equal(room.seq, 0);
  assert.equal(room.url, '');
  assert.equal(room.resumeAt, 0);

  const meta = await rooms.getRoomMeta(ROOM);
  assert.equal(meta.hydrated, true);
  assert.deepEqual(meta.verifier, VERIFIER);
  assert.equal(meta.salt, SALT);
  assert.equal(meta.iterations, 100000);

  const persisted = await storage.getRoom(ROOM);
  assert.deepEqual(persisted.verifier, VERIFIER);
  assert.equal(await rooms.hasRoom(ROOM), true);
  assert.equal(await rooms.hasRoom('room-02'), false);
  assert.equal(await rooms.getRoomMeta('room-02'), null);
});

test('createRoom refuses a duplicate room and enforces MAX_ROOMS', async () => {
  const { rooms } = makeManager({ MAX_ROOMS: '2' });
  await makeRoom(rooms, ROOM);
  const duplicate = await rooms.createRoom(ROOM, VERIFIER, { salt: SALT, iterations: 100000 });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'ROOM_EXISTS');

  await makeRoom(rooms, 'room-b');
  const overflow = await rooms.createRoom('room-c', VERIFIER, { salt: SALT, iterations: 100000 });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'ROOM_CAPACITY');
  assert.equal(rooms.roomCount(), 2);
});

test('createRoom rolls back when storage rejects the write', async () => {
  const failing = {
    kind: 'broken',
    async init() {},
    async getRoom() {
      return null;
    },
    async putRoom() {
      throw new Error('disk on fire');
    },
    async deleteRoom() {},
    async listRooms() {
      return [];
    },
    async publish() {
      return 0;
    },
    onEvent() {
      return () => {};
    },
    async close() {}
  };
  const { rooms } = makeManager({}, { storage: failing });
  const result = await rooms.createRoom(ROOM, VERIFIER, { salt: SALT, iterations: 100000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INTERNAL');
  assert.equal(rooms.roomCount(), 0);
});

test('a room persisted in storage is discovered and hydrated', async () => {
  const storage = createMemoryStorage();
  await storage.putRoom(ROOM, { verifier: VERIFIER, salt: SALT, iterations: 100000, createdAt: 42 });
  const { rooms } = makeManager({}, { storage });

  assert.equal(rooms.getRoom(ROOM), null);
  assert.equal(await rooms.hasRoom(ROOM), true);
  const meta = await rooms.getRoomMeta(ROOM);
  assert.equal(meta.hydrated, false);
  assert.equal(meta.createdAt, 42);

  const hydrated = await rooms.hydrate(ROOM);
  assert.equal(hydrated.id, ROOM);
  assert.equal(hydrated.peers.size, 0);
  assert.equal(rooms.getRoom(ROOM), hydrated);
  assert.equal(await rooms.hydrate(ROOM), hydrated, 'hydrate is idempotent');
  assert.equal(await rooms.hydrate('room-02'), null);
});

// ------------------------------------------------------------------ membership

test('join adds members in join order and leaves rejects strangers', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  const a = joinPeer(rooms, ROOM, 'p1', '小明');
  const b = joinPeer(rooms, ROOM, 'p2', '小红');

  assert.equal(rooms.peerCount(), 2);
  const state = rooms.snapshotState(rooms.getRoom(ROOM));
  assert.deepEqual(state.peers, [
    { id: 'p1', name: '小明', buffering: false, stalled: false },
    { id: 'p2', name: '小红', buffering: false, stalled: false }
  ]);

  assert.equal(a.peer.name, '小明');
  assert.equal(b.peer.name, '小红');

  const unknown = rooms.leave(ROOM, 'p9');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'NOT_JOINED');
  assert.equal(rooms.leave('room-02', 'p1').code, 'ROOM_NOT_FOUND');
  assert.equal(rooms.join('room-02', 'p1', 'x', null).code, 'ROOM_NOT_FOUND');
});

test('duplicate nicknames are suffixed with #2 and #3', async () => {
  const { rooms } = makeManager({ MAX_PEERS: '10' });
  await makeRoom(rooms);
  assert.equal(joinPeer(rooms, ROOM, 'p1', '小明').peer.name, '小明');
  assert.equal(joinPeer(rooms, ROOM, 'p2', '小明').peer.name, '小明#2');
  assert.equal(joinPeer(rooms, ROOM, 'p3', '小明').peer.name, '小明#3');
  assert.equal(joinPeer(rooms, ROOM, 'p4', '小红').peer.name, '小红');
  assert.equal(joinPeer(rooms, ROOM, 'p5', '小明#2').peer.name, '小明#2#2');
});

test('missing names fall back to the default and long names are truncated', async () => {
  const { rooms } = makeManager({ MAX_PEERS: '10' });
  await makeRoom(rooms);
  assert.equal(joinPeer(rooms, ROOM, 'p1', undefined).peer.name, DEFAULT_NAME);
  assert.equal(joinPeer(rooms, ROOM, 'p2', '   ').peer.name, `${DEFAULT_NAME}#2`);
  const long = joinPeer(rooms, ROOM, 'p3', 'n'.repeat(60)).peer.name;
  assert.equal(long.length, MAX_NAME);
  const second = joinPeer(rooms, ROOM, 'p4', 'n'.repeat(60)).peer.name;
  assert.equal(second.length, MAX_NAME);
  assert.notEqual(second, long);
  assert.ok(second.endsWith('#2'));
});

test('MAX_PEERS is enforced but a reconnecting member may replace itself', async () => {
  const { rooms } = makeManager({ MAX_PEERS: '2' });
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', 'a');
  joinPeer(rooms, ROOM, 'p2', 'b');

  const full = rooms.join(ROOM, 'p3', 'c', null);
  assert.equal(full.ok, false);
  assert.equal(full.code, 'ROOM_FULL');
  assert.equal(rooms.peerCount(), 2);

  const again = joinPeer(rooms, ROOM, 'p1', 'a');
  assert.equal(again.peer.name, 'a');
  assert.equal(rooms.peerCount(), 2, 'the stale member was replaced, not added');
});

// ---------------------------------------------------------------- anchor + ops

test('ACTION anchors the room and projects through the shared math', async () => {
  const { rooms, clock } = makeManager();
  await makeRoom(rooms);
  const { peer } = joinPeer(rooms, ROOM, 'p1', '小明');

  const played = rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 100 });
  assert.equal(played.ok, true);
  assert.equal(played.state.playing, true);
  assert.equal(played.state.anchorVideoTime, 100);
  assert.equal(played.state.anchorServerTime, clock.now());
  assert.equal(played.state.lastActor, `${peer.name} 播放`);

  clock.advance(2000);
  const projected = rooms.projectRoomTime(ROOM, clock.now());
  assert.equal(projected, syncmath.projectTime(rooms.snapshotState(rooms.getRoom(ROOM)), clock.now()));
  assert.ok(Math.abs(projected - 102) < 1e-9, `expected ~102, got ${projected}`);

  rooms.applyAction(ROOM, 'p1', { op: 'pause', videoTime: 102 });
  clock.advance(5000);
  assert.equal(rooms.projectRoomTime(ROOM, clock.now()), 102, 'a paused room does not advance');
  assert.equal(rooms.snapshotState(rooms.getRoom(ROOM)).playing, false);
});

test('ACTION rate is clamped by the shared math and echoed in lastActor', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');

  const result = rooms.applyAction(ROOM, 'p1', { op: 'rate', videoTime: 10, rate: 1.25 });
  assert.equal(result.state.rate, 1.25);
  assert.equal(result.state.lastActor, '小明 1.25x');

  const clamped = rooms.applyAction(ROOM, 'p1', { op: 'rate', videoTime: 10, rate: 99 });
  assert.equal(clamped.state.rate, syncmath.clampRate(99));
  assert.equal(clamped.state.rate, syncmath.MAX_RATE);
  assert.equal(clamped.state.playing, false, 'rate keeps the playing flag');
});

test('ACTION seek keeps the playing flag and updates the anchor', async () => {
  const { rooms, clock } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 10 });
  clock.advance(1000);
  const seek = rooms.applyAction(ROOM, 'p1', { op: 'seek', videoTime: 300 });
  assert.equal(seek.state.playing, true);
  assert.equal(seek.state.anchorVideoTime, 300);
  assert.equal(seek.state.lastActor, '小明 跳转');
});

test('ACTION url and title are normalised and only applied when non-empty', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');

  const withUrl = rooms.applyAction(ROOM, 'p1', {
    op: 'play',
    videoTime: 1,
    url: 'https://www.bilibili.com/video/BV1?spm_id_from=1&keep=2',
    title: '第一集'
  });
  assert.equal(withUrl.state.url, syncmath.normalizeMediaUrl('https://www.bilibili.com/video/BV1?spm_id_from=1&keep=2'));
  assert.equal(withUrl.state.title, '第一集');

  const blank = rooms.applyAction(ROOM, 'p1', { op: 'pause', videoTime: 1, url: '', title: '' });
  assert.equal(blank.state.url, withUrl.state.url, 'an empty url does not wipe the room url');
  assert.equal(blank.state.title, '第一集');
});

test('ACTION echoes clientSeq and clears a pending resumeAt', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');

  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 10 });
  rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 10, reason: 'buffer' });
  rooms.applyBufferState(ROOM, 'p1', { isBuffering: false, currentTime: 10, reason: 'buffer' });
  assert.equal(rooms.snapshotState(rooms.getRoom(ROOM)).resumeAt, clock.now() + config.resumeDelayMs);

  const result = rooms.applyAction(ROOM, 'p1', { op: 'pause', videoTime: 11, clientSeq: 77 });
  assert.equal(result.state.lastClientSeq, 77);
  assert.equal(result.state.resumeAt, 0);
});

test('ACTION from a non-member or an unknown room is rejected', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');

  assert.deepEqual(rooms.applyAction(ROOM, 'p9', { op: 'play', videoTime: 1 }), {
    ok: false,
    code: 'NOT_JOINED',
    message: 'peer is not a member of the room'
  });
  assert.equal(rooms.applyAction('room-02', 'p1', { op: 'play', videoTime: 1 }).code, 'NOT_JOINED');
  assert.equal(rooms.applyAction(ROOM, 'p1', { op: 'stop', videoTime: 1 }).code, 'BAD_ACTION');
});

// ---------------------------------------------------------- buffer coordination

test('a buffering member pauses the room and resuming sets resumeAt', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  joinPeer(rooms, ROOM, 'p2', '小红');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 50 });
  clock.advance(1000);

  const started = rooms.applyBufferState(ROOM, 'p2', { isBuffering: true, currentTime: 51, reason: 'buffer' });
  assert.equal(started.changed, true);
  assert.equal(started.state.playing, false);
  assert.equal(started.state.anchorVideoTime, 51);
  assert.equal(started.state.anchorServerTime, clock.now());
  assert.equal(started.state.lastActor, '小红 缓冲中');
  assert.deepEqual(started.state.peers[1], { id: 'p2', name: '小红', buffering: true, stalled: false });
  assert.equal(rooms.getRoom(ROOM).wasPlayingBeforeBuffer, true);

  const duplicate = rooms.applyBufferState(ROOM, 'p2', { isBuffering: true, currentTime: 51, reason: 'ad' });
  assert.equal(duplicate.changed, false, 'a repeated report is not a state change');
  assert.equal(duplicate.state.seq, started.state.seq);

  clock.advance(500);
  const ended = rooms.applyBufferState(ROOM, 'p2', { isBuffering: false, currentTime: 51, reason: 'buffer' });
  assert.equal(ended.changed, true);
  assert.equal(ended.state.playing, true);
  assert.equal(ended.state.anchorServerTime, clock.now());
  assert.equal(ended.state.resumeAt, clock.now() + config.resumeDelayMs);
  assert.equal(ended.state.lastActor, RESUME_ACTOR);
  assert.equal(ended.state.peers[1].buffering, false);
  assert.equal(rooms.getRoom(ROOM).wasPlayingBeforeBuffer, false);
});

test('play while someone is buffering keeps the room paused and remembers to resume', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  joinPeer(rooms, ROOM, 'p2', '小红');

  rooms.applyBufferState(ROOM, 'p2', { isBuffering: true, currentTime: 5, reason: 'buffer' });
  const played = rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 5 });
  assert.equal(played.state.playing, false);
  assert.equal(rooms.getRoom(ROOM).wasPlayingBeforeBuffer, true);

  const ended = rooms.applyBufferState(ROOM, 'p2', { isBuffering: false, currentTime: 5, reason: 'buffer' });
  assert.equal(ended.state.playing, true);
  assert.equal(ended.state.lastActor, RESUME_ACTOR);
});

test('pause clears the pending resume flag', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 5 });
  rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 5, reason: 'buffer' });
  rooms.applyAction(ROOM, 'p1', { op: 'pause', videoTime: 5 });
  assert.equal(rooms.getRoom(ROOM).wasPlayingBeforeBuffer, false);

  const ended = rooms.applyBufferState(ROOM, 'p1', { isBuffering: false, currentTime: 5, reason: 'buffer' });
  assert.equal(ended.state.playing, false, 'the room must not resume after an explicit pause');
  assert.equal(ended.state.resumeAt, 0);
});

test('a buffering member in a paused room is still tracked', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  const result = rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 5, reason: 'ad' });
  assert.equal(result.state.playing, false);
  assert.equal(result.state.peers[0].buffering, true);
  assert.equal(rooms.getRoom(ROOM).wasPlayingBeforeBuffer, false);

  const ended = rooms.applyBufferState(ROOM, 'p1', { isBuffering: false, currentTime: 5, reason: 'ad' });
  assert.equal(ended.state.playing, false);
  assert.equal(ended.state.resumeAt, 0);
});

test('BUFFER_STATE from a non-member is rejected', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  assert.equal(rooms.applyBufferState(ROOM, 'p9', { isBuffering: true, currentTime: 1, reason: 'buffer' }).code, 'NOT_JOINED');
  assert.equal(rooms.applyBufferState('room-02', 'p1', { isBuffering: true, currentTime: 1, reason: 'buffer' }).code, 'NOT_JOINED');
});

// -------------------------------------------------------------------- stalled

test('a member buffering past BUFFER_MAX_HOLD_MS is stalled and the room resumes', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  joinPeer(rooms, ROOM, 'p2', '小红');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 20 });
  rooms.applyBufferState(ROOM, 'p2', { isBuffering: true, currentTime: 20, reason: 'buffer' });

  clock.advance(config.bufferMaxHoldMs - 1);
  assert.equal(rooms.checkStalled(), 0, 'not yet stalled');
  assert.equal(rooms.getRoom(ROOM).playing, false);

  clock.advance(1);
  assert.equal(rooms.checkStalled(), 1);
  const state = rooms.snapshotState(rooms.getRoom(ROOM));
  assert.equal(state.playing, true);
  assert.equal(state.resumeAt, clock.now() + config.resumeDelayMs);
  assert.equal(state.lastActor, RESUME_ACTOR);
  assert.deepEqual(state.peers[1], { id: 'p2', name: '小红', buffering: true, stalled: true });
  assert.equal(rooms.getRoom(ROOM).buffering.size, 0, 'the stalled member left the wait set');

  assert.equal(rooms.checkStalled(), 0, 'stalled members are not re-processed');
});

test('a stalled member clears its flag on the next isBuffering=false', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 20 });
  rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 20, reason: 'buffer' });
  clock.advance(config.bufferMaxHoldMs);
  rooms.checkStalled();
  const before = rooms.snapshotState(rooms.getRoom(ROOM));

  const result = rooms.applyBufferState(ROOM, 'p1', { isBuffering: false, currentTime: 20, reason: 'buffer' });
  assert.equal(result.changed, true);
  assert.equal(result.state.peers[0].stalled, false);
  assert.equal(result.state.peers[0].buffering, false);
  assert.equal(result.state.seq, before.seq + 1);
  assert.equal(result.state.playing, true, 'the room stays resumed');
});

test('a stalled member that starts buffering again rejoins the wait set', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 20 });
  rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 20, reason: 'buffer' });
  clock.advance(config.bufferMaxHoldMs);
  rooms.checkStalled();

  clock.advance(100);
  const again = rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 21, reason: 'buffer' });
  assert.equal(again.state.peers[0].stalled, false);
  assert.equal(again.state.playing, false, 'the room waits again');
  assert.equal(rooms.getRoom(ROOM).buffering.size, 1);
});

test('leaving while buffering resumes the room', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  joinPeer(rooms, ROOM, 'p2', '小红');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 20 });
  rooms.applyBufferState(ROOM, 'p2', { isBuffering: true, currentTime: 20, reason: 'buffer' });

  const left = rooms.leave(ROOM, 'p2');
  assert.equal(left.ok, true);
  const state = rooms.snapshotState(left.room);
  assert.equal(state.playing, true);
  assert.equal(state.resumeAt, clock.now() + config.resumeDelayMs);
  assert.equal(state.peers.length, 1);
});

// ------------------------------------------------------------------------ seq

test('seq increases by exactly one for every state change', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  const a = joinPeer(rooms, ROOM, 'p1', '小明');
  const b = joinPeer(rooms, ROOM, 'p2', '小红');

  let expected = rooms.snapshotState(rooms.getRoom(ROOM)).seq;
  assert.equal(expected, 2, 'two joins bumped seq twice');

  const steps = [
    () => rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 1 }),
    () => rooms.applyBufferState(ROOM, 'p2', { isBuffering: true, currentTime: 1, reason: 'buffer' }),
    () => rooms.applyBufferState(ROOM, 'p2', { isBuffering: false, currentTime: 1, reason: 'buffer' }),
    () => rooms.applyAction(ROOM, 'p1', { op: 'seek', videoTime: 9 }),
    () => rooms.applyAction(ROOM, 'p1', { op: 'rate', videoTime: 9, rate: 2 }),
    () => rooms.applyAction(ROOM, 'p1', { op: 'pause', videoTime: 9 })
  ];
  for (const step of steps) {
    const result = step();
    assert.equal(result.ok, true);
    expected += 1;
    assert.equal(result.state.seq, expected);
    assert.equal(result.state.updatedAt, rooms.snapshotState(rooms.getRoom(ROOM)).updatedAt);
  }

  assert.equal(rooms.leave(ROOM, 'p2').room.seq, expected + 1);
  assert.ok(a.send.packets.length > 0);
  assert.ok(b.send.packets.length > 0);
  assert.equal(syncmath.isNewerState({ seq: expected + 1 }, expected), true);
  assert.equal(syncmath.isNewerState({ seq: expected }, expected), false);
});

test('a no-op BUFFER_STATE neither bumps seq nor broadcasts', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  const { send } = joinPeer(rooms, ROOM, 'p1', '小明');
  const before = rooms.snapshotState(rooms.getRoom(ROOM));
  send.packets.length = 0;

  const result = rooms.applyBufferState(ROOM, 'p1', { isBuffering: false, currentTime: 0, reason: 'buffer' });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(result.state.seq, before.seq);
  assert.equal(send.packets.length, 0);
});

// ------------------------------------------------------------------ broadcast

test('broadcast delivers a full ROOM_STATE envelope and honours excludePeerId', async () => {
  const { rooms, clock } = makeManager();
  await makeRoom(rooms);
  const a = joinPeer(rooms, ROOM, 'p1', '小明');
  const b = joinPeer(rooms, ROOM, 'p2', '小红');

  const sent = rooms.broadcast(ROOM, { excludePeerId: 'p2' });
  assert.equal(sent, 1);
  assert.equal(a.send.packets.length, 1);
  assert.equal(b.send.packets.length, 0);

  const packet = a.send.packets[0];
  assert.equal(packet.type, 'ROOM_STATE');
  assert.equal(packet.serverTime, clock.now());
  assert.deepEqual(Object.keys(packet.state).sort(), [
    'anchorServerTime',
    'anchorVideoTime',
    'lastActor',
    'lastActorId',
    'lastClientSeq',
    'peers',
    'playing',
    'rate',
    'resumeAt',
    'roomId',
    'seq',
    'title',
    'updatedAt',
    'url'
  ]);
  assert.equal(rooms.broadcast('room-02'), 0);
});

test('a failing member send does not break the broadcast', async () => {
  const { rooms } = makeManager();
  await makeRoom(rooms);
  const good = joinPeer(rooms, ROOM, 'p1', '小明');
  const bad = rooms.join(ROOM, 'p2', '小红', () => {
    throw new Error('socket gone');
  });
  assert.equal(bad.ok, true);

  const sent = rooms.broadcast(ROOM);
  assert.equal(sent, 1);
  assert.equal(good.send.packets.length, 1);
});

test('remote room_state events are relayed to local members only once', async () => {
  const { rooms, storage } = makeManager();
  await rooms.init();
  await makeRoom(rooms);
  const a = joinPeer(rooms, ROOM, 'p1', '小明');

  await storage.publish({
    type: 'room_state',
    roomId: ROOM,
    origin: 'another-instance',
    packet: { type: 'ROOM_STATE', serverTime: 1, state: { roomId: ROOM, seq: 99 } }
  });
  assert.equal(a.send.packets.length, 1);
  assert.equal(a.send.packets[0].state.seq, 99);

  await storage.publish({
    type: 'room_state',
    roomId: ROOM,
    origin: rooms.instanceId,
    packet: { type: 'ROOM_STATE', serverTime: 2, state: { roomId: ROOM, seq: 100 } }
  });
  assert.equal(a.send.packets.length, 1, 'own events are ignored');

  await storage.publish({ type: 'room_destroyed', roomId: ROOM, origin: 'another-instance' });
  assert.equal(a.send.packets.length, 1);
});

// ----------------------------------------------------------------------- GC

test('sweep destroys rooms that stayed empty for ROOM_TTL_MS', async () => {
  const { rooms, clock, config, storage } = makeManager();
  await makeRoom(rooms, 'room-a');
  await makeRoom(rooms, 'room-b');
  joinPeer(rooms, 'room-b', 'p1', '小明');
  rooms.leave('room-b', 'p1');
  assert.equal(rooms.roomCount(), 2);

  clock.advance(config.roomTtlMs - 1);
  assert.equal(await rooms.sweep(), 0);
  assert.equal(rooms.roomCount(), 2);

  clock.advance(1);
  assert.equal(await rooms.sweep(), 2);
  assert.equal(rooms.roomCount(), 0);
  assert.equal(await storage.getRoom('room-a'), null);
  assert.equal(await storage.getRoom('room-b'), null);
  assert.equal(rooms.getRoom('room-a'), null);
});

test('sweep keeps rooms that still have members', async () => {
  const { rooms, clock, config } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  clock.advance(config.roomTtlMs * 10);
  assert.equal(await rooms.sweep(), 0);
  assert.equal(rooms.roomCount(), 1);
  assert.equal(rooms.getRoom(ROOM).emptySince, null);
});

test('close clears rooms, members and timers', async () => {
  const { rooms, metrics } = makeManager();
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  rooms.startWatchdog();
  rooms.close();
  assert.equal(rooms.roomCount(), 0);
  assert.equal(rooms.peerCount(), 0);
  assert.equal(rooms.stats().closed, true);
  assert.equal(metrics.get('rooms_active'), 0);
  assert.equal(metrics.get('peers_active'), 0);
  rooms.startWatchdog();
  assert.equal(rooms.stats().closed, true);
});

test('the watchdog drives stalled detection and room GC on a timer', async () => {
  const { rooms, config } = makeManager(
    { BUFFER_MAX_HOLD_MS: '60', ROOM_TTL_MS: '60' },
    { clock: { now: () => Date.now() } }
  );
  await makeRoom(rooms);
  joinPeer(rooms, ROOM, 'p1', '小明');
  rooms.applyAction(ROOM, 'p1', { op: 'play', videoTime: 1 });
  rooms.applyBufferState(ROOM, 'p1', { isBuffering: true, currentTime: 1, reason: 'buffer' });
  rooms.startWatchdog();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !rooms.snapshotState(rooms.getRoom(ROOM)).peers[0].stalled) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(rooms.snapshotState(rooms.getRoom(ROOM)).peers[0].stalled, true);

  rooms.leave(ROOM, 'p1');
  const gcDeadline = Date.now() + 3000;
  while (Date.now() < gcDeadline && rooms.roomCount() > 0) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  rooms.stopWatchdog();
  assert.equal(rooms.roomCount(), 0, 'the empty room was collected');
  assert.equal(config.roomTtlMs, 60);
});
