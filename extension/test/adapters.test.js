'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

/* The adapters are classic scripts that self-register on globalThis.
 * Provide minimal location/document stubs before loading them. */
globalThis.location = new URL('https://www.unknown-site.test/page');
globalThis.document = { title: '测试标题', querySelector: () => null };
globalThis.window = { getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }) };

require('../adapters/registry.js');
require('../adapters/youtube.js');
require('../adapters/bilibili.js');
require('../adapters/youku.js');
require('../adapters/iqiyi.js');
require('../adapters/tencent.js');
require('../adapters/vimeo.js');

const Adapters = globalThis.SyncPulseAdapters;

test('registry contains the generic adapter plus all six sites', () => {
  const ids = Adapters.all().map((a) => a.id);
  for (const id of ['generic', 'youtube', 'bilibili', 'youku', 'iqiyi', 'tencent', 'vimeo']) {
    assert.ok(ids.includes(id), `missing adapter ${id}`);
  }
  assert.ok(Adapters.generic, 'generic exposed');
});

test('pick routes hostnames to the right adapter', () => {
  const cases = [
    ['www.youtube.com', 'youtube'],
    ['m.youtube.com', 'youtube'],
    ['youtu.be', 'youtube'],
    ['www.youtube-nocookie.com', 'youtube'],
    ['www.bilibili.com', 'bilibili'],
    ['v.qq.com', 'tencent'],
    ['vimeo.com', 'vimeo'],
    ['player.vimeo.com', 'vimeo'],
    ['www.youku.com', 'youku'],
    ['www.iqiyi.com', 'iqiyi'],
    ['example.org', 'generic']
  ];
  for (const [hostname, expected] of cases) {
    const picked = Adapters.pick({ hostname });
    assert.ok(picked, `no adapter for ${hostname}`);
    assert.equal(picked.id, expected, hostname);
  }
});

test('register validates, dedupes and caps adapters', () => {
  assert.equal(Adapters.register(null), false);
  assert.equal(Adapters.register({ id: 'x' }), false); // no match fn
  assert.equal(Adapters.register({ id: '', match: () => true }), false);
  const before = Adapters.all().length;
  assert.equal(Adapters.register({ id: 'youtube', label: '替换', match: () => false }), true);
  assert.equal(Adapters.all().length, before); // replaced, not appended
  assert.equal(Adapters.get('youtube').label, '替换');
  // restore the real youtube adapter for later tests
  delete require.cache[require.resolve('../adapters/youtube.js')];
  require('../adapters/youtube.js');
  assert.equal(Adapters.get('youtube').label, 'YouTube');
});

test('youtube getMediaUrl canonicalizes /watch and strips suffix from title', () => {
  globalThis.location = new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=120s&pp=abc');
  const yt = Adapters.get('youtube');
  assert.equal(yt.getMediaUrl(), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  globalThis.document = { title: 'Never Gonna Give You Up - YouTube', querySelector: () => null };
  assert.equal(yt.getTitle(), 'Never Gonna Give You Up');
  assert.ok(yt.extraTrackingParams.includes('pp'));
});

test('vimeo getMediaUrl maps player embeds to the canonical page', () => {
  const vimeo = Adapters.get('vimeo');
  globalThis.location = new URL('https://player.vimeo.com/video/123456?quality=1080p');
  assert.equal(vimeo.getMediaUrl(), 'https://vimeo.com/123456');
  globalThis.location = new URL('https://vimeo.com/76979871?autoplay=1');
  assert.equal(vimeo.getMediaUrl(), 'https://vimeo.com/76979871');
});

test('tencent getMediaUrl canonicalizes cover/page paths', () => {
  const tx = Adapters.get('tencent');
  globalThis.location = new URL('https://v.qq.com/x/cover/mzc00200mp8vo9b/n0035x2k3lo.html?ptag=1');
  assert.equal(tx.getMediaUrl(), 'https://v.qq.com/x/cover/mzc00200mp8vo9b/n0035x2k3lo.html');
  globalThis.location = new URL('https://v.qq.com/x/page/a0012345678.html');
  assert.equal(tx.getMediaUrl(), 'https://v.qq.com/x/page/a0012345678.html');
});

test('every adapter exposes a safe default contract', () => {
  for (const adapter of Adapters.all()) {
    assert.equal(typeof adapter.match, 'function');
    assert.equal(typeof adapter.isAdPlaying, 'function');
    assert.equal(typeof adapter.getMediaUrl, 'function');
    assert.equal(typeof adapter.getTitle, 'function');
    assert.equal(typeof adapter.scoreVideo, 'function');
    assert.ok(Array.isArray(adapter.extraTrackingParams));
    assert.equal(adapter.isAdPlaying(null), false); // no DOM -> false, never throws
    assert.equal(adapter.scoreVideo(null, { width: 0, height: 0 }), 0);
  }
});
