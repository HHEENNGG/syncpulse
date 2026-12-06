'use strict';

/* Integration tests: a real `ws` client against a real server on an ephemeral
 * port. Everything is offline (127.0.0.1) and every server/socket is closed by
 * the end of its test.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');

const syncmath = require('../../extension/lib/syncmath.js');
const { startServer, deriveKey, proofFor, verifierFor, sha256Hex, httpGet, sleep } = require('./helpers.js');

const ROOM = 'room-01';
const PASSCODE = 'correct horse battery staple';

function stateOf(packet) {
  return packet.state;
}

function nextState(client, predicate, timeoutMs) {
  return client.next((message) => message.type === 'ROOM_STATE' && predicate(message.state), timeoutMs);
}

async function expectError(client, code, closeCode) {
  const error = await client.next('ERROR');
  assert.equal(error.type, 'ERROR');
  assert.equal(error.code, code, `expected ${code} but received ${JSON.stringify(error)}`);
  assert.equal(error.fatal, true);
  assert.ok(error.message.length <= 200);
  if (closeCode !== undefined) {
    const info = await client.waitClose();
    assert.equal(info.code, closeCode, `expected close ${closeCode} but got ${JSON.stringify(info)}`);
  }
  return error;
}

async function expectNonFatalError(client, code) {
  const error = await client.next('ERROR');
  assert.equal(error.code, code, `expected ${code} but received ${JSON.stringify(error)}`);
  assert.equal(error.fatal, false);
  assert.equal(client.ws.readyState, WebSocket.OPEN, 'a non-fatal error must not close the connection');
  return error;
}

/** Manual AUTH_REQUEST -> AUTH exchange so the challenge itself can be asserted. */
async function manualJoin(client, roomId, passcode, name) {
  const challenge = await client.authRequest(roomId);
  assert.equal(challenge.type, 'CHALLENGE');
  const key = deriveKey(passcode, challenge.salt, challenge.iterations);
  const packet = {
    type: 'AUTH',
    roomId,
    name,
    nonce: challenge.nonce,
    proof: proofFor(key, challenge.nonce, roomId)
  };
  if (challenge.mode === 'create') packet.verifier = verifierFor(key);
  client.send(packet);
  const joined = await client.nextTypeOrError('JOINED');
  return { challenge, joined, key };
}

// ------------------------------------------------------------- happy path

test('full join flow: HELLO -> AUTH_REQUEST -> CHALLENGE -> AUTH -> JOINED', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  const helloOk = await client.hello('小明');
  assert.equal(helloOk.type, 'HELLO_OK');
  assert.equal(helloOk.protocolVersion, 3);
  assert.equal(helloOk.maxPeers, 3);
  assert.equal(helloOk.maxMessageBytes, 16384);
  assert.equal(typeof helloOk.serverTime, 'number');

  const challenge = await client.authRequest(ROOM);
  assert.equal(challenge.type, 'CHALLENGE');
  assert.equal(challenge.roomId, ROOM);
  assert.equal(challenge.mode, 'create');
  assert.equal(challenge.kdf, 'pbkdf2-sha256');
  assert.equal(challenge.iterations, 100000);
  assert.equal(Buffer.from(challenge.nonce, 'base64url').length, 32);
  assert.equal(Buffer.from(challenge.salt, 'base64url').length, 16);
  assert.equal(await harness.storage.getRoom(ROOM), null, 'the create-mode salt must not be persisted');

  const key = deriveKey(PASSCODE, challenge.salt, challenge.iterations);
  client.send({
    type: 'AUTH',
    roomId: ROOM,
    name: '小明',
    nonce: challenge.nonce,
    proof: proofFor(key, challenge.nonce, ROOM),
    verifier: verifierFor(key)
  });
  const joined = await client.next('JOINED');
  assert.equal(joined.type, 'JOINED');
  assert.equal(typeof joined.peerId, 'string');
  assert.ok(joined.peerId.length >= 16);
  assert.equal(typeof joined.ticket, 'string');
  assert.ok(joined.ticket.includes('.'));
  assert.equal(typeof joined.serverTime, 'number');

  const state = joined.roomState;
  assert.equal(state.roomId, ROOM);
  assert.ok(Number.isInteger(state.seq) && state.seq >= 1);
  assert.equal(state.playing, false);
  assert.equal(state.rate, 1);
  assert.equal(state.anchorVideoTime, 0);
  assert.equal(state.resumeAt, 0);
  assert.equal(state.peers.length, 1);
  assert.deepEqual(state.peers[0], { id: joined.peerId, name: '小明', buffering: false, stalled: false });

  const stored = await harness.storage.getRoom(ROOM);
  assert.equal(stored.verifier.value, verifierFor(key), 'the verifier is persisted after a successful AUTH');
  assert.equal(stored.salt, challenge.salt);
});

