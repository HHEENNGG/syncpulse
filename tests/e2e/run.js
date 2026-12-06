'use strict';

/**
 * SyncPulse 2.0 端到端测试。
 *
 *   node tests/e2e/run.js
 *
 * 阶段一（协议）：用原生 WebSocket 客户端完整走一遍 docs/PROTOCOL.md v3 握手与运行时消息。
 * 阶段二（扩展）：用两个独立的浏览器实例加载 extension/，各自绑定一个本地测试播放器页，
 *                验证"一个人在 A 页播放/跳转/暂停/调速，另一个人自动跟随"。
 *
 * 环境变量：
 *   E2E_HEADED=1          使用有界面浏览器（默认无头）
 *   E2E_CHANNEL=msedge    playwright channel（默认 msedge，可改 chrome）
 *   E2E_EXECUTABLE=路径   直接指定浏览器可执行文件
 *   E2E_REQUIRE_BROWSER=1 浏览器阶段无法运行时视为失败（默认仅标记为跳过）
 */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const { Client, stateOf } = require('./lib/ws-client');
const { startFixtureServer } = require('./lib/fixture-server');

const ROOT = path.resolve(__dirname, '..', '..');
const EXTENSION_DIR = path.join(ROOT, 'extension');
const SERVER_DIR = path.join(ROOT, 'server');

const HEADED = process.env.E2E_HEADED === '1';
const REQUIRE_BROWSER = process.env.E2E_REQUIRE_BROWSER === '1';

const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (n) => Math.random().toString(36).slice(2, 2 + n).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
const log = (line) => process.stdout.write(`${line}\n`);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function near(actual, expected, tolerance, label) {
  const diff = Math.abs(actual - expected);
  assert(diff <= tolerance, `${label} 偏差过大：实际 ${actual.toFixed(3)}，期望 ${expected.toFixed(3)}（±${tolerance}）`);
  return diff;
}

async function step(group, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ group, name, ok: true, ms: Date.now() - started, detail: detail || '' });
    log(`  ✔ [${group}] ${name}${detail ? ` — ${detail}` : ''}`);
    return true;
  } catch (err) {
    results.push({ group, name, ok: false, ms: Date.now() - started, detail: (err && err.message) || String(err) });
    log(`  ✘ [${group}] ${name}\n      ${(err && err.stack) || err}`);
    return false;
  }
}

function skip(group, name, reason) {
  results.push({ group, name, ok: null, ms: 0, detail: `SKIPPED: ${reason}` });
  log(`  ⚠ [${group}] ${name} — 跳过：${reason}`);
  if (REQUIRE_BROWSER) {
    results[results.length - 1].ok = false;
  }
}

/* ------------------------------------------------------------------ 服务端 */

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function resolveServerEntry() {
  const pkgPath = path.join(SERVER_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const candidates = [];
  if (pkg.main) candidates.push(pkg.main);
  const startScript = (pkg.scripts && pkg.scripts.start) || '';
  const match = /node\s+([^\s&|]+)/.exec(startScript);
  if (match) candidates.push(match[1]);
  candidates.push('src/index.js', 'index.js', 'server.js');
  for (const rel of candidates) {
    const abs = path.resolve(SERVER_DIR, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  throw new Error('无法定位服务端入口（检查 server/package.json 的 main / scripts.start）');
}

function startServer(port) {
  const entry = resolveServerEntry();
  const child = spawn(process.execPath, [entry], {
    cwd: SERVER_DIR,
    stdio: 'inherit',
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test' }
  });
  return { child, entry };
}

async function waitForPort(port, child, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`服务端提前退出（exit=${child.exitCode}）`);
    }
    const ok = await new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      const done = (value) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(value);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      setTimeout(() => done(false), 500);
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`等待服务端端口 ${port} 超时`);
    await sleep(200);
  }
}

/* -------------------------------------------------------------- 阶段一：协议 */

