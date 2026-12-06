'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const Proto = require('../lib/protocol.js');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

test('buildHello carries protocol v3 and client id', () => {
  const hello = Proto.buildHello({ name: '  小明  ' });
  assert.equal(hello.type, 'HELLO');
  assert.equal(hello.v, 3);
  assert.equal(hello.client, Proto.CLIENT_ID);
  assert.equal(hello.name, '小明');
  assert.equal(Proto.buildHello({}).name, undefined);
});

test('buildAction enforces op / videoTime / rate ranges', () => {
  assert.equal(Proto.buildAction({ op: 'dance', videoTime: 1 }), null);
  assert.equal(Proto.buildAction({ op: 'play', videoTime: -1 }), null);
  assert.equal(Proto.buildAction({ op: 'play', videoTime: 604801 }), null);
  assert.equal(Proto.buildAction({ op: 'rate', videoTime: 1 }), null); // rate required
  assert.equal(Proto.buildAction({ op: 'rate', videoTime: 1, rate: 9 }), null);
  const ok = Proto.buildAction({ op: 'seek', videoTime: 12.5, rate: 1.5, url: 'https://x.test/v', title: 'T', clientSeq: 7 });
  assert.equal(ok.type, 'ACTION');
  assert.equal(ok.op, 'seek');
  assert.equal(ok.videoTime, 12.5);
  assert.equal(ok.rate, 1.5);
  assert.equal(ok.clientSeq, 7);
  const rate = Proto.buildAction({ op: 'rate', videoTime: 0, rate: 2 });
  assert.equal(rate.rate, 2);
});

test('buildBufferState validates and defaults reason', () => {
  assert.equal(Proto.buildBufferState({ isBuffering: 'yes', currentTime: 0 }), null);
  assert.equal(Proto.buildBufferState({ isBuffering: true, currentTime: -2 }), null);
  const msg = Proto.buildBufferState({ isBuffering: true, currentTime: 3, reason: 'weird' });
  assert.deepEqual(msg, { type: 'BUFFER_STATE', isBuffering: true, currentTime: 3, reason: 'buffer' });
  assert.equal(Proto.buildBufferState({ isBuffering: false, currentTime: 3, reason: 'ad' }).reason, 'ad');
});

test('buildAuthProof / buildAuthTicket shapes', () => {
  assert.equal(Proto.buildAuthProof({ roomId: 'room01', nonce: 'n', proof: '' }), null);
  const proof = Proto.buildAuthProof({ roomId: 'room01', nonce: 'n', proof: 'p', verifier: 'v', name: '甲' });
  assert.deepEqual(proof, { type: 'AUTH', roomId: 'room01', name: '甲', nonce: 'n', proof: 'p', verifier: 'v' });
  const ticket = Proto.buildAuthTicket({ roomId: 'room01', ticket: 'a.b', name: '' });
  assert.equal(ticket.ticket, 'a.b');
  assert.equal(ticket.name, '成员');
  assert.equal(Proto.buildAuthTicket({ roomId: 'room01', ticket: '' }), null);
});

test('sanitizeChallenge rejects malformed challenges', () => {
  const good = { type: 'CHALLENGE', roomId: 'room01', nonce: 'abc_-123', salt: 'c2FsdA', iterations: 210000, kdf: 'pbkdf2-sha256', mode: 'create' };
  assert.deepEqual(Proto.sanitizeChallenge(good), {
    roomId: 'room01', nonce: 'abc_-123', salt: 'c2FsdA', iterations: 210000, kdf: 'pbkdf2-sha256', mode: 'create'
  });
  assert.equal(Proto.sanitizeChallenge({ ...good, nonce: 'bad nonce!' }), null);
  assert.equal(Proto.sanitizeChallenge({ ...good, iterations: 0 }), null);
  assert.equal(Proto.sanitizeChallenge({ ...good, iterations: 2000001 }), null);
  assert.equal(Proto.sanitizeChallenge({ ...good, kdf: 'md5' }), null);
  assert.equal(Proto.sanitizeChallenge({ ...good, mode: 'join' }).mode, 'join');
});

test('sanitizeRoomState requires seq and clamps fields', () => {
  assert.equal(Proto.sanitizeRoomState({ playing: true }), null);
  const rs = Proto.sanitizeRoomState({
    roomId: 'room01', seq: 5, playing: true, anchorVideoTime: -3, anchorServerTime: 1000,
    rate: 99, url: 'https://x.test', title: 'T', peers: [{ id: 'p1', name: '甲', buffering: true, stalled: false }, 'junk'],
    lastActor: '甲', updatedAt: 1, resumeAt: 2, lastClientSeq: 9
  });
  assert.equal(rs.seq, 5);
  assert.equal(rs.anchorVideoTime, 0);
  assert.equal(rs.rate, 4);
  assert.equal(rs.peers.length, 1);
  assert.equal(rs.peers[0].buffering, true);
  assert.equal(rs.lastClientSeq, 9);
});