test('a second member joins an existing room with the correct password', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const first = await harness.connect();
  await first.hello('小明');
  const created = await manualJoin(first, ROOM, PASSCODE, '小明');
  assert.equal(created.challenge.mode, 'create');
  assert.equal(created.joined.type, 'JOINED');

  const second = await harness.connect();
  await second.hello('小明');
  const challenge = await second.authRequest(ROOM);
  assert.equal(challenge.mode, 'join');
  assert.equal(challenge.salt, created.challenge.salt, 'the room salt is reused');
  assert.equal(challenge.iterations, created.challenge.iterations);

  const joined = await second.join(ROOM, PASSCODE, '小明');
  assert.equal(joined.type, 'JOINED');
  assert.equal(joined.roomState.peers.length, 2);
  assert.deepEqual(joined.roomState.peers.map((peer) => peer.name), ['小明', '小明#2'], 'nicknames are deduplicated');

  const broadcast = await first.next('ROOM_STATE');
  assert.equal(broadcast.type, 'ROOM_STATE');
  assert.equal(typeof broadcast.serverTime, 'number');
  assert.equal(broadcast.state.peers.length, 2);
  assert.equal(broadcast.state.seq, joined.roomState.seq);
});

test('wrong password is rejected with AUTH_FAILED and close 1008', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const owner = await harness.connect();
  await owner.hello('房主');
  await owner.join(ROOM, PASSCODE, '房主');

  const intruder = await harness.connect();
  await intruder.hello('闯入者');
  const message = await intruder.authenticate(ROOM, 'not-the-password', '闯入者');
  assert.equal(message.type, 'ERROR');
  assert.equal(message.code, 'AUTH_FAILED');
  assert.equal(message.fatal, true);
  const info = await intruder.waitClose();
  assert.equal(info.code, 1008);
  assert.equal(intruder.ws.readyState, WebSocket.CLOSED);
});

test('a full room is refused with ROOM_FULL', async (t) => {
  const harness = await startServer({ MAX_PEERS: '2' });
  t.after(() => harness.stop());

  const members = [];
  for (const name of ['甲', '乙']) {
    const client = await harness.connect();
    await client.hello(name);
    await client.join(ROOM, PASSCODE, name);
    members.push(client);
  }

  const late = await harness.connect();
  await late.hello('丙');
  const message = await late.authenticate(ROOM, PASSCODE, '丙');
  assert.equal(message.type, 'ERROR');
  assert.equal(message.code, 'ROOM_FULL');
  assert.equal(message.fatal, true);
  const info = await late.waitClose();
  assert.equal(info.code, 1008);
});

test('room creation is refused with ROOM_CAPACITY once MAX_ROOMS is reached', async (t) => {
  const harness = await startServer({ MAX_ROOMS: '1' });
  t.after(() => harness.stop());

  const first = await harness.connect();
  await first.hello('甲');
  await first.join('room-01', PASSCODE, '甲');

  const second = await harness.connect();
  await second.hello('乙');
  const message = await second.authenticate('room-02', PASSCODE, '乙');
  assert.equal(message.type, 'ERROR');
  assert.equal(message.code, 'ROOM_CAPACITY');
  assert.equal(message.fatal, true);
  await second.waitClose();
});

test('AUTH requires a verifier to create a room', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('甲');
  const message = await client.authenticate(ROOM, PASSCODE, '甲', { omitVerifier: true });
  assert.equal(message.type, 'ERROR');
  assert.equal(message.code, 'AUTH_FAILED');
  assert.equal(await harness.storage.getRoom(ROOM), null, 'nothing is created without a verifier');
});

