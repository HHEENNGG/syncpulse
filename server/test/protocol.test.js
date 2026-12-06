'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../src/protocol.js');
const syncmath = require('../../extension/lib/syncmath.js');

const B32 = Buffer.alloc(32, 7).toString('base64url');
const B16 = Buffer.alloc(16, 3).toString('base64url');
const ROOM = 'room-01';

function expectFail(result, code) {
  assert.equal(result.ok, false, `expected failure ${code}, got ${JSON.stringify(result)}`);
  assert.equal(result.code, code);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length > 0);
  assert.equal(result.value, null);
}

// ------------------------------------------------------------- code table

test('§5.5 error code table is complete with the documented fatality', () => {
  const expected = {
    BAD_MESSAGE: true,
    PAYLOAD_TOO_LARGE: true,
    RATE_LIMIT: true,
    UNSUPPORTED_VERSION: true,
    NOT_JOINED: true,
    ALREADY_JOINED: true,
    BAD_ROOM_ID: false,
    ROOM_FULL: true,
    ROOM_CAPACITY: true,
    AUTH_FAILED: true,
    AUTH_LOCKED: true,
    TICKET_INVALID: true,
    BAD_ACTION: false,
    BAD_BUFFER_STATE: false,
    SERVER_SHUTDOWN: true,
    INTERNAL: true
  };
  assert.deepEqual(Object.keys(protocol.ERROR_CODES).sort(), Object.keys(expected).sort());
  for (const [code, fatal] of Object.entries(expected)) {
    assert.equal(protocol.ERROR_CODES[code].fatal, fatal, code);
    assert.equal(protocol.isFatal(code), fatal, code);
    assert.equal(typeof protocol.closeCodeFor(code), 'number', code);
  }
  assert.equal(protocol.closeCodeFor('PAYLOAD_TOO_LARGE'), 1009);
  assert.equal(protocol.closeCodeFor('BAD_MESSAGE'), 1002);
  assert.equal(protocol.closeCodeFor('UNSUPPORTED_VERSION'), 1002);
  assert.equal(protocol.closeCodeFor('SERVER_SHUTDOWN'), 1001);
  assert.equal(protocol.closeCodeFor('INTERNAL'), 1011);
  assert.equal(protocol.ERROR_CODES.BAD_ROOM_ID.closeCode, null);
  assert.equal(protocol.ERROR_CODES.BAD_ACTION.closeCode, null);
  assert.equal(protocol.ERROR_CODES.BAD_BUFFER_STATE.closeCode, null);
});

test('ERROR messages are truncated to 200 characters', () => {
  const long = 'x'.repeat(500);
  assert.equal(protocol.truncateMessage(long).length, 200);
  assert.equal(protocol.truncateMessage(''), 'error');
  assert.equal(protocol.truncateMessage(undefined), 'error');
});

// ------------------------------------------------------------ parseMessage

test('parseMessage accepts a JSON object with a string type', () => {
  const result = protocol.parseMessage('{"type":"PING","t0":1}');
  assert.equal(result.ok, true);
  assert.equal(result.code, null);
  assert.deepEqual(result.value, { type: 'PING', t0: 1 });
});