test('sanitizeJoined / sanitizeHelloOk / sanitizePong', () => {
  assert.equal(Proto.sanitizeJoined({ type: 'JOINED', ticket: 't' }), null); // no peerId
  const joined = Proto.sanitizeJoined({ type: 'JOINED', peerId: 'p1', ticket: 'a.b', serverTime: 123, roomState: { seq: 0 } });
  assert.equal(joined.peerId, 'p1');
  assert.equal(joined.serverTime, 123);
  const hello = Proto.sanitizeHelloOk({ type: 'HELLO_OK', protocolVersion: 3, serverTime: 1, maxPeers: 20, maxMessageBytes: 16384 });
  assert.equal(hello.protocolVersion, 3);
});

test('sanitizePong accepts complete triples', () => {
  assert.deepEqual(Proto.sanitizePong({ type: 'PONG', t0: 1, t1: 2, t2: 3 }), { t0: 1, t1: 2, t2: 3 });
  assert.equal(Proto.sanitizePong({ type: 'PONG', t0: 1, t1: 'x', t2: 3 }), null);
});

test('parseServerMessage only accepts JSON objects with a type', () => {
  assert.equal(Proto.parseServerMessage('not json'), null);
  assert.equal(Proto.parseServerMessage('[1,2]'), null);
  assert.equal(Proto.parseServerMessage('{"noType":1}'), null);
  assert.deepEqual(Proto.parseServerMessage('{"type":"PONG"}'), { type: 'PONG' });
  assert.deepEqual(Proto.parseServerMessage({ data: '{"type":"LEFT"}' }), { type: 'LEFT' });
});

test('error catalogue drives reconnect decisions', () => {
  assert.equal(Proto.reconnectDecision('AUTH_FAILED', true), 'stop');
  assert.equal(Proto.reconnectDecision('ROOM_FULL', true), 'stop');
  assert.equal(Proto.reconnectDecision('TICKET_INVALID', true), 'challenge');
  assert.equal(Proto.reconnectDecision('SERVER_SHUTDOWN', true), 'backoff');
  assert.equal(Proto.reconnectDecision('BAD_ACTION', false), 'ignore');
  assert.equal(Proto.reconnectDecision('UNKNOWN_CODE', true), 'backoff');
  assert.equal(Proto.reconnectDecision('UNKNOWN_CODE', false), 'ignore');
  assert.equal(Proto.shouldStopReconnect('AUTH_LOCKED'), true);
  assert.ok(Proto.describeError('AUTH_FAILED').length > 0);
  assert.ok(Proto.describeError('MADE_UP').includes('MADE_UP'));
});

test('ticketUsable checks room match and expiry margin', () => {
  const now = 1000000;
  assert.equal(Proto.ticketUsable({ roomId: 'room01', ticket: 'a.b', exp: now + 60000 }, 'room01', now), true);
  assert.equal(Proto.ticketUsable({ roomId: 'room01', ticket: 'a.b', exp: now + 1000 }, 'room01', now), false);
  assert.equal(Proto.ticketUsable({ roomId: 'room02', ticket: 'a.b', exp: now + 60000 }, 'room01', now), false);
  assert.equal(Proto.ticketUsable(null, 'room01', now), false);
});

test('deriveKey matches Node PBKDF2-SHA256 exactly', async () => {
  const salt = nodeCrypto.randomBytes(16).toString('base64url');
  const iterations = 10000;
  const key = await Proto.deriveKey('正确密码 horse', salt, iterations);
  const expected = nodeCrypto.pbkdf2Sync(Buffer.from('正确密码 horse', 'utf8'), Buffer.from(salt, 'base64url'), iterations, 32, 'sha256');
  assert.deepEqual(Buffer.from(key), expected);
});

test('computeProof matches server-side HMAC and verifier is the key', async () => {
  const salt = nodeCrypto.randomBytes(16).toString('base64url');
  const nonce = nodeCrypto.randomBytes(32).toString('base64url');
  const roomId = 'room-01';
  const { key, proof, verifier } = await Proto.computeProof('pass-123', { salt, nonce, iterations: 10000 }, roomId);
  const expectedProof = nodeCrypto.createHmac('sha256', key).update(`${nonce}|${roomId}`, 'utf8').digest();
  assert.equal(proof, b64u(expectedProof));
  assert.equal(verifier, b64u(key));
});

test('base64url round-trips arbitrary bytes', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255, 62, 63]);
  const encoded = Proto.base64urlEncode(bytes);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(encoded));
  assert.deepEqual(Proto.base64urlDecode(encoded), bytes);
});