test('a second AUTH on the same connection is ALREADY_JOINED', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('甲');
  await client.join(ROOM, PASSCODE, '甲');
  client.send({ type: 'AUTH', roomId: ROOM, name: '甲', ticket: 'not.a.ticket' });
  await expectError(client, 'ALREADY_JOINED', 1008);
});

// ------------------------------------------------------------- play state

test('play / pause / seek / rate are broadcast with the right anchor', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const actor = await harness.connect();
  await actor.hello('小明');
  await actor.join(ROOM, PASSCODE, '小明');
  const watcher = await harness.connect();
  await watcher.hello('小红');
  await watcher.join(ROOM, PASSCODE, '小红');
  await actor.next('ROOM_STATE');

  actor.send({ type: 'ACTION', op: 'play', videoTime: 100, clientSeq: 7 });
  const played = await nextState(watcher, (state) => state.playing === true);
  assert.equal(played.state.anchorVideoTime, 100);
  assert.equal(played.state.rate, 1);
  assert.equal(played.state.lastActor, '小明 播放');
  assert.equal(played.state.lastClientSeq, 7);
  const projected = syncmath.projectTime(played.state, played.serverTime);
  assert.ok(projected >= 100 && projected < 101, `projection ${projected} must advance from the anchor`);

  actor.send({ type: 'ACTION', op: 'pause', videoTime: 120 });
  const paused = await nextState(watcher, (state) => state.playing === false);
  assert.equal(paused.state.anchorVideoTime, 120);
  assert.equal(paused.state.lastActor, '小明 暂停');
  assert.equal(syncmath.projectTime(paused.state, paused.serverTime + 5000), 120, 'a paused room does not advance');

  actor.send({ type: 'ACTION', op: 'seek', videoTime: 250 });
  const sought = await nextState(watcher, (state) => state.anchorVideoTime === 250);
  assert.equal(sought.state.playing, false, 'seek keeps the playing flag');
  assert.equal(sought.state.lastActor, '小明 跳转');

  actor.send({ type: 'ACTION', op: 'rate', videoTime: 250, rate: 1.25 });
  const rated = await nextState(watcher, (state) => state.rate === 1.25);
  assert.equal(rated.state.playing, false);
  assert.equal(rated.state.lastActor, '小明 1.25x');

  const seqs = [played, paused, sought, rated].map((packet) => packet.state.seq);
  for (let i = 1; i < seqs.length; i += 1) {
    assert.ok(seqs[i] > seqs[i - 1], `seq must increase: ${seqs.join(',')}`);
    assert.equal(syncmath.isNewerState({ seq: seqs[i] }, seqs[i - 1]), true);
  }
  assert.equal(actor.messages.some((message) => message.type === 'ROOM_STATE'), true, 'the actor also receives the broadcast');
});

test('ACTION url and title are normalised and tracked', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  await client.join(ROOM, PASSCODE, '小明');

  client.send({
    type: 'ACTION',
    op: 'play',
    videoTime: 0,
    url: 'https://www.bilibili.com/video/BV1xx?spm_id_from=333&from=search&p=2',
    title: '  某视频  '
  });
  const state = await nextState(client, (packet) => packet.url !== '');
  assert.equal(state.state.url, syncmath.normalizeMediaUrl('https://www.bilibili.com/video/BV1xx?spm_id_from=333&from=search&p=2'));
  assert.equal(state.state.url.includes('spm_id_from'), false);
  assert.equal(state.state.title, '某视频');
});

test('BAD_ACTION and BAD_BUFFER_STATE are non-fatal and leave the state alone', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  const joined = await client.join(ROOM, PASSCODE, '小明');
  const seqBefore = joined.roomState.seq;

  client.send({ type: 'ACTION', op: 'fly', videoTime: 0 });
  await expectNonFatalError(client, 'BAD_ACTION');
  client.send({ type: 'ACTION', op: 'play', videoTime: -1 });
  await expectNonFatalError(client, 'BAD_ACTION');
  client.send({ type: 'ACTION', op: 'rate', videoTime: 0, rate: 9 });
  await expectNonFatalError(client, 'BAD_ACTION');
  client.send({ type: 'BUFFER_STATE', isBuffering: 'yes', currentTime: 0 });
  await expectNonFatalError(client, 'BAD_BUFFER_STATE');
  client.send({ type: 'BUFFER_STATE', isBuffering: true, currentTime: Number.NaN });
  await expectNonFatalError(client, 'BAD_BUFFER_STATE');

  client.send({ type: 'PING', t0: 1 });
  const pong = await client.next('PONG');
  assert.equal(pong.t0, 1);

  client.send({ type: 'ACTION', op: 'play', videoTime: 10 });
  const state = await nextState(client, (packet) => packet.playing === true);
  assert.equal(state.state.seq, seqBefore + 1, 'only the valid action changed the state');
});

