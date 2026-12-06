'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const auth = require('../src/auth.js');
const { testConfig, createClock, deriveKey, proofFor, verifierFor, sha256Hex } = require('./helpers.js');

const ROOM = 'room-01';
const PASSCODE = 'correct horse battery staple';

function makeAuth(overrides = {}) {
  const clock = createClock();
  const config = testConfig(overrides);
  const instance = auth.createAuth({ config, now: clock.now });
  return { clock, config, instance };
}

// ------------------------------------------------------------ key derivation

test('deriveKey is PBKDF2-SHA256 with a 32 byte key', () => {
  const salt = auth.randomSalt();
  const key = auth.deriveKey(PASSCODE, salt, 100000);
  assert.equal(key.length, 32);
  const expected = crypto.pbkdf2Sync(Buffer.from(PASSCODE, 'utf8'), Buffer.from(salt, 'base64url'), 100000, 32, 'sha256');
  assert.deepEqual(key, expected);
  assert.deepEqual(auth.deriveKey(PASSCODE, salt, 100000), key);
});

test('deriveKey depends on passcode, salt and iteration count', () => {
  const salt = auth.randomSalt();
  const base = auth.deriveKey(PASSCODE, salt, 100000);
  assert.notDeepEqual(auth.deriveKey('other', salt, 100000), base);
  assert.notDeepEqual(auth.deriveKey(PASSCODE, auth.randomSalt(), 100000), base);
  assert.notDeepEqual(auth.deriveKey(PASSCODE, salt, 101000), base);
});

test('an empty passcode is a valid key (passwordless rooms)', () => {
  const salt = auth.randomSalt();
  assert.equal(auth.deriveKey('', salt, 100000).length, 32);
});

test('randomSalt produces 16 byte base64url values', () => {
  const salt = auth.randomSalt();
  assert.equal(Buffer.from(salt, 'base64url').length, 16);
  assert.notEqual(salt, auth.randomSalt());
});

// ------------------------------------------------------------------- proof

test('computeProof is HMAC-SHA256(key, nonce + "|" + roomId)', () => {
  const key = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(32).toString('base64url');
  const proof = auth.computeProof(key, nonce, ROOM);
  const expected = crypto.createHmac('sha256', key).update(`${nonce}|${ROOM}`, 'utf8').digest();
  assert.deepEqual(proof, expected);
  assert.notDeepEqual(auth.computeProof(key, nonce, 'other-room'), proof);
  assert.notDeepEqual(auth.computeProof(crypto.randomBytes(32), nonce, ROOM), proof);
});

test('verifyProof accepts the correct proof and rejects everything else', () => {
  const { instance } = makeAuth();
  const salt = auth.randomSalt();
  const key = deriveKey(PASSCODE, salt, 100000);
  const verifier = { type: 'v3', value: verifierFor(key) };
  const challenge = instance.createChallenge({ roomId: ROOM, mode: 'join', salt, iterations: 100000 });
  const proof = proofFor(key, challenge.nonce, ROOM);

  assert.equal(instance.verifyProof(verifier, challenge.nonce, ROOM, proof), true);
  assert.equal(instance.verifyProof(verifier, challenge.nonce, 'room-02', proof), false);
  assert.equal(instance.verifyProof(verifier, crypto.randomBytes(32).toString('base64url'), ROOM, proof), false);

  const wrongKey = deriveKey('wrong passcode', salt, 100000);
  assert.equal(instance.verifyProof(verifier, challenge.nonce, ROOM, proofFor(wrongKey, challenge.nonce, ROOM)), false);

  // length mismatch must fail without throwing
  assert.equal(instance.verifyProof(verifier, challenge.nonce, ROOM, proof.slice(0, 10)), false);
  assert.equal(instance.verifyProof(verifier, challenge.nonce, ROOM, ''), false);
  assert.equal(instance.verifyProof(verifier, challenge.nonce, ROOM, undefined), false);
  assert.equal(instance.verifyProof({ type: 'v3', value: 'short' }, challenge.nonce, ROOM, proof), false);
  assert.equal(instance.verifyProof(null, challenge.nonce, ROOM, proof), false);
});

test('timingSafeEqualBuffer returns false instead of throwing on length mismatch', () => {
  assert.equal(auth.timingSafeEqualBuffer(Buffer.alloc(4, 1), Buffer.alloc(4, 1)), true);
  assert.equal(auth.timingSafeEqualBuffer(Buffer.alloc(4, 1), Buffer.alloc(4, 2)), false);
  assert.equal(auth.timingSafeEqualBuffer(Buffer.alloc(4, 1), Buffer.alloc(8, 1)), false);
  assert.equal(auth.timingSafeEqualBuffer('abc', Buffer.alloc(3)), false);
  assert.equal(auth.timingSafeEqualBuffer(null, null), false);
});