test('parseMessage rejects every structurally invalid frame', () => {
  expectFail(protocol.parseMessage('not json'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage(''), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('null'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('42'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('"PING"'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('[]'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('[{"type":"PING"}]'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('{}'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('{"t0":1}'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('{"type":123}'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('{"type":""}'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('{"type":null}'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage('{"type":"PING"'), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage(Buffer.from('{"type":"PING"}')), 'BAD_MESSAGE');
  expectFail(protocol.parseMessage(undefined), 'BAD_MESSAGE');
});

// ------------------------------------------------------------------ HELLO

test('validateHello accepts a well formed HELLO', () => {
  const result = protocol.validateHello({ type: 'HELLO', v: 3, client: 'ext/1.2.3', name: '  小明  ' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { v: 3, client: 'ext/1.2.3', name: '小明' });
});

test('validateHello tolerates missing optional fields and truncates them', () => {
  const result = protocol.validateHello({ type: 'HELLO', v: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.value.client, '');
  assert.equal(result.value.name, undefined);

  const long = protocol.validateHello({ type: 'HELLO', v: 3, client: 'c'.repeat(200), name: 'n'.repeat(80) });
  assert.equal(long.value.client.length, protocol.MAX_CLIENT);
  assert.equal(long.value.name.length, protocol.MAX_NAME);
});

test('validateHello rejects a non-integer version and a non-string client', () => {
  expectFail(protocol.validateHello({ type: 'HELLO' }), 'UNSUPPORTED_VERSION');
  expectFail(protocol.validateHello({ type: 'HELLO', v: '3' }), 'UNSUPPORTED_VERSION');
  expectFail(protocol.validateHello({ type: 'HELLO', v: 3.5 }), 'UNSUPPORTED_VERSION');
  expectFail(protocol.validateHello({ type: 'HELLO', v: null }), 'UNSUPPORTED_VERSION');
  expectFail(protocol.validateHello({ type: 'HELLO', v: 3, client: 42 }), 'BAD_MESSAGE');
});

test('resolveVersion negotiates down to 3 and gates v2 behind ALLOW_LEGACY_AUTH', () => {
  assert.deepEqual(protocol.resolveVersion(3), { ok: true, protocolVersion: 3, legacy: false });
  assert.deepEqual(protocol.resolveVersion(9), { ok: true, protocolVersion: 3, legacy: false });
  assert.deepEqual(protocol.resolveVersion(2), { ok: false, protocolVersion: null, legacy: false });
  assert.deepEqual(protocol.resolveVersion(2, { allowLegacy: true }), {
    ok: true,
    protocolVersion: 2,
    legacy: true
  });
  assert.deepEqual(protocol.resolveVersion(1, { allowLegacy: true }), {
    ok: false,
    protocolVersion: null,
    legacy: false
  });
  assert.equal(protocol.resolveVersion('3').ok, false);
  assert.equal(protocol.resolveVersion(undefined).ok, false);
});

// ------------------------------------------------------- AUTH_REQUEST/AUTH

test('validateAuthRequest accepts only the documented roomId grammar', () => {
  assert.equal(protocol.validateAuthRequest({ roomId: ROOM }).ok, true);
  assert.equal(protocol.validateAuthRequest({ roomId: 'abc' }).ok, true);
  assert.equal(protocol.validateAuthRequest({ roomId: 'A'.repeat(40) }).ok, true);
  for (const bad of [
    undefined,
    null,
    42,
    '',
    'ab',
    'A'.repeat(41),
    'room 01',
    'room.01',
    '房间',
    'room/01',
    'room%01'
  ]) {
    expectFail(protocol.validateAuthRequest({ roomId: bad }), 'BAD_ROOM_ID');
  }
});

test('validateAuth dispatches on field presence: ticket form', () => {
  const result = protocol.validateAuth({ roomId: ROOM, name: '小明', ticket: 'abc.def' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { form: 'ticket', roomId: ROOM, name: '小明', ticket: 'abc.def' });
});

test('validateAuth dispatches on field presence: proof form', () => {
  const result = protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: B32 });
  assert.equal(result.ok, true);
  assert.equal(result.value.form, 'proof');
  assert.equal(result.value.verifier, undefined);

  const withVerifier = protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: B32, verifier: B32 });
  assert.equal(withVerifier.value.verifier, B32);
});

test('validateAuth rejects every malformed credential', () => {
  expectFail(protocol.validateAuth({ roomId: 'x', nonce: B32, proof: B32 }), 'BAD_ROOM_ID');
  expectFail(protocol.validateAuth({ roomId: ROOM }), 'BAD_MESSAGE');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32 }), 'BAD_MESSAGE');
  expectFail(protocol.validateAuth({ roomId: ROOM, proof: B32 }), 'BAD_MESSAGE');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: 1, proof: B32 }), 'BAD_MESSAGE');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: 1 }), 'BAD_MESSAGE');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: 'not base64!!' }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: B16 }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B16, proof: B32 }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: 'short', proof: B32 }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: B32, verifier: 'nope' }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: B32, verifier: B16 }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, nonce: B32, proof: B32, verifier: 7 }), 'AUTH_FAILED');
  expectFail(protocol.validateAuth({ roomId: ROOM, ticket: 42 }), 'TICKET_INVALID');
  expectFail(protocol.validateAuth({ roomId: ROOM, ticket: '' }), 'TICKET_INVALID');
  expectFail(protocol.validateAuth({ roomId: ROOM, ticket: 'x'.repeat(2000) }), 'TICKET_INVALID');
});