// --------------------------------------------------------------- buffering

test('buffering pauses the room and the resume carries resumeAt', async (t) => {
  const harness = await startServer({ BUFFER_MAX_HOLD_MS: '5000' });
  t.after(() => harness.stop());

  const actor = await harness.connect();
  await actor.hello('小明');
  await actor.join(ROOM, PASSCODE, '小明');
  const bufferer = await harness.connect();
  await bufferer.hello('小红');
  await bufferer.join(ROOM, PASSCODE, '小红');
  await actor.next('ROOM_STATE');

  actor.send({ type: 'ACTION', op: 'play', videoTime: 100 });
  await nextState(actor, (state) => state.playing === true);

  bufferer.send({ type: 'BUFFER_STATE', isBuffering: true, currentTime: 120, reason: 'buffer' });
  const paused = await nextState(actor, (state) => state.peers.some((peer) => peer.buffering));
  assert.equal(paused.state.playing, false);
  assert.equal(paused.state.anchorVideoTime, 120);
  assert.equal(paused.state.lastActor, '小红 缓冲中');
  assert.equal(paused.state.resumeAt, 0);
  assert.deepEqual(
    paused.state.peers.map((peer) => [peer.name, peer.buffering, peer.stalled]),
    [['小明', false, false], ['小红', true, false]]
  );

  bufferer.send({ type: 'BUFFER_STATE', isBuffering: false, currentTime: 120 });
  const resumed = await nextState(actor, (state) => state.resumeAt > 0);
  assert.equal(resumed.state.playing, true);
  assert.equal(resumed.state.lastActor, '系统 恢复播放');
  assert.ok(resumed.state.resumeAt >= resumed.serverTime, 'resumeAt is in the server future');
  assert.ok(resumed.state.resumeAt - resumed.serverTime <= 200, 'resumeAt is RESUME_DELAY_MS ahead');
  assert.equal(resumed.state.peers.every((peer) => peer.buffering === false), true);
});

test('a member buffering longer than BUFFER_MAX_HOLD_MS is marked stalled and the room resumes', async (t) => {
  const harness = await startServer({ BUFFER_MAX_HOLD_MS: '250' });
  t.after(() => harness.stop());

  const actor = await harness.connect();
  await actor.hello('小明');
  await actor.join(ROOM, PASSCODE, '小明');
  const slow = await harness.connect();
  await slow.hello('小红');
  await slow.join(ROOM, PASSCODE, '小红');
  await actor.next('ROOM_STATE');

  actor.send({ type: 'ACTION', op: 'play', videoTime: 100 });
  await nextState(actor, (state) => state.playing === true);

  slow.send({ type: 'BUFFER_STATE', isBuffering: true, currentTime: 120 });
  await nextState(actor, (state) => state.peers.some((peer) => peer.buffering));

  const stalled = await nextState(actor, (state) => state.peers.some((peer) => peer.stalled), 5000);
  const member = stalled.state.peers.find((peer) => peer.name === '小红');
  assert.equal(member.stalled, true);
  assert.equal(member.buffering, true, 'the reported buffering flag stays true');
  assert.equal(stalled.state.playing, true, 'the room stopped waiting');
  assert.equal(stalled.state.lastActor, '系统 恢复播放');
  assert.ok(stalled.state.resumeAt > 0);

  slow.send({ type: 'BUFFER_STATE', isBuffering: false, currentTime: 120 });
  const cleared = await nextState(actor, (state) => state.peers.every((peer) => peer.stalled === false));
  assert.equal(cleared.state.peers.find((peer) => peer.name === '小红').stalled, false);
});