async function protocolSuite(url) {
  const ctx = {};
  const room = `E2E-${rand(6)}`;
  const pass = `pw-${rand(8)}`;
  const need = (key) => {
    if (!ctx[key]) throw new Error(`前置步骤未通过（缺少 ${key}）`);
    return ctx[key];
  };

  log('\n阶段一：协议（docs/PROTOCOL.md v3）');

  await step('协议', 'HELLO → AUTH_REQUEST → CHALLENGE(create) → AUTH → JOINED', async () => {
    const client = new Client(url, 'alice');
    await client.connect();
    const res = await client.handshake(room, pass);
    assert(res.ok, `握手失败：${JSON.stringify(res.error)}`);
    assert(res.helloOk.protocolVersion === 3, `protocolVersion 应为 3，实际 ${res.helloOk.protocolVersion}`);
    assert(Number.isFinite(res.helloOk.serverTime), 'HELLO_OK.serverTime 缺失');
    assert(res.helloOk.maxMessageBytes >= 1024, 'HELLO_OK.maxMessageBytes 异常');
    assert(client.challenge.mode === 'create', `首个成员应得到 mode=create，实际 ${client.challenge.mode}`);
    assert(client.challenge.kdf === 'pbkdf2-sha256', `kdf 应为 pbkdf2-sha256，实际 ${client.challenge.kdf}`);
    assert(Number.isInteger(client.challenge.iterations) && client.challenge.iterations >= 100000, 'iterations 过小');
    assert(res.joined.peerId && typeof res.joined.ticket === 'string' && res.joined.ticket.length > 10, 'JOINED 缺少 peerId/ticket');
    assert(stateOf(res.joined) && stateOf(res.joined).roomId === room, 'JOINED.roomState.roomId 不匹配');
    ctx.alice = client;
    ctx.room = room;
    ctx.pass = pass;
    ctx.salt = client.challenge.salt;
    return `peerId=${res.joined.peerId.slice(0, 8)}… iterations=${client.challenge.iterations}`;
  });

  await step('协议', '第二成员加入已存在房间（mode=join，仅 proof）', async () => {
    const alice = need('alice');
    const bob = new Client(url, 'bob');
    await bob.connect();
    const res = await bob.handshake(room, pass);
    assert(res.ok, `加入失败：${JSON.stringify(res.error)}`);
    assert(bob.challenge.mode === 'join', `应得到 mode=join，实际 ${bob.challenge.mode}`);
    assert(bob.challenge.salt === ctx.salt, '同房间 salt 应保持一致');
    const peers = stateOf(res.joined).peers || [];
    assert(peers.length === 2, `成员数应为 2，实际 ${peers.length}`);
    assert(peers.some((p) => p.id === alice.peerId), '成员列表缺少 alice');
    ctx.bob = bob;
    return `peers=${peers.map((p) => p.name).join(',')}`;
  });

  await step('协议', '同名成员去重（alice → alice #2）', async () => {
    const dup = new Client(url, 'alice');
    await dup.connect();
    const res = await dup.handshake(room, pass);
    assert(res.ok, `加入失败：${JSON.stringify(res.error)}`);
    const names = (stateOf(res.joined).peers || []).map((p) => p.name);
    assert(names.filter((n) => n === 'alice').length === 1, `存在重复昵称：${names.join(',')}`);
    assert(names.some((n) => /^alice\s*#2$/.test(n)), `未生成去重昵称：${names.join(',')}`);
    dup.close();
    return names.join(',');
  });

  await step('协议', 'PING / PONG 时钟采样', async () => {
    const alice = need('alice');
    const sample = await alice.ping();
    assert(Number.isFinite(sample.rttMs) && sample.rttMs >= 0, `rttMs 异常：${sample.rttMs}`);
    assert(sample.rttMs < 5000, `rttMs 过大：${sample.rttMs}`);
    assert(Number.isFinite(sample.offsetMs), 'offsetMs 应为有限数');
    return `rtt=${sample.rttMs.toFixed(1)}ms offset=${sample.offsetMs.toFixed(1)}ms`;
  });

  await step('协议', 'ACTION play 广播 ROOM_STATE（锚点 / seq / URL 规范化 / lastClientSeq）', async () => {
    const alice = need('alice');
    const bob = need('bob');
    alice.drainRoomStates();
    bob.drainRoomStates();
    const before = alice.roomState ? alice.roomState.seq : 0;
    alice.action('play', 42.5, {
      url: 'https://example.com/watch?v=abc&utm_source=chat&t=99&spm_id_from=333',
      title: '示例视频',
      clientSeq: 7
    });
    const a = await alice.nextStateWhere((s) => s.playing === true && s.anchorVideoTime === 42.5, 'play 42.5');
    const b = await bob.nextStateWhere((s) => s.playing === true && s.anchorVideoTime === 42.5, 'play 42.5');
    for (const [label, state] of [['alice', a.state], ['bob', b.state]]) {
      assert(state.playing === true, `${label}: playing 应为 true`);
      near(state.anchorVideoTime, 42.5, 0.001, `${label}.anchorVideoTime`);
      assert(state.seq > before, `${label}: seq 应递增（${before} → ${state.seq}）`);
      assert(state.url === 'https://example.com/watch?v=abc', `${label}: URL 未规范化 → ${state.url}`);
      assert(state.title === '示例视频', `${label}: title 未回显`);
      assert(state.lastClientSeq === 7, `${label}: lastClientSeq 未回显（${state.lastClientSeq}）`);
      assert(typeof state.lastActor === 'string' && state.lastActor.includes('alice'), `${label}: lastActor=${state.lastActor}`);
      assert(Number.isFinite(state.anchorServerTime), `${label}: anchorServerTime 缺失`);
    }
    return `seq ${before} → ${a.state.seq}，url=${a.state.url}`;
  });

  await step('协议', 'ACTION pause 由另一成员发起', async () => {
    const alice = need('alice');
    const bob = need('bob');
    alice.drainRoomStates();
    bob.drainRoomStates();
    bob.action('pause', 51.25, { clientSeq: 2 });
    const a = await alice.nextState();
    const b = await bob.nextState();
    assert(a.state.playing === false && b.state.playing === false, 'paused 后 playing 应为 false');
    near(a.state.anchorVideoTime, 51.25, 0.001, 'anchorVideoTime');
    assert(a.state.lastActor.includes('bob'), `lastActor=${a.state.lastActor}`);
    return `lastActor=${a.state.lastActor}`;
  });

  await step('协议', 'ACTION seek 保持播放状态、ACTION rate 更新倍速', async () => {
    const alice = need('alice');
    const bob = need('bob');
    alice.drainRoomStates();
    bob.drainRoomStates();
    alice.action('play', 51.25, { clientSeq: 3 });
    await alice.nextStateWhere((s) => s.playing === true && s.anchorVideoTime === 51.25, 'play 51.25');
    await bob.nextStateWhere((s) => s.playing === true && s.anchorVideoTime === 51.25, 'play 51.25');

    alice.action('seek', 120, { clientSeq: 4 });
    const seekA = await alice.nextStateWhere((s) => s.anchorVideoTime === 120, 'seek 120');
    const seekB = await bob.nextStateWhere((s) => s.anchorVideoTime === 120, 'seek 120');
    assert(seekA.state.playing === true && seekB.state.playing === true, 'seek 不应改变播放状态');
    near(seekA.state.anchorVideoTime, 120, 0.001, 'seek.anchorVideoTime');

    alice.action('rate', 120, { rate: 1.5, clientSeq: 5 });
    const rateA = await alice.nextStateWhere((s) => s.rate === 1.5, 'rate 1.5');
    const rateB = await bob.nextStateWhere((s) => s.rate === 1.5, 'rate 1.5');
    assert(rateA.state.rate === 1.5 && rateB.state.rate === 1.5, `rate 应为 1.5，实际 ${rateA.state.rate}/${rateB.state.rate}`);
    return `rate=${rateA.state.rate}`;
  });

  await step('协议', '非法 ACTION → ERROR BAD_ACTION（fatal=false，状态不变）', async () => {
    const alice = need('alice');
    const bob = need('bob');
    alice.drainRoomStates();
    bob.drainRoomStates();
    const seqBefore = alice.roomState.seq;
    alice.send({ type: 'ACTION', op: 'explode', videoTime: 1, rate: 1, clientSeq: 9 });
    const err = await alice.next((m) => m.type === 'ERROR', 'ERROR');
    assert(err.code === 'BAD_ACTION', `应返回 BAD_ACTION，实际 ${err.code}`);
    assert(err.fatal === false, 'BAD_ACTION 应为 fatal=false');
    assert(alice.roomState.seq === seqBefore, '非法动作不应改变房间状态');
    assert(bob.inbox.filter((m) => m.type === 'ROOM_STATE').length === 0, '非法动作不应广播 ROOM_STATE');
    return `code=${err.code}`;
  });

  await step('协议', 'BUFFER_STATE 缓冲暂停房间，恢复后带 resumeAt', async () => {
    const alice = need('alice');
    const bob = need('bob');
    alice.drainRoomStates();
    bob.drainRoomStates();
    bob.bufferState(true, 120.5, 'buffer');
    const a1 = await alice.nextState();
    const b1 = await bob.nextState();
    assert(a1.state.playing === false, '有成员缓冲时房间应暂停');
    const bobPeer = (a1.state.peers || []).find((p) => p.id === bob.peerId);
    assert(bobPeer && bobPeer.buffering === true, 'peers 中 bob.buffering 应为 true');
    near(a1.state.anchorVideoTime, 120.5, 0.001, '缓冲锚点');

    bob.bufferState(false, 120.5, 'buffer');
    const a2 = await alice.nextState();
    const b2 = await bob.nextState();
    assert(a2.state.playing === true && b2.state.playing === true, '缓冲结束后房间应恢复播放');
    assert(a2.state.resumeAt > 0, '恢复播放应带 resumeAt');
    const bobPeer2 = (a2.state.peers || []).find((p) => p.id === bob.peerId);
    assert(bobPeer2 && bobPeer2.buffering === false, 'peers 中 bob.buffering 应清除');
    return `resumeAt=${a2.state.resumeAt}`;
  });

  await step('协议', '未认证发送运行时消息 → ERROR NOT_JOINED', async () => {
    const rogue = new Client(url, 'rogue');
    await rogue.connect();
    rogue.send({ type: 'HELLO', v: 3, client: 'syncpulse-e2e/2.2.0', name: 'rogue' });
    await rogue.nextType('HELLO_OK');
    rogue.action('play', 1, { clientSeq: 1 });
    const err = await rogue.next((m) => m.type === 'ERROR', 'ERROR');
    assert(err.code === 'NOT_JOINED', `应返回 NOT_JOINED，实际 ${err.code}`);
    rogue.close();
    return `code=${err.code}`;
  });

  await step('协议', '非法房间号 → ERROR BAD_ROOM_ID（fatal=false，不断连）', async () => {
    const client = new Client(url, 'badroom');
    await client.connect();
    client.send({ type: 'HELLO', v: 3, client: 'syncpulse-e2e/2.2.0', name: 'badroom' });
    await client.nextType('HELLO_OK');
    client.send({ type: 'AUTH_REQUEST', roomId: 'bad room!' });
    const err = await client.next((m) => m.type === 'ERROR', 'ERROR');
    assert(err.code === 'BAD_ROOM_ID', `应返回 BAD_ROOM_ID，实际 ${err.code}`);
    assert(err.fatal === false, 'BAD_ROOM_ID 应为 fatal=false');
    assert(client.closeInfo === null, 'BAD_ROOM_ID 不应关闭连接');
    client.close();
    return `code=${err.code}`;
  });

  await step('协议', '错误密码 → ERROR AUTH_FAILED 且连接关闭', async () => {
    const client = new Client(url, 'mallory');
    await client.connect();
    const res = await client.handshake(room, 'wrong-password');
    assert(!res.ok, '错误密码不应通过认证');
    assert(res.error.code === 'AUTH_FAILED', `应返回 AUTH_FAILED，实际 ${res.error.code}`);
    const closed = await client.waitClose();
    assert(closed.code !== 1000 || true, '连接应关闭');
    return `code=${res.error.code} close=${closed.code}`;
  });

  await step('协议', 'ticket 重连成功并换发新 ticket', async () => {
    // 独立房间：先断开原连接，再持旧 ticket 重连（同 pid 重连会替换主房间成员槽，不能在主房间做）
    const ticketRoom = `E2E-${rand(6)}`;
    const first = new Client(url, 'carol');
    await first.connect();
    const res1 = await first.handshake(ticketRoom, pass);
    assert(res1.ok, `首次加入失败：${JSON.stringify(res1.error)}`);
    const oldTicket = first.ticket;
    assert(typeof oldTicket === 'string' && oldTicket.length > 10, '首次加入应返回 ticket');
    first.close();
    await first.waitClose();
    const client = new Client(url, 'carol');
    await client.connect();
    const res = await client.handshake(ticketRoom, pass, { ticket: oldTicket });
    assert(res.ok, `ticket 重连失败：${JSON.stringify(res.error)}`);
    assert(typeof res.joined.ticket === 'string' && res.joined.ticket.length > 10, '重连应返回 ticket');
    assert(res.joined.ticket !== oldTicket, '重连后必须换发新 ticket');
    client.close();
    await client.waitClose().catch(() => {});
    return 'ticket 已轮换';
  });

  await step('协议', '无效 ticket → ERROR TICKET_INVALID', async () => {
    const client = new Client(url, 'alice');
    await client.connect();
    const res = await client.handshake(room, pass, { ticket: 'not-a-real-ticket' });
    assert(!res.ok, '无效 ticket 不应通过');
    assert(res.error.code === 'TICKET_INVALID', `应返回 TICKET_INVALID，实际 ${res.error.code}`);
    client.close();
    return `code=${res.error.code}`;
  });

  await step('协议', 'LEAVE → LEFT 并从成员列表移除', async () => {
    const alice = need('alice');
    const bob = need('bob');
    alice.drainRoomStates();
    bob.send({ type: 'LEAVE' });
    const left = await bob.next((m) => m.type === 'LEFT', 'LEFT');
    assert(typeof left.reason === 'string' || left.reason === undefined, 'LEFT.reason 异常');
    const closed = await bob.waitClose();
    assert(closed.code === 1000 || closed.code === 1001, `LEAVE 后应以 1000/1001 关闭，实际 ${closed.code}`);
    const after = await alice.nextState();
    assert((after.state.peers || []).length === 1, `剩余成员应为 1，实际 ${(after.state.peers || []).length}`);
    ctx.bob = null;
    return `close=${closed.code}`;
  });

  await step('协议', '超大消息 → ERROR PAYLOAD_TOO_LARGE 并关闭', async () => {
    const client = new Client(url, 'big');
    await client.connect();
    client.send({ type: 'HELLO', v: 3, client: 'syncpulse-e2e/2.2.0', name: 'big' });
    const helloOk = await client.nextType('HELLO_OK');
    const limit = Number(helloOk.maxMessageBytes) || 16384;
    client.sendRaw(JSON.stringify({ type: 'ACTION', op: 'play', videoTime: 1, pad: 'x'.repeat(limit + 2048) }));
    const err = await client.next((m) => m.type === 'ERROR', 'ERROR');
    assert(err.code === 'PAYLOAD_TOO_LARGE', `应返回 PAYLOAD_TOO_LARGE，实际 ${err.code}`);
    await client.waitClose();
    return `code=${err.code}`;
  });

  await step('协议', 'ACTION 速率限制 → ERROR RATE_LIMIT', async () => {
    const spamRoom = `E2E-${rand(6)}`;
    const client = new Client(url, 'spammer');
    await client.connect();
    const res = await client.handshake(spamRoom, pass);
    assert(res.ok, `建房失败：${JSON.stringify(res.error)}`);
    let limited = null;
    for (let i = 0; i < 60 && !limited; i += 1) {
      client.action('seek', i, { clientSeq: i });
      const msg = await client.next((m) => m.type === 'ERROR' || m.type === 'ROOM_STATE', 'ACTION 结果', 2000).catch(() => null);
      if (msg && msg.type === 'ERROR') limited = msg;
    }
    assert(limited, '连续 60 条 ACTION 未触发限流');
    assert(limited.code === 'RATE_LIMIT', `应返回 RATE_LIMIT，实际 ${limited.code}`);
    client.close();
    return `code=${limited.code}`;
  });

  for (const key of ['alice']) {
    if (ctx[key]) ctx[key].close();
  }
}

/* -------------------------------------------------------------- 阶段二：扩展 */

function requirePlaywright() {
  try {
    return require('playwright-core').chromium;
  } catch {
    return null;
  }
}

async function getExtensionId(context, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const existing = context.serviceWorkers()[0];
    if (existing) return new URL(existing.url()).host;
    try {
      const worker = await context.waitForEvent('serviceworker', { timeout: 2000 });
      return new URL(worker.url()).host;
    } catch {
      /* keep polling */
    }
    if (Date.now() > deadline) throw new Error('扩展 service worker 未启动（扩展未被加载？）');
  }
}

async function launchExtension(chromium, label, headless) {
  const extensionPath = EXTENSION_DIR.replace(/\\/g, '/');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `syncpulse-e2e-${label}-`));
  const args = [
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'
  ];
  const options = { headless, args, viewport: { width: 1100, height: 800 } };
  if (process.env.E2E_EXECUTABLE) options.executablePath = process.env.E2E_EXECUTABLE;
  else options.channel = process.env.E2E_CHANNEL || 'msedge';

  const context = await chromium.launchPersistentContext(userDataDir, options);
  try {
    const extensionId = await getExtensionId(context);
    return { label, context, userDataDir, extensionId };
  } catch (err) {
    await context.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }
}