test('decodeBase64url is strict about padding and canonical form', () => {
  assert.equal(protocol.decodeBase64url(B32).length, 32);
  assert.equal(protocol.decodeBase64url(''), null);
  assert.equal(protocol.decodeBase64url('abc='), null);
  assert.equal(protocol.decodeBase64url('a b'), null);
  assert.equal(protocol.decodeBase64url(null), null);
  assert.equal(protocol.decodeBase64url(123), null);
});

// ------------------------------------------------------------------- PING

test('validatePing requires a non-negative finite t0', () => {
  assert.deepEqual(protocol.validatePing({ t0: 0 }).value, { t0: 0 });
  assert.equal(protocol.validatePing({ t0: 1700000000000 }).ok, true);
  expectFail(protocol.validatePing({}), 'BAD_MESSAGE');
  expectFail(protocol.validatePing({ t0: -1 }), 'BAD_MESSAGE');
  expectFail(protocol.validatePing({ t0: Number.NaN }), 'BAD_MESSAGE');
  expectFail(protocol.validatePing({ t0: Number.POSITIVE_INFINITY }), 'BAD_MESSAGE');
  expectFail(protocol.validatePing({ t0: '1' }), 'BAD_MESSAGE');
});

// ----------------------------------------------------------------- ACTION

test('validateAction accepts the documented happy paths', () => {
  const play = protocol.validateAction({ op: 'play', videoTime: 12.5 });
  assert.equal(play.ok, true);
  assert.deepEqual(play.value, {
    op: 'play',
    videoTime: 12.5,
    rate: undefined,
    url: undefined,
    title: undefined,
    clientSeq: undefined
  });

  const rate = protocol.validateAction({
    op: 'rate',
    videoTime: 0,
    rate: 1.25,
    url: 'https://www.bilibili.com/video/BV1?spm_id_from=1&from=2&keep=1',
    title: '  标题  ',
    clientSeq: 9
  });
  assert.equal(rate.ok, true);
  assert.equal(rate.value.rate, 1.25);
  assert.equal(rate.value.title, '标题');
  assert.equal(rate.value.clientSeq, 9);
  assert.equal(rate.value.url.includes('spm_id_from'), false);
  assert.equal(rate.value.url.includes('keep=1'), true);
  assert.equal(rate.value.url, syncmath.normalizeMediaUrl('https://www.bilibili.com/video/BV1?spm_id_from=1&from=2&keep=1'));
});

test('validateAction rejects every illegal field', () => {
  const base = { op: 'play', videoTime: 1 };
  expectFail(protocol.validateAction({ ...base, op: 'stop' }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, op: undefined }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, op: 5 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, op: 'PLAY' }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ op: 'play' }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, videoTime: -0.1 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, videoTime: 604801 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, videoTime: Number.NaN }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, videoTime: '1' }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, videoTime: null }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ op: 'rate', videoTime: 1 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ op: 'rate', videoTime: 1, rate: 0.2 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ op: 'rate', videoTime: 1, rate: 4.1 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ op: 'rate', videoTime: 1, rate: '1' }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ op: 'rate', videoTime: 1, rate: Number.NaN }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, rate: 0.1 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, url: 42 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, title: {} }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, clientSeq: 1.5 }), 'BAD_ACTION');
  expectFail(protocol.validateAction({ ...base, clientSeq: '1' }), 'BAD_ACTION');
});

test('validateAction accepts the boundary values of videoTime and rate', () => {
  assert.equal(protocol.validateAction({ op: 'seek', videoTime: 0 }).ok, true);
  assert.equal(protocol.validateAction({ op: 'seek', videoTime: 604800 }).ok, true);
  assert.equal(protocol.validateAction({ op: 'rate', videoTime: 1, rate: 0.25 }).ok, true);
  assert.equal(protocol.validateAction({ op: 'rate', videoTime: 1, rate: 4 }).ok, true);
});

test('validateAction truncates url and title to the documented limits', () => {
  const result = protocol.validateAction({
    op: 'play',
    videoTime: 1,
    url: `https://example.com/${'a'.repeat(4000)}`,
    title: 't'.repeat(500)
  });
  assert.equal(result.ok, true);
  assert.ok(result.value.url.length <= protocol.MAX_URL);
  assert.equal(result.value.title.length, protocol.MAX_TITLE);
});

// ----------------------------------------------------------- BUFFER_STATE