test('play while somebody is buffering keeps the room paused', async (t) => {
  const harness = await startServer({ BUFFER_MAX_HOLD_MS: '5000' });
  t.after(() => harness.stop());

  const actor = await harness.connect();
  await actor.hello('小明');
  await actor.join(ROOM, PASSCODE, '小明');
  const bufferer = await harness.connect();
  await bufferer.hello('小红');
  await bufferer.join(ROOM, PASSCODE, '小红');
  await actor.next('ROOM_STATE');

  bufferer.send({ type: 'BUFFER_STATE', isBuffering: true, currentTime: 10 });
  await nextState(actor, (state) => state.peers.some((peer) => peer.buffering));

  actor.send({ type: 'ACTION', op: 'play', videoTime: 10 });
  const state = await nextState(actor, (packet) => packet.lastActor === '小明 播放');
  assert.equal(state.state.playing, false);
});

// ------------------------------------------------------------- rate limits

test('the ACTION rate limit answers RATE_LIMIT and closes', async (t) => {
  const harness = await startServer({ ACTION_RATE_PER_10S: '2' });
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  await client.join(ROOM, PASSCODE, '小明');

  for (let i = 0; i < 2; i += 1) {
    client.send({ type: 'ACTION', op: 'seek', videoTime: i });
    await nextState(client, (state) => state.anchorVideoTime === i);
  }
  client.send({ type: 'ACTION', op: 'seek', videoTime: 99 });
  await expectError(client, 'RATE_LIMIT', 1008);
});

test('the per-connection message rate limit answers RATE_LIMIT and closes', async (t) => {
  const harness = await startServer({ RATE_LIMIT_PER_10S: '3' });
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  client.send({ type: 'PING', t0: 1 });
  await client.next('PONG');
  client.send({ type: 'PING', t0: 2 });
  await client.next('PONG');
  client.send({ type: 'PING', t0: 3 });
  await expectError(client, 'RATE_LIMIT', 1008);
});

test('the per-IP connection rate limit answers RATE_LIMIT', async (t) => {
  const harness = await startServer({ CONN_RATE_PER_MIN: '1' });
  t.after(() => harness.stop());

  const first = await harness.connect();
  await first.hello('甲');
  const second = await harness.connect();
  await expectError(second, 'RATE_LIMIT', 1008);
});

test('MAX_CONNECTIONS is enforced', async (t) => {
  const harness = await startServer({ MAX_CONNECTIONS: '1' });
  t.after(() => harness.stop());

  const first = await harness.connect();
  await first.hello('甲');
  const second = await harness.connect();
  await expectError(second, 'RATE_LIMIT', 1008);
});

test('repeated auth failures lock the address', async (t) => {
  const harness = await startServer({ AUTH_FAIL_LIMIT: '2' });
  t.after(() => harness.stop());

  const owner = await harness.connect();
  await owner.hello('房主');
  await owner.join(ROOM, PASSCODE, '房主');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attacker = await harness.connect();
    await attacker.hello('攻击者');
    const message = await attacker.authenticate(ROOM, `wrong-${attempt}`, '攻击者');
    assert.equal(message.code, 'AUTH_FAILED');
    await attacker.waitClose();
  }

  const locked = await harness.connect();
  await expectError(locked, 'AUTH_LOCKED', 1008);
});

// ------------------------------------------------------------- guard rails

test('runtime messages before joining answer NOT_JOINED', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  for (const packet of [
    { type: 'ACTION', op: 'play', videoTime: 0 },
    { type: 'BUFFER_STATE', isBuffering: true, currentTime: 0 },
    { type: 'LEAVE' }
  ]) {
    const client = await harness.connect();
    await client.hello('小明');
    client.send(packet);
    await expectError(client, 'NOT_JOINED', 1008);
  }
});

test('structural errors answer BAD_MESSAGE and close 1002', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  for (const raw of ['{not json', '[]', 'null', '42', '{"noType":1}', '{"type":""}']) {
    const client = await harness.connect();
    client.sendRaw(raw);
    await expectError(client, 'BAD_MESSAGE', 1002);
  }
});