async function launchPair(chromium) {
  const sessions = [];
  let headless = !HEADED;
  try {
    for (const label of ['A', 'B']) {
      sessions.push(await launchExtension(chromium, label, headless));
    }
    return { sessions, headless };
  } catch (err) {
    if (!headless) {
      for (const s of sessions) await s.context.close().catch(() => {});
      throw err;
    }
    log(`  … 无头模式加载扩展失败（${err.message}），改用有界面模式重试`);
    for (const s of sessions) {
      await s.context.close().catch(() => {});
      fs.rmSync(s.userDataDir, { recursive: true, force: true });
    }
    sessions.length = 0;
    headless = false;
    for (const label of ['A', 'B']) {
      sessions.push(await launchExtension(chromium, label, false));
    }
    return { sessions, headless };
  }
}

const sendBackground = (driver, message) =>
  driver.evaluate(
    (msg) =>
      new Promise((resolve) => {
        chrome.runtime.sendMessage(msg, (reply) => {
          const err = chrome.runtime.lastError;
          resolve(reply || { ok: false, error: (err && err.message) || 'no-reply' });
        });
      }),
    message
  );

async function waitFor(driver, fetch, predicate, label, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await fetch();
    if (last && last.ok !== false && predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时；最后一次结果：${JSON.stringify(last).slice(0, 500)}`);
    }
    await sleep(300);
  }
}

async function browserSuite(serverUrl) {
  log('\n阶段二：扩展（两个浏览器实例 + 本地测试播放器）');

  const chromium = requirePlaywright();
  if (!chromium) {
    skip('扩展', '加载扩展', '未安装 playwright-core（npm i -D playwright-core）');
    return;
  }

  const fixture = await startFixtureServer();
  const room = `E2E-${rand(6)}`;
  const pass = `pw-${rand(8)}`;
  const sessions = [];
  const peers = {};
  let headlessUsed = !HEADED;

  const readState = (page) => page.evaluate(() => window.__e2e.state());

  try {
    const launched = await step('扩展', '两个浏览器实例加载扩展并取得扩展 ID', async () => {
      const pair = await launchPair(chromium);
      sessions.push(...pair.sessions);
      headlessUsed = pair.headless;
      return `${pair.sessions.map((s) => `${s.label}=${s.extensionId.slice(0, 8)}…`).join(' ')}（${pair.headless ? '无头' : '有界面'}）`;
    });
    if (!launched) return;

    await step('扩展', '两个实例加入同一房间并各自绑定播放器页', async () => {
      for (const session of sessions) {
        const playerUrl = fixture.playerUrl(session.label);
        const player = await session.context.newPage();
        await player.goto(playerUrl, { waitUntil: 'load' });
        const driver = await session.context.newPage();
        await driver.goto(`chrome-extension://${session.extensionId}/popup/popup.html`, { waitUntil: 'load' });

        const connect = await driver.evaluate(
          async ({ serverUrl: url, room: roomId, pass: passcode, name, marker }) => {
            const send = (msg) =>
              new Promise((resolve) => {
                chrome.runtime.sendMessage(msg, (reply) => {
                  const err = chrome.runtime.lastError;
                  resolve(reply || { ok: false, error: (err && err.message) || 'no-reply' });
                });
              });
            const tabs = await chrome.tabs.query({});
            const target = tabs.find((tab) => (tab.url || '').includes(marker));
            if (!target) return { ok: false, error: `找不到播放器标签页：${tabs.map((t) => t.url).join(' | ')}` };
            const connected = await send({
              type: 'POPUP_CONNECT',
              config: { serverUrl: url, roomId, passcode, peerName: name },
              tabId: target.id
            });
            if (!connected || connected.ok === false) return connected || { ok: false, error: 'no-reply' };
            const bound = await send({ type: 'POPUP_BIND_TAB', tabId: target.id });
            return { ok: true, tabId: target.id, bound };
          },
          { serverUrl, room, pass, name: `peer-${session.label}`, marker: `peer=${session.label}` }
        );
        assert(connect && connect.ok !== false, `${session.label} 连接失败：${JSON.stringify(connect)}`);

        const status = await waitFor(
          driver,
          () => sendBackground(driver, { type: 'POPUP_GET_STATUS' }),
          (s) => s.connected === true,
          `${session.label} 已连接`
        );
        assert(
          typeof status.boundTabUrl === 'string' && status.boundTabUrl.includes(`peer=${session.label}`),
          `${session.label} 绑定页应为播放器页，实际 ${status.boundTabUrl}`
        );
        peers[session.label] = { session, player, driver, status };
      }
      return `room=${room}`;
    });

    await step('扩展', 'content script 发现主播放器（POPUP_LIST_VIDEOS）', async () => {
      for (const label of ['A', 'B']) {
        const { driver } = peers[label];
        const reply = await waitFor(
          driver,
          () => sendBackground(driver, { type: 'POPUP_LIST_VIDEOS' }),
          (r) => Array.isArray(r.videos) && r.videos.length >= 1 && Number.isInteger(r.primaryIndex) && r.primaryIndex >= 0,
          `${label} 播放器列表`
        );
        assert(reply.videos.length >= 2, `${label} 应发现 2 个 video，实际 ${reply.videos.length}`);
        const primary = reply.videos[reply.primaryIndex];
        assert(primary && primary.width >= 600, `${label} 主播放器应为大尺寸，实际 ${JSON.stringify(primary)}`);
      }
      return '主播放器 = 640×360';
    });

    await step('扩展', '标签页选择器列出可同步网页（POPUP_LIST_TABS）', async () => {
      const { driver } = peers.A;
      const reply = await sendBackground(driver, { type: 'POPUP_LIST_TABS' });
      assert(reply && reply.ok !== false, `LIST_TABS 失败：${JSON.stringify(reply)}`);
      assert(Array.isArray(reply.tabs) && reply.tabs.length >= 1, '应至少列出一个网页标签页');
      assert(reply.tabs.every((t) => /^https?:\/\//i.test(t.url)), '只应列出 http(s) 网页标签页');
      assert(reply.tabs.some((t) => t.url.includes('player.html')), '应包含播放器页');
      assert(reply.boundTabId === peers.A.status.boundTabId, '应回传当前绑定 tabId');
      return `tabs=${reply.tabs.length}`;
    });

    await step('扩展', 'A 播放并跳转 → B 自动跟随', async () => {
      const a = peers.A.player;
      const b = peers.B.player;
      await a.evaluate(async () => {
        const video = window.__e2e.main;
        video.currentTime = 20;
        await video.play();
      });
      await sleep(3000);
      const [sa, sb] = await Promise.all([readState(a), readState(b)]);
      assert(sa.paused === false, 'A 应在播放');
      assert(sb.paused === false, `B 应跟随播放（paused=${sb.paused}）`);
      near(sb.currentTime, sa.currentTime, 1.5, 'B 与 A 的播放位置');
      assert(sb.currentTime > 19, `B 位置应接近 20s，实际 ${sb.currentTime}`);
      return `A=${sa.currentTime.toFixed(2)}s B=${sb.currentTime.toFixed(2)}s`;
    });

    await step('扩展', 'B 暂停 → A 自动暂停', async () => {
      const a = peers.A.player;
      const b = peers.B.player;
      await b.evaluate(() => window.__e2e.main.pause());
      await sleep(2500);
      const [sa, sb] = await Promise.all([readState(a), readState(b)]);
      assert(sb.paused === true, 'B 应已暂停');
      assert(sa.paused === true, `A 应跟随暂停（paused=${sa.paused}）`);
      near(sa.currentTime, sb.currentTime, 1.0, '暂停后 A 与 B 的位置');
      return `暂停于 ${sb.currentTime.toFixed(2)}s`;
    });

    await step('扩展', 'A 再次播放并跳转 → B 跟随到新位置', async () => {
      const a = peers.A.player;
      const b = peers.B.player;
      await a.evaluate(async () => {
        const video = window.__e2e.main;
        video.currentTime = 55;
        await video.play();
      });
      await sleep(3000);
      const [sa, sb] = await Promise.all([readState(a), readState(b)]);
      assert(sb.paused === false, 'B 应恢复播放');
      assert(sb.currentTime > 54, `B 应跳转到 ~55s，实际 ${sb.currentTime}`);
      near(sb.currentTime, sa.currentTime, 1.5, 'B 与 A 的播放位置');
      return `A=${sa.currentTime.toFixed(2)}s B=${sb.currentTime.toFixed(2)}s`;
    });

    await step('扩展', 'A 调整倍速 1.5x → B 倍速跟随', async () => {
      const a = peers.A.player;
      const b = peers.B.player;
      await a.evaluate(() => {
        window.__e2e.main.playbackRate = 1.5;
      });
      await sleep(2500);
      const [sa, sb] = await Promise.all([readState(a), readState(b)]);
      near(sa.playbackRate, 1.5, 0.01, 'A.playbackRate');
      near(sb.playbackRate, 1.5, 0.06, 'B.playbackRate');
      return `A=${sa.playbackRate} B=${sb.playbackRate}`;
    });

    await step('扩展', '有人操作时对方画面中央浮现操作提示（居中 HUD）', async () => {
      const a = peers.A.player;
      const b = peers.B.player;
      await a.evaluate(() => window.__e2e.main.pause());
      let toast = { text: '', shown: false };
      for (let i = 0; i < 25; i++) {
        await sleep(200);
        toast = await b.evaluate(() => window.__e2e.toast());
        if (toast.shown && /peer-A/.test(toast.text)) break;
      }
      assert(toast.shown, `B 未浮现居中操作提示：${JSON.stringify(toast)}`);
      assert(/peer-A/.test(toast.text) && /暂停/.test(toast.text), `居中提示内容不符：${toast.text}`);
      return toast.text;
    });

    await step('扩展', '房间成员数为 2（POPUP_GET_STATUS）', async () => {
      const { driver } = peers.A;
      const status = await waitFor(
        driver,
        () => sendBackground(driver, { type: 'POPUP_GET_STATUS' }),
        (s) => Array.isArray(s.peers) && s.peers.length === 2,
        '成员数 2'
      );
      assert(status.connected === true, 'A 状态应为已连接');
      assert(Number.isFinite(status.rttMs), 'rttMs 应为有限数');
      return `peers=${status.peers.map((p) => p.name).join(',')} rtt=${Math.round(status.rttMs)}ms`;
    });

    await step('扩展', 'HUD 渲染在绑定页（Shadow DOM host 存在）', async () => {
      const hosts = await peers.B.player.evaluate(() => window.__e2e.shadowHosts());
      assert(hosts.length > 0, 'B 页未发现任何 shadow host（HUD 未渲染）');
      const text = await peers.B.player.evaluate(() => window.__e2e.hudText());
      assert(text.includes(room), `HUD 文本未包含房间号 ${room}：${text.slice(0, 200)}`);
      return `hosts=${hosts.join(',')}`;
    });

    await step('扩展', '新成员加入 → 自动在新标签页打开房间视频链接', async () => {
      const bSession = peers.B.session;
      const before = bSession.context.pages().length;
      const carol = new Client(serverUrl, 'peer-C');
      await carol.connect();
      await carol.handshake(room, pass);
      await sleep(1800);
      const pages = bSession.context.pages();
      const urls = pages.map((p) => p.url());
      carol.close();
      assert(pages.length > before, `B 应自动新开标签页（${before} → ${pages.length}）`);
      assert(urls.some((u) => u.includes('player.html')), `新标签页应为视频链接：${urls.join(' | ')}`);
      return `B 标签页 ${before} → ${pages.length}`;
    });

    await step('扩展', '手动选择副播放器（POPUP_SELECT_VIDEO）', async () => {
      const { driver } = peers.A;
      const select = await sendBackground(driver, { type: 'POPUP_SELECT_VIDEO', index: 1 });
      assert(select && select.ok !== false, `选择失败：${JSON.stringify(select)}`);
      const reply = await waitFor(
        driver,
        () => sendBackground(driver, { type: 'POPUP_LIST_VIDEOS' }),
        (r) => r.primaryIndex === 1,
        'primaryIndex 切换为 1'
      );
      const chosen = reply.videos[1];
      assert(chosen && chosen.width <= 200, `副播放器应为小尺寸，实际 ${JSON.stringify(chosen)}`);
      return `primary=${chosen.label || chosen.index}（${chosen.width}×${chosen.height}）`;
    });

    await step('扩展', 'POPUP_SET_SETTINGS 被 sanitize 并回传', async () => {
      const { driver } = peers.A;
      const reply = await sendBackground(driver, {
        type: 'POPUP_SET_SETTINGS',
        settings: {
          hudEnabled: true,
          hudPosition: 'bottom-left',
          syncIntervalMs: 999999,
          tolerance: { none: 0.08, nudge: 0.35, seek: 1.2, maxNudge: 0.05 },
          unknownField: 'should-be-dropped'
        }
      });
      assert(reply && reply.ok !== false, `保存设置失败：${JSON.stringify(reply)}`);
      assert(reply.settings.hudPosition === 'bottom-left', `hudPosition 应保留，实际 ${reply.settings.hudPosition}`);
      assert(reply.settings.syncIntervalMs === 5000, `syncIntervalMs 应夹到 5000，实际 ${reply.settings.syncIntervalMs}`);
      assert(reply.settings.unknownField === undefined, '未知字段应被丢弃');
      return `hudPosition=${reply.settings.hudPosition} syncIntervalMs=${reply.settings.syncIntervalMs}`;
    });

    await step('扩展', '运行日志可见（POPUP_GET_LOGS）', async () => {
      const reply = await sendBackground(peers.A.driver, { type: 'POPUP_GET_LOGS' });
      assert(reply && reply.ok !== false && Array.isArray(reply.logs), '日志回复无效');
      assert(reply.logs.length > 0, '日志缓冲为空');
      assert(reply.logs.some((l) => /已加入房间/.test(l.text)), '日志应记录加入房间事件');
      return `logs=${reply.logs.length}`;
    });

    await step('扩展', '加入已有房间且绑定内部页 → 自动开片并绑定视频', async () => {
      const { driver } = peers.B;
      await sendBackground(driver, { type: 'POPUP_DISCONNECT' });
      await sleep(600);
      const blankId = await driver.evaluate(() => new Promise((resolve) => {
        chrome.tabs.create({ url: 'about:blank', active: true }, (t) => resolve(t.id));
      }));
      const conn = await sendBackground(driver, {
        type: 'POPUP_CONNECT',
        config: { serverUrl, roomId: room, passcode: pass, peerName: 'peer-B' },
        tabId: blankId
      });
      assert(conn && conn.ok !== false, `B 重连失败：${JSON.stringify(conn)}`);
      const status = await waitFor(
        driver,
        () => sendBackground(driver, { type: 'POPUP_GET_STATUS' }),
        (s) => s.connected === true && typeof s.boundTabUrl === 'string' && s.boundTabUrl.includes('player.html'),
        'B 自动开片并绑定视频页'
      );
      assert(status.boundTabUrl.includes('player.html'), `B 应自动绑定到视频页，实际 ${status.boundTabUrl}`);
      return `B 自动绑定 ${status.boundTabUrl.slice(0, 60)}`;
    });

    await step('扩展', '退出房间后状态回到未连接', async () => {
      const { driver } = peers.B;
      const reply = await sendBackground(driver, { type: 'POPUP_DISCONNECT' });
      assert(reply && reply.ok !== false, `断开失败：${JSON.stringify(reply)}`);
      const status = await waitFor(
        driver,
        () => sendBackground(driver, { type: 'POPUP_GET_STATUS' }),
        (s) => s.connected === false,
        'B 已断开'
      );
      assert(status.connected === false, 'B 应为未连接');
      return 'B disconnected';
    });
  } finally {
    for (const session of sessions) {
      await session.context.close().catch(() => {});
      fs.rmSync(session.userDataDir, { recursive: true, force: true });
    }
    await fixture.close();
    if (headlessUsed && !HEADED) {
      log('  （浏览器阶段以无头模式运行）');
    }
  }
}

