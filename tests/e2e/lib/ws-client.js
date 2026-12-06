'use strict';

/**
 * SyncPulse v3 协议的最小客户端（仅用于 E2E / 协议回归测试）。
 * 契约见 docs/PROTOCOL.md；同步数学复用 extension/lib/syncmath.js。
 */

const path = require('path');
const crypto = require('crypto');

function resolveWs() {
  const candidates = [
    'ws',
    path.join(__dirname, '..', '..', '..', 'server', 'node_modules', 'ws'),
    path.join(__dirname, '..', '..', '..', 'node_modules', 'ws')
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      /* try next */
    }
  }
  throw new Error('找不到 ws 模块：请先执行 `npm --prefix server install`');
}

const WebSocket = resolveWs();
const Sync = require(path.join(__dirname, '..', '..', '..', 'extension', 'lib', 'syncmath.js'));

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (value) => Buffer.from(String(value), 'base64url');

function deriveKey(passcode, salt, iterations) {
  return crypto.pbkdf2Sync(String(passcode), unb64u(salt), Number(iterations), 32, 'sha256');
}

function makeProof(key, nonce, roomId) {
  return b64u(crypto.createHmac('sha256', key).update(`${nonce}|${roomId}`, 'utf8').digest());
}

/** ROOM_STATE / JOINED 的状态体（兼容 state 嵌套与扁平两种写法）。 */
function stateOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.state && typeof msg.state === 'object') return msg.state;
  if (msg.roomState && typeof msg.roomState === 'object') {
    return msg.roomState.state && typeof msg.roomState.state === 'object' ? msg.roomState.state : msg.roomState;
  }
  return null;
}