test('legacyVerifier is sha256(passcode) in hex and compares by key bytes', () => {
  const { instance } = makeAuth();
  const verifier = auth.legacyVerifier(PASSCODE);
  assert.equal(verifier.type, 'legacy');
  assert.equal(verifier.value, sha256Hex(PASSCODE));
  assert.equal(instance.verifierEquals(verifier, auth.legacyVerifier(PASSCODE)), true);
  assert.equal(instance.verifierEquals(verifier, auth.legacyVerifier('nope')), false);

  const v3 = { type: 'v3', value: verifierFor(Buffer.alloc(32, 1)) };
  assert.equal(instance.verifierEquals(v3, v3), true);
  assert.equal(instance.verifierEquals(v3, { type: 'v3', value: verifierFor(Buffer.alloc(32, 2)) }), false);
  assert.equal(instance.verifierEquals(v3, verifier), false);
  assert.equal(instance.verifierEquals({ type: 'legacy', value: 'zz' }, verifier), false);
});

// --------------------------------------------------------------- challenges

test('createChallenge returns a unique 32 byte base64url nonce and echoes inputs', () => {
  const { instance, config } = makeAuth();
  const salt = auth.randomSalt();
  const challenge = instance.createChallenge({ roomId: ROOM, mode: 'create', salt, iterations: 100000 });
  assert.equal(Buffer.from(challenge.nonce, 'base64url').length, 32);
  assert.equal(challenge.roomId, ROOM);
  assert.equal(challenge.mode, 'create');
  assert.equal(challenge.salt, salt);
  assert.equal(challenge.iterations, 100000);
  assert.equal(challenge.kdf, 'pbkdf2-sha256');
  assert.equal(challenge.expiresAt, 1700000000000 + config.challengeTtlMs);

  const second = instance.createChallenge({ roomId: ROOM, mode: 'create', salt, iterations: 100000 });
  assert.notEqual(second.nonce, challenge.nonce);
  assert.equal(instance.stats().challenges, 2);
  assert.equal(config.challengeTtlMs, 5000);
});

test('a challenge is single use: the second attempt is rejected', () => {
  const { instance } = makeAuth();
  const salt = auth.randomSalt();
  const challenge = instance.createChallenge({ roomId: ROOM, mode: 'join', salt, iterations: 100000 });
  const first = instance.consumeChallenge(challenge.nonce, ROOM);
  assert.equal(first.ok, true);
  assert.equal(first.challenge.salt, salt);
  const replay = instance.consumeChallenge(challenge.nonce, ROOM);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'unknown');
  assert.equal(instance.stats().challenges, 0);
});

test('a challenge expires after CHALLENGE_TTL_MS', () => {
  const { instance, clock, config } = makeAuth();
  const challenge = instance.createChallenge({ roomId: ROOM, mode: 'join', salt: auth.randomSalt(), iterations: 100000 });
  clock.advance(config.challengeTtlMs - 1);
  assert.equal(instance.consumeChallenge(challenge.nonce, ROOM).ok, true);

  const expired = instance.createChallenge({ roomId: ROOM, mode: 'join', salt: auth.randomSalt(), iterations: 100000 });
  clock.advance(config.challengeTtlMs);
  const result = instance.consumeChallenge(expired.nonce, ROOM);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'expired');
});

test('a challenge bound to another room is rejected', () => {
  const { instance } = makeAuth();
  const challenge = instance.createChallenge({ roomId: ROOM, mode: 'join', salt: auth.randomSalt(), iterations: 100000 });
  const result = instance.consumeChallenge(challenge.nonce, 'room-02');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'room-mismatch');
  assert.equal(instance.consumeChallenge(challenge.nonce, ROOM).ok, false, 'the challenge is consumed either way');
});

test('unknown nonces are rejected', () => {
  const { instance } = makeAuth();
  assert.deepEqual(instance.consumeChallenge('nope', ROOM), { ok: false, reason: 'unknown' });
  assert.deepEqual(instance.consumeChallenge(undefined, ROOM), { ok: false, reason: 'unknown' });
  assert.deepEqual(instance.consumeChallenge(42, ROOM), { ok: false, reason: 'unknown' });
});

test('expired challenges are pruned when a new one is created', () => {
  const { instance, clock, config } = makeAuth();
  instance.createChallenge({ roomId: ROOM, mode: 'join', salt: auth.randomSalt(), iterations: 100000 });
  clock.advance(config.challengeTtlMs + 1);
  instance.createChallenge({ roomId: ROOM, mode: 'join', salt: auth.randomSalt(), iterations: 100000 });
  assert.equal(instance.stats().challenges, 1);
});

// ------------------------------------------------------------------ tickets

test('a freshly issued ticket verifies and carries rid/pid/exp', () => {
  const { instance, config } = makeAuth();
  const ticket = instance.issueTicket({ rid: ROOM, pid: 'peer-1' });
  const result = instance.verifyTicket(ticket, { roomId: ROOM });
  assert.equal(result.ok, true);
  assert.equal(result.payload.rid, ROOM);
  assert.equal(result.payload.pid, 'peer-1');
  assert.equal(typeof result.payload.exp, 'number');
  assert.equal(result.payload.exp, 1700000000000 + config.ticketTtlMs);
});

