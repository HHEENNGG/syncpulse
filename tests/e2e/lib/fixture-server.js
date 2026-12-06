'use strict';

/**
 * E2E 用的本地夹具服务：提供测试播放器页面与可播放/可跳转的媒体文件。
 *
 * 媒体使用 8-bit 单声道 WAV：`<video>` 元素可以正常播放、暂停、跳转、调整倍速，
 * 且无需任何外部素材或编码器。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures');

function buildWav(seconds = 20, sampleRate = 8000) {
  const numSamples = seconds * sampleRate;
  const data = Buffer.alloc(numSamples, 128); // 8-bit 无符号静音
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + numSamples, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // 单声道
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28); // 字节率 = sampleRate * 1 * 1
  header.writeUInt16LE(1, 32); // 块对齐
  header.writeUInt16LE(8, 34); // 位深
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(numSamples, 40);
  return Buffer.concat([header, data]);
}

function startFixtureServer() {
  const wav = buildWav(120);
  const files = {
    '/player.html': { type: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(FIXTURE_DIR, 'player.html')) },
    '/player.js': { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(FIXTURE_DIR, 'player.js')) },
    '/media.wav': { type: 'audio/wav', body: wav }
  };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const entry = files[pathname];
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const range = req.headers.range;
    if (range && pathname === '/media.wav') {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      const start = match && match[1] ? Number(match[1]) : 0;
      const end = match && match[2] ? Number(match[2]) : entry.body.length - 1;
      const chunk = entry.body.subarray(start, Math.min(end + 1, entry.body.length));
      res.writeHead(206, {
        'content-type': entry.type,
        'content-length': String(chunk.length),
        'content-range': `bytes ${start}-${start + chunk.length - 1}/${entry.body.length}`,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store'
      });
      res.end(chunk);
      return;
    }
    res.writeHead(200, {
      'content-type': entry.type,
      'content-length': String(entry.body.length),
      'accept-ranges': 'bytes',
      'cache-control': 'no-store'
    });
    res.end(entry.body);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        playerUrl: (peer) => `http://127.0.0.1:${port}/player.html?peer=${encodeURIComponent(peer)}`,
        close: () => new Promise((done) => server.close(() => done()))
      });
    });
  });
}

module.exports = { startFixtureServer, buildWav };
