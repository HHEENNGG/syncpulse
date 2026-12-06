'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Cfg = require('../lib/config.js');

test('sanitizeSettings fills defaults for empty input', () => {
  const s = Cfg.sanitizeSettings(null);
  assert.deepEqual(s, {
    hudEnabled: true,
    hudPosition: 'top-right',
    actionToast: true,
    autoFollowRoomUrl: false,
    autoOpenOnJoin: true,
    suppressDuringAds: true,
    notifications: true,
    syncIntervalMs: 1000,
    tolerance: { none: 0.08, nudge: 0.35, seek: 1.2, maxNudge: 0.05 }
  });
});

test('sanitizeSettings drops unknown fields and clamps values', () => {
  const s = Cfg.sanitizeSettings({
    evil: 1,
    hudEnabled: 'yes',
    hudPosition: 'middle',
    syncIntervalMs: 99999,
    tolerance: { none: -5, nudge: 100, seek: 0.01, maxNudge: 9 }
  });
  assert.equal(s.evil, undefined);
  assert.equal(s.hudEnabled, true); // non-boolean falls back
  assert.equal(s.hudPosition, 'top-right');
  assert.equal(s.syncIntervalMs, 5000);
  assert.ok(s.tolerance.none >= 0.02 && s.tolerance.none <= 0.5);
  assert.ok(s.tolerance.nudge >= 0.1 && s.tolerance.nudge <= 2);
  assert.ok(s.tolerance.seek >= 0.5 && s.tolerance.seek <= 10);
  assert.ok(s.tolerance.maxNudge >= 0.01 && s.tolerance.maxNudge <= 0.2);
  assert.ok(s.tolerance.none < s.tolerance.nudge);
  assert.ok(s.tolerance.nudge < s.tolerance.seek);
});

test('sanitizeTolerance repairs ordering with legal steps', () => {
  const t = Cfg.sanitizeTolerance({ none: 0.5, nudge: 0.1, seek: 0.5 });
  assert.ok(t.none < t.nudge, `${t.none} < ${t.nudge}`);
  assert.ok(t.nudge < t.seek, `${t.nudge} < ${t.seek}`);
});

test('validateConfig accepts ws/wss and rejects bad room ids', () => {
  assert.equal(Cfg.validateConfig({ serverUrl: 'wss://example.com/ws', roomId: 'abc-123_X' }).ok, true);
  assert.equal(Cfg.validateConfig({ serverUrl: 'ws://127.0.0.1:8090', roomId: 'room01' }).ok, true);
  assert.equal(Cfg.validateConfig({ serverUrl: 'http://example.com', roomId: 'room01' }).code, 'BAD_SERVER_URL');
  assert.equal(Cfg.validateConfig({ serverUrl: 'ws://x.com', roomId: 'ab' }).code, 'BAD_ROOM_ID');
  assert.equal(Cfg.validateConfig({ serverUrl: 'ws://x.com', roomId: '有中文' }).code, 'BAD_ROOM_ID');
  assert.equal(Cfg.validateConfig({ serverUrl: 'ws://x.com', roomId: 'a'.repeat(41) }).code, 'BAD_ROOM_ID');
});

test('sanitizeConfig normalizes and falls back', () => {
  const c = Cfg.sanitizeConfig({ serverUrl: '  wss://a.b/ws  ', roomId: ' room01 ', passcode: 'x'.repeat(300), peerName: '' });
  assert.equal(c.serverUrl, 'wss://a.b/ws');
  assert.equal(c.roomId, 'room01');
  assert.equal(c.passcode.length, 128);
  assert.equal(c.peerName, Cfg.DEFAULT_CONFIG.peerName);
  const bad = Cfg.sanitizeConfig({ serverUrl: 'ftp://x' });
  assert.equal(bad.serverUrl, Cfg.DEFAULT_CONFIG.serverUrl);
});

test('sanitizeTicket validates shape', () => {
  assert.equal(Cfg.sanitizeTicket(null), null);
  assert.equal(Cfg.sanitizeTicket({ roomId: 'ab', ticket: 't' }), null);
  const t = Cfg.sanitizeTicket({ roomId: 'room01', ticket: 'abc.def', exp: 123 });
  assert.deepEqual(t, { roomId: 'room01', ticket: 'abc.def', exp: 123 });
  assert.equal(Cfg.sanitizeTicket({ roomId: 'room01', ticket: 'abc', exp: 'nope' }).exp, 0);
});

test('sanitizeManualVideoMap keeps legal entries only', () => {
  const map = Cfg.sanitizeManualVideoMap({
    'https://a.com': { index: 2, selector: '#v' },
    'https://b.com': { index: -1, selector: '' },
    'https://c.com': { index: 'x', selector: 'video.main' },
    'https://d.com': 'junk'
  });
  assert.deepEqual(Object.keys(map).sort(), ['https://a.com', 'https://c.com']);
  assert.equal(map['https://a.com'].index, 2);
  assert.equal(map['https://c.com'].index, 0);
  const big = {};
  for (let i = 0; i < 100; i++) big['https://x' + i + '.com'] = { index: 0, selector: '' };
  assert.equal(Object.keys(Cfg.sanitizeManualVideoMap(big)).length, Cfg.MAX_MANUAL_ENTRIES);
});
