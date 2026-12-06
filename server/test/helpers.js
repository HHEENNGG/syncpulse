/* Shared test helpers: offline, no network, ephemeral ports only. */
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { WebSocket } = require('ws');

const { loadConfig } = require('../src/config.js');
const { createLogger } = require('../src/logger.js');
const { createMetrics } = require('../src/metrics.js');
const { createStorage } = require('../src/storage/index.js');
const { createServer } = require('../src/server.js');

/** Small, fast limits so every §6 behaviour is reachable in a test. */
const TEST_ENV = Object.freeze({
  PORT: '0',
  HOST: '127.0.0.1',
  LOG_LEVEL: 'silent',
  LOG_FORMAT: 'json',
  STORAGE: 'memory',
  TICKET_SECRET: 'test-ticket-secret-0123456789abcdef',
  KDF_ITERATIONS: '100000',
  MAX_MESSAGE_BYTES: '16384',
  RATE_LIMIT_PER_10S: '200',
  ACTION_RATE_PER_10S: '50',
  CONN_RATE_PER_MIN: '100',
  AUTH_FAIL_LIMIT: '3',
  AUTH_FAIL_WINDOW_MS: '60000',
  MAX_PEERS: '3',
  MAX_ROOMS: '10',
  MAX_CONNECTIONS: '50',
  ROOM_TTL_MS: '300',
  CHALLENGE_TTL_MS: '5000',
  TICKET_TTL_MS: '60000',
  BUFFER_MAX_HOLD_MS: '400',
  RESUME_DELAY_MS: '50'
});

function testConfig(overrides = {}) {
  return loadConfig(Object.assign({}, TEST_ENV, overrides));
}

/** Deterministic clock for roomManager / auth unit tests. */
function createClock(start = 1700000000000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
      return value;
    },
    set(next) {
      value = next;
      return value;
    }
  };
}

// ----------------------------------------------------------------- crypto

const keyCache = new Map();

function deriveKey(passcode, salt, iterations) {
  const cacheKey = `${passcode}|${salt}|${iterations}`;
  if (!keyCache.has(cacheKey)) {
    keyCache.set(
      cacheKey,
      crypto.pbkdf2Sync(Buffer.from(String(passcode), 'utf8'), Buffer.from(salt, 'base64url'), iterations, 32, 'sha256')
    );
  }
  return keyCache.get(cacheKey);
}

function proofFor(key, nonce, roomId) {
  return crypto.createHmac('sha256', key).update(`${nonce}|${roomId}`, 'utf8').digest('base64url');
}

function verifierFor(key) {
  return Buffer.from(key).toString('base64url');
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// ----------------------------------------------------------------- client

class Client {
  constructor(url) {
    this.url = url;
    this.ws = new WebSocket(url);
    this.messages = [];
    this.waiters = [];
    this.closeInfo = null;
    this.ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch (err) {
        return;
      }
      this.messages.push(message);
      this.flushWaiters();
    });
    this.ws.on('close', (code, reason) => {
      this.closeInfo = { code, reason: reason ? reason.toString() : '' };
      this.flushWaiters();
    });
    this.ws.on('error', () => {
      /* surfaced through closeInfo / next() timeouts */
    });
  }

  ready() {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve(this);
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        this.ws.removeListener('open', onOpen);
        this.ws.removeListener('error', onError);
      };
      this.ws.once('open', onOpen);
      this.ws.once('error', onError);
    });
  }

  send(packet) {
    this.ws.send(JSON.stringify(packet));
  }

  sendRaw(text) {
    this.ws.send(text);
  }

  flushWaiters() {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.waiters[i];
      const index = this.messages.findIndex(waiter.predicate);
      if (index >= 0) {
        const [message] = this.messages.splice(index, 1);
        this.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else if (waiter.onClose && this.closeInfo) {
        this.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(this.closeInfo);
      }
    }
  }

  /** Resolve with the first buffered (or future) message matching `predicate`. */
  next(predicate, timeoutMs = 4000) {
    const test = typeof predicate === 'string' ? (message) => message.type === predicate : predicate;
    return new Promise((resolve, reject) => {
      const waiter = { predicate: test, resolve, timer: null, onClose: false };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(
          new Error(
            `timed out after ${timeoutMs}ms waiting for a message; buffered=${JSON.stringify(
              this.messages.map((message) => message.type || message.code)
            )} close=${JSON.stringify(this.closeInfo)}`
          )
        );
      }, timeoutMs);
      this.waiters.push(waiter);
      this.flushWaiters();
    });
  }

  nextTypeOrError(type, timeoutMs) {
    return this.next((message) => message.type === type || message.type === 'ERROR', timeoutMs);
  }

  waitClose(timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      if (this.closeInfo) {
        resolve(this.closeInfo);
        return;
      }
      const waiter = { predicate: () => false, resolve, timer: null, onClose: true };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timed out after ${timeoutMs}ms waiting for the socket to close`));
      }, timeoutMs);
      this.waiters.push(waiter);
      this.flushWaiters();
    });
  }

  async hello(name = '测试员') {
    this.send({ type: 'HELLO', v: 3, client: 'syncpulse-test/1.0', name });
    return this.next('HELLO_OK');
  }

  async authRequest(roomId) {
    this.send({ type: 'AUTH_REQUEST', roomId });
    return this.next((message) => message.type === 'CHALLENGE' || message.type === 'ERROR');
  }

  /** Full AUTH_REQUEST -> AUTH exchange; resolves with JOINED or ERROR. */
  async authenticate(roomId, passcode, name, options = {}) {
    const challenge = await this.authRequest(roomId);
    if (challenge.type !== 'CHALLENGE') return challenge;
    const key = deriveKey(passcode, challenge.salt, challenge.iterations);
    const packet = {
      type: 'AUTH',
      roomId,
      name,
      nonce: challenge.nonce,
      proof: proofFor(key, challenge.nonce, roomId)
    };
    if (challenge.mode === 'create' && !options.omitVerifier) packet.verifier = verifierFor(key);
    if (options.override) Object.assign(packet, options.override);
    this.send(packet);
    return this.nextTypeOrError('JOINED');
  }

  async join(roomId, passcode, name) {
    const message = await this.authenticate(roomId, passcode, name);
    if (message.type !== 'JOINED') {
      throw new Error(`expected JOINED but received ${JSON.stringify(message)}`);
    }
    return message;
  }

  close() {
    try {
      this.ws.close();
    } catch (err) {
      /* ignore */
    }
  }

  terminate() {
    try {
      this.ws.terminate();
    } catch (err) {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- harness

async function startServer(overrides = {}) {
  const config = testConfig(overrides);
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const metrics = createMetrics();
  const storage = createStorage({ config, logger });
  await storage.init();
  const server = createServer({ config, logger, metrics, storage });
  const address = await server.listen(0, '127.0.0.1');
  const clients = new Set();

  return {
    config,
    logger,
    metrics,
    storage,
    server,
    port: address.port,
    url: `ws://127.0.0.1:${address.port}`,
    clients,
    async connect() {
      const client = new Client(`ws://127.0.0.1:${address.port}`);
      clients.add(client);
      await client.ready();
      return client;
    },
    async stop() {
      try {
        await server.close({ graceMs: 400 });
      } finally {
        for (const client of clients) client.terminate();
        clients.clear();
      }
    }
  };
}

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { accept: '*/*' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  TEST_ENV,
  testConfig,
  createClock,
  deriveKey,
  proofFor,
  verifierFor,
  sha256Hex,
  Client,
  startServer,
  httpGet,
  sleep
};
