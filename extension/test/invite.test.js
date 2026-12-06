'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Inv = require('../lib/invite.js');

test('buildInvite 生成标准邀请文本（有/无密码）', () => {
  const withPass = Inv.buildInvite({ serverUrl: 'ws://127.0.0.1:8090', roomId: 'V48WSH', hasPasscode: true });
  assert.match(withPass, /服务端：ws:\/\/127\.0\.0\.1:8090/);
  assert.match(withPass, /房间号：V48WSH/);
  assert.match(withPass, /密码：请单独告知/);
  const noPass = Inv.buildInvite({ serverUrl: 'wss://x.example', roomId: 'AB12CD', hasPasscode: false });
  assert.match(noPass, /密码：无/);
});

test('parseClipboard 解析自身生成的邀请（格式一致性回归）', () => {
  const text = Inv.buildInvite({ serverUrl: 'ws://127.0.0.1:8090', roomId: 'V48WSH', hasPasscode: true });
  const p = Inv.parseClipboard(text);
  assert.equal(p.kind, 'invite');
  assert.equal(p.room, 'V48WSH');
  assert.equal(p.server, 'ws://127.0.0.1:8090');
  assert.equal(p.pass, null, '占位密码不应被当作真实口令');
  assert.equal(p.passPlaceholder, true);
});

test('parseClipboard 解析用户实际粘贴的单行邀请', () => {
  const text = 'SyncPulse 同频 · 一起看 服务端：ws://127.0.0.1:8090 房间号：V48WSH 密码：请单独告知（不要发在公开群组）';
  const p = Inv.parseClipboard(text);
  assert.equal(p.kind, 'invite');
  assert.equal(p.room, 'V48WSH');
  assert.equal(p.server, 'ws://127.0.0.1:8090');
  assert.equal(p.passPlaceholder, true);
});

test('parseClipboard 兼容旧写法「房间 / 服务器」与真实密码', () => {
  const p = Inv.parseClipboard('房间：AB12CD\n服务器：wss://h.example\n密码：s3cret');
  assert.equal(p.kind, 'invite');
  assert.equal(p.room, 'AB12CD');
  assert.equal(p.server, 'wss://h.example');
  assert.equal(p.pass, 's3cret');
  assert.equal(p.passPlaceholder, false);
});

test('parseClipboard 无密码邀请', () => {
  const p = Inv.parseClipboard('服务端：ws://a\n房间号：ROOM01\n密码：无');
  assert.equal(p.kind, 'invite');
  assert.equal(p.room, 'ROOM01');
  assert.equal(p.pass, null);
  assert.equal(p.passPlaceholder, false);
});

test('parseClipboard 裸 ws 地址 / 裸房间号 / 视频链接 / 空 / 未知', () => {
  assert.equal(Inv.parseClipboard('ws://127.0.0.1:8090').kind, 'server');
  assert.equal(Inv.parseClipboard('wss://h.example').server, 'wss://h.example');
  assert.equal(Inv.parseClipboard('V48WSH').kind, 'room');
  assert.equal(Inv.parseClipboard('V48WSH').room, 'V48WSH');
  const url = Inv.parseClipboard('https://www.bilibili.com/video/BV16aJR6BEPH/?trackid=abc');
  assert.equal(url.kind, 'url');
  assert.equal(url.url, 'https://www.bilibili.com/video/BV16aJR6BEPH/?trackid=abc');
  const share = Inv.parseClipboard('【标题】 https://b23.tv/xyz 快来一起看');
  assert.equal(share.kind, 'url');
  assert.equal(share.url, 'https://b23.tv/xyz');
  assert.equal(Inv.parseClipboard('').kind, 'empty');
  assert.equal(Inv.parseClipboard('   ').kind, 'empty');
  assert.equal(Inv.parseClipboard('随便一段中文').kind, 'unknown');
});

test('parseClipboard 房间号长度边界（3..40）', () => {
  assert.equal(Inv.parseClipboard('AB').kind, 'unknown', '2 字符不是合法房间号');
  assert.equal(Inv.parseClipboard('ABC').kind, 'room');
  assert.equal(Inv.parseClipboard('A'.repeat(40)).kind, 'room');
  assert.equal(Inv.parseClipboard('A'.repeat(41)).kind, 'unknown');
});