class Client {
  constructor(url, name) {
    this.url = url;
    this.name = name;
    this.ws = null;
    this.inbox = [];
    this.waiters = [];
    this.closeInfo = null;
    this.peerId = null;
    this.ticket = null;
    this.errors = [];
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`WebSocket 连接超时：${this.url}`));
      }, timeoutMs);

      const ws = new WebSocket(this.url, { handshakeTimeout: timeoutMs });
      this.ws = ws;

      ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this);
      });
      ws.on('message', (raw) => this._onMessage(raw));
      ws.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`WebSocket 错误：${err.message}`));
      });
      ws.on('close', (code, reasonBuf) => {
        this.closeInfo = { code, reason: Buffer.from(reasonBuf || '').toString('utf8') };
        this._flush();
      });
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      msg = { type: '__UNPARSEABLE__', raw: String(raw).slice(0, 200) };
    }
    if (msg && msg.type === 'ERROR') this.errors.push(msg);
    this.inbox.push(msg);
    this._flush();
  }

  _flush() {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.waiters[i];
      const index = this.inbox.findIndex(waiter.pred);
      if (index >= 0) {
        const [msg] = this.inbox.splice(index, 1);
        this.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else if (this.closeInfo) {
        this.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`连接已关闭（code=${this.closeInfo.code}）：${waiter.label}`));
      }
    }
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  sendRaw(text) {
    this.ws.send(text);
  }

  /** 等待第一条满足条件的消息（先消费已缓冲的消息）。 */
  next(pred, label = 'message', timeoutMs = 8000) {
    const index = this.inbox.findIndex(pred);
    if (index >= 0) {
      const [msg] = this.inbox.splice(index, 1);
      return Promise.resolve(msg);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        label,
        resolve,
        reject,
        timer: setTimeout(() => {
          const pos = this.waiters.indexOf(waiter);
          if (pos >= 0) this.waiters.splice(pos, 1);
          reject(new Error(`等待 ${label} 超时（${timeoutMs}ms），已收到：${this.inbox.map((m) => m.type).join(',') || '无'}`));
        }, timeoutMs)
      };
      this.waiters.push(waiter);
    });
  }

  nextType(type, timeoutMs) {
    return this.next((m) => m.type === type, type, timeoutMs);
  }

  waitClose(timeoutMs = 8000) {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待连接关闭超时')), timeoutMs);
      const check = () => {
        if (this.closeInfo) {
          clearTimeout(timer);
          resolve(this.closeInfo);
        } else {
          setTimeout(check, 50);
        }
      };
      check();
    });
  }

  /** HELLO → AUTH_REQUEST → CHALLENGE → AUTH → JOINED（或 ticket 重连）。 */
  async handshake(roomId, passcode, options = {}) {
    this.send({ type: 'HELLO', v: 3, client: 'syncpulse-e2e/2.2.0', name: this.name });
    const helloOk = await this.nextType('HELLO_OK');
    this.helloOk = helloOk;

    if (options.ticket) {
      this.send({ type: 'AUTH', roomId, name: this.name, ticket: options.ticket });
    } else {
      this.send({ type: 'AUTH_REQUEST', roomId });
      const challenge = await this.next((m) => m.type === 'CHALLENGE' || m.type === 'ERROR', 'CHALLENGE');
      if (challenge.type === 'ERROR') return { ok: false, error: challenge, helloOk };
      this.challenge = challenge;
      const key = deriveKey(passcode, challenge.salt, challenge.iterations);
      const auth = {
        type: 'AUTH',
        roomId,
        name: this.name,
        nonce: challenge.nonce,
        proof: makeProof(key, challenge.nonce, roomId)
      };
      if (challenge.mode === 'create') auth.verifier = b64u(key);
      this.send(auth);
    }

    const joined = await this.next((m) => m.type === 'JOINED' || m.type === 'ERROR', 'JOINED');
    if (joined.type === 'ERROR') return { ok: false, error: joined, helloOk };
    this.peerId = joined.peerId;
    this.ticket = joined.ticket;
    this.roomState = stateOf(joined);
    return { ok: true, joined, helloOk, state: this.roomState };
  }

  async ping(timeoutMs = 5000) {
    const t0 = Date.now();
    this.send({ type: 'PING', t0 });
    const pong = await this.next((m) => m.type === 'PONG' && m.t0 === t0, 'PONG', timeoutMs);
    const t3 = Date.now();
    const { offsetMs, rttMs } = Sync.estimateOffset([{ t0, t1: pong.t1, t2: pong.t2, t3 }]);
    return { offsetMs, rttMs, pong };
  }

  action(op, videoTime, extra = {}) {
    this.send({ type: 'ACTION', op, videoTime, rate: extra.rate ?? 1, url: extra.url ?? '', title: extra.title ?? '', clientSeq: extra.clientSeq ?? 1 });
  }

  bufferState(isBuffering, currentTime, reason = 'buffer') {
    this.send({ type: 'BUFFER_STATE', isBuffering, currentTime, reason });
  }

  async nextState(timeoutMs = 8000) {
    const msg = await this.next((m) => m.type === 'ROOM_STATE', 'ROOM_STATE', timeoutMs);
    this.roomState = stateOf(msg);
    return { msg, state: this.roomState };
  }

  /** 丢弃 inbox 中陈旧的 ROOM_STATE（加入/离开广播），保留最新状态用于 seq 跟踪。 */
  drainRoomStates() {
    let last = null;
    this.inbox = this.inbox.filter((m) => {
      if (m && m.type === 'ROOM_STATE') { last = m; return false; }
      return true;
    });
    if (last) this.roomState = stateOf(last);
    return this.roomState;
  }

  /** 消费 ROOM_STATE 直到谓词成立（跳过迟到的加入/离开等陈旧广播）。 */
  async nextStateWhere(pred, label, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`等待 ROOM_STATE(${label}) 超时`);
      const msg = await this.next((m) => m.type === 'ROOM_STATE', `ROOM_STATE(${label})`, remaining);
      this.roomState = stateOf(msg);
      if (pred(this.roomState, msg)) return { msg, state: this.roomState };
    }
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

module.exports = { Client, stateOf, deriveKey, makeProof, b64u, unb64u, Sync };