test('oversized frames answer PAYLOAD_TOO_LARGE and close 1009', async (t) => {
  const harness = await startServer({ MAX_MESSAGE_BYTES: '2048' });
  t.after(() => harness.stop());

  const client = await harness.connect();
  client.sendRaw(JSON.stringify({ type: 'PING', t0: 1, padding: 'x'.repeat(4096) }));
  await expectError(client, 'PAYLOAD_TOO_LARGE', 1009);
});

test('an unsupported protocol version answers UNSUPPORTED_VERSION and close 1002', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  client.send({ type: 'HELLO', v: 2, client: 'legacy/1.0', name: '老客户端' });
  const error = await expectError(client, 'UNSUPPORTED_VERSION', 1002);
  assert.deepEqual(error.supported, [3]);

  const newer = await harness.connect();
  newer.send({ type: 'HELLO', v: 4, client: 'future/1.0', name: '未来' });
  const negotiated = await newer.next('HELLO_OK');
  assert.equal(negotiated.protocolVersion, 3, 'a newer client is negotiated down to v3');
});

test('BAD_ROOM_ID is non-fatal and keeps the connection usable', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  client.send({ type: 'AUTH_REQUEST', roomId: 'ab' });
  await expectNonFatalError(client, 'BAD_ROOM_ID');
  client.send({ type: 'AUTH_REQUEST', roomId: 'has space' });
  await expectNonFatalError(client, 'BAD_ROOM_ID');
  client.send({ type: 'PING', t0: 5 });
  const pong = await client.next('PONG');
  assert.equal(pong.t0, 5);
});

test('unknown message types and invalid PING are ignored', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  client.send({ type: 'SOMETHING_ELSE', payload: 1 });
  client.send({ type: 'PING', t0: 'not-a-number' });
  client.send({ type: 'PING', t0: 42 });
  const pong = await client.next('PONG');
  assert.equal(pong.t0, 42);
  assert.equal(typeof pong.t1, 'number');
  assert.ok(pong.t2 >= pong.t1);
  assert.equal(client.messages.filter((message) => message.type === 'ERROR').length, 0);
});

// ------------------------------------------------------ reconnect and leave

test('a ticket reconnects the same peer and is rotated', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const first = await harness.connect();
  await first.hello('小明');
  const joined = await first.join(ROOM, PASSCODE, '小明');
  const oldTicket = joined.ticket;
  first.close();
  await first.waitClose();

  const second = await harness.connect();
  await second.hello('小明');
  second.send({ type: 'AUTH', roomId: ROOM, name: '小明', ticket: oldTicket });
  const reconnected = await second.next('JOINED');
  assert.equal(reconnected.peerId, joined.peerId, 'the peer id is preserved');
  assert.notEqual(reconnected.ticket, oldTicket, 'a fresh ticket is issued');
  assert.equal(reconnected.roomState.peers.length, 1, 'the stale member entry was replaced');

  const third = await harness.connect();
  await third.hello('小明');
  third.send({ type: 'AUTH', roomId: ROOM, name: '小明', ticket: oldTicket });
  await expectError(third, 'TICKET_INVALID', 1008);
});

test('a forged ticket is rejected with TICKET_INVALID', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  const forged = `${Buffer.from(JSON.stringify({ rid: ROOM, pid: 'x'.repeat(32), exp: Date.now() + 60000 }), 'utf8').toString('base64url')}.${Buffer.alloc(32, 7).toString('base64url')}`;
  client.send({ type: 'AUTH', roomId: ROOM, name: '小明', ticket: forged });
  await expectError(client, 'TICKET_INVALID', 1008);
});

test('LEAVE cleans the member up and closes with 1000', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const leaver = await harness.connect();
  await leaver.hello('小明');
  await leaver.join(ROOM, PASSCODE, '小明');
  const watcher = await harness.connect();
  await watcher.hello('小红');
  await watcher.join(ROOM, PASSCODE, '小红');
  await leaver.next('ROOM_STATE');

  leaver.send({ type: 'LEAVE' });
  const left = await leaver.next('LEFT');
  assert.equal(left.reason, 'client');
  const info = await leaver.waitClose();
  assert.equal(info.code, 1000);

  const state = await nextState(watcher, (packet) => packet.peers.length === 1);
  assert.equal(state.state.peers[0].name, '小红');
});