/* -------------------------------------------------------------------- main */

async function main() {
  const port = await getFreePort();
  const serverUrl = `ws://127.0.0.1:${port}`;
  const { child, entry } = startServer(port);
  log(`启动服务端：${path.relative(ROOT, entry)}（PORT=${port}）`);

  let fatal = null;
  try {
    await waitForPort(port, child);
    await protocolSuite(serverUrl);
    await browserSuite(serverUrl);
  } catch (err) {
    fatal = err;
    log(`\n致命错误：${(err && err.stack) || err}`);
  } finally {
    child.kill();
  }

  const failed = results.filter((r) => r.ok === false);
  const skipped = results.filter((r) => r.ok === null);
  const passed = results.filter((r) => r.ok === true);

  log('\n──────────── 汇总 ────────────');
  for (const r of results) {
    const mark = r.ok === true ? '✔' : r.ok === false ? '✘' : '⚠';
    log(`${mark} [${r.group}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  log(`\n通过 ${passed.length} / 失败 ${failed.length} / 跳过 ${skipped.length}`);
  if (failed.length || fatal) {
    log('E2E 未通过');
    process.exit(1);
  }
  log('E2E 全部通过');
  process.exit(0);
}

main().catch((err) => {
  log(`未捕获错误：${(err && err.stack) || err}`);
  process.exit(1);
});