test('a ticket is rejected when forged, malformed, expired or bound elsewhere', () => {
  const { instance, clock, config } = makeAuth();
  const ticket = instance.issueTicket({ rid: ROOM, pid: 'peer-1' });

  const [body, signature] = ticket.split('.');
  const forged = `${body}.${signature.slice(0, -2)}AA`;
  assert.deepEqual(instance.verifyTicket(forged, { roomId: ROOM }), { ok: false, reason: 'forged' });

  const tamperedBody = `${Buffer.from(JSON.stringify({ rid: ROOM, pid: 'peer-1', exp: 99999999999999 }), 'utf8').toString('base64url')}.${signature}`;
  assert.equal(instance.verifyTicket(tamperedBody, { roomId: ROOM }).reason, 'forged');

  assert.equal(instance.verifyTicket('no-dot', { roomId: ROOM }).reason, 'malformed');
  assert.equal(instance.verifyTicket('a.b.c', { roomId: ROOM }).reason, 'malformed');
  assert.equal(instance.verifyTicket('.sig', { roomId: ROOM }).reason, 'malformed');
  assert.equal(instance.verifyTicket(`${body}.`, { roomId: ROOM }).reason, 'malformed');
  assert.equal(instance.verifyTicket(42, { roomId: ROOM }).reason, 'malformed');
  assert.equal(instance.verifyTicket(undefined, { roomId: ROOM }).reason, 'malformed');

  assert.equal(instance.verifyTicket(ticket, { roomId: 'room-02' }).reason, 'room-mismatch');

  clock.advance(config.ticketTtlMs - 1);
  assert.equal(instance.verifyTicket(ticket, { roomId: ROOM }).ok, true);
  clock.advance(2);
  assert.equal(instance.verifyTicket(ticket, { roomId: ROOM }).reason, 'expired');
});

test('a ticket signed with another secret is rejected', () => {
  const first = makeAuth();
  const second = makeAuth({ TICKET_SECRET: 'a-completely-different-secret' });
  const ticket = first.instance.issueTicket({ rid: ROOM, pid: 'peer-1' });
  assert.equal(second.instance.verifyTicket(ticket, { roomId: ROOM }).reason, 'forged');
});

test('tickets rotate: a consumed ticket is revoked and a new one is issued', () => {
  const { instance, clock } = makeAuth();
  const first = instance.issueTicket({ rid: ROOM, pid: 'peer-1' });
  assert.equal(instance.verifyTicket(first, { roomId: ROOM }).ok, true);
  instance.revokeTicket(first);
  assert.equal(instance.verifyTicket(first, { roomId: ROOM }).reason, 'revoked');

  clock.advance(1);
  const second = instance.issueTicket({ rid: ROOM, pid: 'peer-1' });
  assert.notEqual(second, first);
  assert.equal(instance.verifyTicket(second, { roomId: ROOM }).ok, true);
});

test('revoking a malformed ticket is a no-op', () => {
  const { instance } = makeAuth();
  instance.revokeTicket('garbage');
  instance.revokeTicket(undefined);
  assert.equal(instance.stats().revoked, 0);
});

// ----------------------------------------------------------------- lockout

test('an address is locked after AUTH_FAIL_LIMIT failures and unlocked on success', () => {
  const { instance, config } = makeAuth();
  assert.equal(config.authFailLimit, 3);
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);

  assert.deepEqual(instance.recordAuthFailure('1.2.3.4'), { count: 1, locked: false });
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);
  assert.deepEqual(instance.recordAuthFailure('1.2.3.4'), { count: 2, locked: false });
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);
  assert.deepEqual(instance.recordAuthFailure('1.2.3.4'), { count: 3, locked: true });
  assert.equal(instance.isAuthLocked('1.2.3.4'), true);
  assert.equal(instance.isAuthLocked('5.6.7.8'), false, 'the lock is per address');

  instance.recordAuthSuccess('1.2.3.4');
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);
});

test('failures outside AUTH_FAIL_WINDOW_MS do not count', () => {
  const { instance, clock, config } = makeAuth();
  instance.recordAuthFailure('1.2.3.4');
  instance.recordAuthFailure('1.2.3.4');
  clock.advance(config.authFailWindowMs + 1);
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);
  assert.deepEqual(instance.recordAuthFailure('1.2.3.4'), { count: 1, locked: false });
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);
});

test('close() clears every tracked secret', () => {
  const { instance } = makeAuth();
  instance.createChallenge({ roomId: ROOM, mode: 'join', salt: auth.randomSalt(), iterations: 100000 });
  const ticket = instance.issueTicket({ rid: ROOM, pid: 'peer-1' });
  instance.revokeTicket(ticket);
  instance.recordAuthFailure('1.2.3.4');
  instance.close();
  assert.deepEqual(instance.stats(), { challenges: 0, revoked: 0, trackedIps: 0 });
  assert.equal(instance.isAuthLocked('1.2.3.4'), false);
});