test('an empty room is garbage collected and can be created again', async (t) => {
  const harness = await startServer({ ROOM_TTL_MS: '150' });
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  await client.join(ROOM, PASSCODE, '小明');
  assert.notEqual(await harness.storage.getRoom(ROOM), null);
  client.send({ type: 'LEAVE' });
  await client.next('LEFT');
  await client.waitClose();

  await sleep(700);
  assert.equal(await harness.storage.getRoom(ROOM), null, 'the persisted room was collected');

  const again = await harness.connect();
  await again.hello('小红');
  const challenge = await again.authRequest(ROOM);
  assert.equal(challenge.mode, 'create', 'the room no longer exists');
});

// ------------------------------------------------------------- lifecycle

test('graceful shutdown announces SERVER_SHUTDOWN to every connection', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const first = await harness.connect();
  await first.hello('小明');
  await first.join(ROOM, PASSCODE, '小明');
  const second = await harness.connect();
  await second.hello('小红');
  await second.join(ROOM, PASSCODE, '小红');

  const closing = harness.server.close({ graceMs: 400 });
  for (const client of [first, second]) {
    await expectError(client, 'SERVER_SHUTDOWN');
    const info = await client.waitClose();
    assert.equal(info.code, 1001);
  }
  await closing;
  assert.equal(harness.server.isReady(), false);
});

test('health, readiness and metrics endpoints answer', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  await client.hello('小明');
  await client.join(ROOM, PASSCODE, '小明');

  const health = await httpGet(harness.port, '/healthz');
  assert.equal(health.status, 200);
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.status, 'ok');
  assert.equal(healthBody.protocolVersion, 3);

  const ready = await httpGet(harness.port, '/readyz');
  assert.equal(ready.status, 200);
  assert.equal(JSON.parse(ready.body).status, 'ready');

  const metrics = await httpGet(harness.port, '/metrics');
  assert.equal(metrics.status, 200);
  assert.match(metrics.headers['content-type'], /text\/plain/);
  assert.match(metrics.body, /# TYPE syncpulse_connections_total counter/);
  assert.match(metrics.body, /syncpulse_auth_success_total/);
  assert.match(metrics.body, /syncpulse_rooms_active/);

  const missing = await httpGet(harness.port, '/nope');
  assert.equal(missing.status, 404);
});

// ----------------------------------------------------------------- legacy

test('ALLOW_LEGACY_AUTH=1 accepts the v2 JOIN handshake', async (t) => {
  const harness = await startServer({ ALLOW_LEGACY_AUTH: '1' });
  t.after(() => harness.stop());

  const hash = sha256Hex(PASSCODE);
  const first = await harness.connect();
  first.send({ type: 'JOIN', roomId: ROOM, passcodeHash: hash, name: '老客户端', protocolVersion: 2 });
  const joined = await first.next('JOINED');
  assert.equal(joined.roomState.peers[0].name, '老客户端');

  const second = await harness.connect();
  second.send({ type: 'JOIN', roomId: ROOM, passcodeHash: hash, name: '老客户端', protocolVersion: 2 });
  const secondJoined = await second.next('JOINED');
  assert.equal(secondJoined.roomState.peers.length, 2);
  assert.equal(secondJoined.roomState.peers[1].name, '老客户端#2');

  const wrong = await harness.connect();
  wrong.send({ type: 'JOIN', roomId: ROOM, passcodeHash: sha256Hex('nope'), name: '闯入者', protocolVersion: 2 });
  await expectError(wrong, 'AUTH_FAILED', 1008);
});

test('legacy JOIN is ignored by default', async (t) => {
  const harness = await startServer();
  t.after(() => harness.stop());

  const client = await harness.connect();
  client.send({ type: 'JOIN', roomId: ROOM, passcodeHash: sha256Hex(PASSCODE), name: '老客户端', protocolVersion: 2 });
  client.send({ type: 'PING', t0: 9 });
  const pong = await client.next('PONG');
  assert.equal(pong.t0, 9);
  assert.equal(client.messages.filter((message) => message.type === 'JOINED' || message.type === 'ERROR').length, 0);
  assert.equal(await harness.storage.getRoom(ROOM), null);
});