test('validateBufferState accepts the documented happy path and defaults reason', () => {
  const result = protocol.validateBufferState({ isBuffering: true, currentTime: 42.5 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { isBuffering: true, currentTime: 42.5, reason: 'buffer' });

  for (const reason of ['buffer', 'ad', 'stall']) {
    assert.equal(protocol.validateBufferState({ isBuffering: false, currentTime: 0, reason }).value.reason, reason);
  }
});

test('validateBufferState rejects every illegal field', () => {
  expectFail(protocol.validateBufferState({ currentTime: 1 }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: 'yes', currentTime: 1 }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: 1, currentTime: 1 }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: null, currentTime: 1 }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true, currentTime: -1 }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true, currentTime: 604801 }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true, currentTime: Number.NaN }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true, currentTime: '1' }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true, currentTime: 1, reason: 'lag' }), 'BAD_BUFFER_STATE');
  expectFail(protocol.validateBufferState({ isBuffering: true, currentTime: 1, reason: 5 }), 'BAD_BUFFER_STATE');
});

// ------------------------------------------------------------------ LEAVE

test('validateLeave accepts an empty message', () => {
  assert.equal(protocol.validateLeave({ type: 'LEAVE' }).ok, true);
});

// ------------------------------------------------------------- legacy JOIN

test('validateLegacyJoin accepts v2 JOIN shapes', () => {
  const hash = 'a'.repeat(64);
  const result = protocol.validateLegacyJoin({ roomId: ROOM, passcodeHash: hash.toUpperCase(), name: '老客户端' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { roomId: ROOM, passcodeHash: hash, name: '老客户端' });

  const empty = protocol.validateLegacyJoin({ roomId: ROOM, passcodeHash: '' });
  assert.equal(empty.ok, true);
  assert.equal(empty.value.passcodeHash, '');
  assert.equal(empty.value.name, undefined);
});

test('validateLegacyJoin rejects malformed roomId and passcodeHash', () => {
  expectFail(protocol.validateLegacyJoin({ roomId: 'x', passcodeHash: '' }), 'BAD_ROOM_ID');
  expectFail(protocol.validateLegacyJoin({ roomId: ROOM }), 'AUTH_FAILED');
  expectFail(protocol.validateLegacyJoin({ roomId: ROOM, passcodeHash: 123 }), 'AUTH_FAILED');
  expectFail(protocol.validateLegacyJoin({ roomId: ROOM, passcodeHash: 'abc' }), 'AUTH_FAILED');
  expectFail(protocol.validateLegacyJoin({ roomId: ROOM, passcodeHash: 'z'.repeat(64) }), 'AUTH_FAILED');
  expectFail(protocol.validateLegacyJoin({ roomId: ROOM, passcodeHash: 'a'.repeat(63) }), 'AUTH_FAILED');
});

// ------------------------------------------------------------ shared math

test('protocol reuses the shared syncmath ranges', () => {
  assert.equal(protocol.MIN_RATE, syncmath.MIN_RATE);
  assert.equal(protocol.MAX_RATE, syncmath.MAX_RATE);
  assert.equal(protocol.MAX_VIDEO_TIME, syncmath.MAX_VIDEO_TIME);
  assert.equal(protocol.isValidVideoTime(0), syncmath.isValidVideoTime(0));
  assert.equal(protocol.isValidVideoTime(-1), syncmath.isValidVideoTime(-1));
  assert.equal(protocol.isValidRate(0.25), true);
  assert.equal(protocol.isValidRate(4), true);
  assert.equal(protocol.isValidRate(0.249), false);
  assert.equal(protocol.isValidRate(4.001), false);
  assert.equal(protocol.isValidRate('1'), false);
});

test('roomId helper matches the documented grammar', () => {
  assert.equal(protocol.isValidRoomId('abc'), true);
  assert.equal(protocol.isValidRoomId('A_b-9'), true);
  assert.equal(protocol.isValidRoomId('ab'), false);
  assert.equal(protocol.isValidRoomId('a'.repeat(41)), false);
  assert.equal(protocol.isValidRoomId('a b'), false);
  assert.equal(protocol.isValidRoomId(123), false);
});

test('action op and buffer reason vocabularies are exported', () => {
  assert.deepEqual([...protocol.ACTION_OPS], ['play', 'pause', 'seek', 'rate']);
  assert.deepEqual([...protocol.BUFFER_REASONS], ['buffer', 'ad', 'stall']);
  assert.equal(protocol.KDF, 'pbkdf2-sha256');
  assert.equal(protocol.DEFAULT_NAME, '成员');
});
