'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createMemoryStorage } = require('../src/storage/memory.js');
const { createFileStorage } = require('../src/storage/file.js');
const { createRedisStorage, REQUIRED_METHODS } = require('../src/storage/redis.js');
const { createStorage } = require('../src/storage/index.js');
const { createNullLogger } = require('../src/logger.js');
const { testConfig } = require('./helpers.js');

const RECORD = {
  verifier: { type: 'v3', value: Buffer.alloc(32, 5).toString('base64url') },
  salt: Buffer.alloc(16, 2).toString('base64url'),
  iterations: 100000,
  createdAt: 1700000000000
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'syncpulse-storage-'));
}

// -------------------------------------------------------------------- memory

test('memory storage round-trips, clones and deletes records', async () => {
  const storage = createMemoryStorage();
  await storage.init();
  assert.equal(storage.kind, 'memory');
  assert.equal(storage.size(), 0);
  assert.equal(await storage.getRoom('room-01'), null);

  await storage.putRoom('room-01', RECORD);
  await storage.putRoom('room-02', Object.assign({}, RECORD, { iterations: 200000 }));
  assert.equal(storage.size(), 2);

  const stored = await storage.getRoom('room-01');
  assert.deepEqual(stored, RECORD);
  stored.iterations = 1;
  assert.equal((await storage.getRoom('room-01')).iterations, 100000, 'records are cloned on the way out');

  const listed = await storage.listRooms();
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map((entry) => entry.roomId).sort(), ['room-01', 'room-02']);

  assert.equal(await storage.deleteRoom('room-01'), true);
  assert.equal(await storage.deleteRoom('room-01'), false);
  assert.equal(await storage.getRoom('room-01'), null);
  assert.equal(storage.size(), 1);

  await storage.close();
  assert.equal(storage.size(), 0);
});

test('memory storage loops published events back to its own listeners', async () => {
  const storage = createMemoryStorage();
  const seen = [];
  const unsubscribe = storage.onEvent((event) => seen.push(event));
  assert.equal(await storage.publish({ type: 'room_state', roomId: 'room-01', origin: 'x' }), 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].roomId, 'room-01');

  unsubscribe();
  assert.equal(await storage.publish({ type: 'room_state', roomId: 'room-02', origin: 'x' }), 0);
  assert.equal(seen.length, 1);

  const throwing = storage.onEvent(() => {
    throw new Error('listener blew up');
  });
  assert.equal(await storage.publish({ type: 'room_state', roomId: 'room-03', origin: 'x' }), 1);
  throwing();
});

// ---------------------------------------------------------------------- file

test('file storage requires a file path', () => {
  assert.throws(() => createFileStorage({}), /file storage requires a "file" path/);
});

test('file storage round-trips through a real file', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'nested', 'rooms.json');
  const first = createFileStorage({ file, debounceMs: 0, logger: createNullLogger() });
  await first.init();
  await first.putRoom('room-01', RECORD);
  await first.putRoom('room-02', Object.assign({}, RECORD, { createdAt: 5 }));
  assert.equal(await first.flush(), true);
  assert.equal(fs.existsSync(file), true);
  await first.close();

  const second = createFileStorage({ file, debounceMs: 0, logger: createNullLogger() });
  await second.init();
  assert.deepEqual(await second.getRoom('room-01'), RECORD);
  assert.equal((await second.getRoom('room-02')).createdAt, 5);
  assert.equal(second.size(), 2);
  assert.equal(await second.getRoom('missing'), null);
  await second.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file storage writes atomically and leaves no temp files behind', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'rooms.json');
  const storage = createFileStorage({ file, debounceMs: 0, logger: createNullLogger() });
  await storage.init();
  await storage.putRoom('room-01', RECORD);
  await storage.flush();

  const entries = fs.readdirSync(dir);
  assert.deepEqual(entries, ['rooms.json']);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.version, 1);
  assert.equal(typeof parsed.updatedAt, 'number');
  assert.deepEqual(parsed.rooms['room-01'], RECORD);

  await storage.deleteRoom('room-01');
  await storage.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).rooms, {});
  await storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file storage debounces writes and flushes on close', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'rooms.json');
  const storage = createFileStorage({ file, debounceMs: 80, logger: createNullLogger() });
  await storage.init();
  await storage.putRoom('room-01', RECORD);
  assert.equal(fs.existsSync(file), false, 'nothing is written before the debounce elapses');

  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(fs.existsSync(file), true, 'the debounced write landed');

  await storage.putRoom('room-02', RECORD);
  await storage.close();
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).rooms).sort(), ['room-01', 'room-02']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file storage tolerates a missing file and rejects invalid JSON', async () => {
  const dir = tempDir();
  const missing = path.join(dir, 'absent.json');
  const storage = createFileStorage({ file: missing, debounceMs: 0, logger: createNullLogger() });
  await storage.init();
  assert.equal(storage.size(), 0);
  await storage.close();

  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{not json', 'utf8');
  const second = createFileStorage({ file: broken, debounceMs: 0, logger: createNullLogger() });
  await assert.rejects(() => second.init(), /is not valid JSON/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file storage flush is a no-op when nothing changed', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'rooms.json');
  const storage = createFileStorage({ file, debounceMs: 0, logger: createNullLogger() });
  await storage.init();
  assert.equal(await storage.flush(), false);
  await storage.putRoom('room-01', RECORD);
  assert.equal(await storage.flush(), true);
  assert.equal(await storage.flush(), false);
  assert.equal(await storage.publish({ type: 'room_state' }), 0);
  assert.equal(typeof storage.onEvent(() => {}), 'function');
  await storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// --------------------------------------------------------------------- redis

function createFakeRedis() {
  const hashes = new Map();
  const messageHandlers = [];
  const published = [];
  const subscribed = [];
  let quitCount = 0;

  function make() {
    return {
      async hget(key, field) {
        const hash = hashes.get(key);
        return hash && hash.has(field) ? hash.get(field) : null;
      },
      async hset(key, field, value) {
        if (!hashes.has(key)) hashes.set(key, new Map());
        const existed = hashes.get(key).has(field);
        hashes.get(key).set(field, value);
        return existed ? 0 : 1;
      },
      async hdel(key, field) {
        const hash = hashes.get(key);
        if (!hash || !hash.has(field)) return 0;
        hash.delete(field);
        return 1;
      },
      async hgetall(key) {
        return Object.fromEntries(hashes.get(key) || []);
      },
      async publish(channel, message) {
        published.push({ channel, message });
        for (const handler of messageHandlers) handler(channel, message);
        return 1;
      },
      on(event, handler) {
        if (event === 'message') messageHandlers.push(handler);
        return this;
      },
      async subscribe(channel) {
        subscribed.push(channel);
        return 1;
      },
      duplicate() {
        return make();
      },
      async quit() {
        quitCount += 1;
        return 'OK';
      }
    };
  }

  const client = make();
  client.hashes = hashes;
  client.published = published;
  client.subscribed = subscribed;
  client.quitCount = () => quitCount;
  return client;
}

test('redis storage keeps rooms in a hash under the configured prefix', async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({
    url: 'redis://127.0.0.1:6379',
    prefix: 'sp-test',
    logger: createNullLogger(),
    client
  });
  assert.equal(storage.kind, 'redis');
  assert.equal(storage.roomsKey, 'sp-test:rooms');
  assert.equal(storage.channel, 'sp-test:events');
  await storage.init();

  await storage.putRoom('room-01', RECORD);
  assert.equal(client.hashes.get('sp-test:rooms').get('room-01'), JSON.stringify(RECORD));
  assert.deepEqual(await storage.getRoom('room-01'), RECORD);
  assert.equal(await storage.getRoom('missing'), null);

  await storage.putRoom('room-02', RECORD);
  const listed = await storage.listRooms();
  assert.deepEqual(listed.map((entry) => entry.roomId).sort(), ['room-01', 'room-02']);

  assert.equal(await storage.deleteRoom('room-01'), true);
  assert.equal(await storage.deleteRoom('room-01'), false);
  assert.equal(await storage.getRoom('room-01'), null);
  assert.deepEqual(client.subscribed, ['sp-test:events']);
});

test('redis storage publishes events and preserves a caller-supplied origin', async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({
    url: 'redis://127.0.0.1:6379',
    prefix: 'sp-test',
    logger: createNullLogger(),
    client,
    instanceId: 'instance-a'
  });
  await storage.init();

  const seen = [];
  const unsubscribe = storage.onEvent((event) => seen.push(event));

  await storage.publish({ type: 'room_state', roomId: 'room-01', origin: 'instance-b', packet: { type: 'ROOM_STATE' } });
  await storage.publish({ type: 'room_destroyed', roomId: 'room-01' });

  assert.equal(seen.length, 2);
  assert.equal(seen[0].origin, 'instance-b');
  assert.equal(seen[0].roomId, 'room-01');
  assert.equal(seen[1].origin, 'instance-a', 'a missing origin is stamped with the instance id');
  assert.equal(client.published.length, 2);
  assert.equal(client.published[0].channel, 'sp-test:events');

  unsubscribe();
  await storage.publish({ type: 'room_state', roomId: 'room-03' });
  assert.equal(seen.length, 2);

  await storage.close();
  assert.equal(client.quitCount(), 0, 'an injected client is never quit by the storage');
});

test('redis storage ignores malformed pub/sub payloads and foreign channels', async () => {
  const client = createFakeRedis();
  const storage = createRedisStorage({
    url: 'redis://127.0.0.1:6379',
    prefix: 'sp-test',
    logger: createNullLogger(),
    client
  });
  await storage.init();
  const seen = [];
  storage.onEvent((event) => seen.push(event));

  await client.publish('sp-test:events', 'not json');
  await client.publish('other:channel', JSON.stringify({ type: 'room_state', roomId: 'x' }));
  await client.publish('sp-test:events', JSON.stringify({ type: 'room_state', roomId: 'room-01' }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].roomId, 'room-01');
});

test('redis storage validates the minimal client interface', async () => {
  const incomplete = { hget: async () => null, hset: async () => 1 };
  const storage = createRedisStorage({
    url: 'redis://127.0.0.1:6379',
    prefix: 'sp-test',
    logger: createNullLogger(),
    client: incomplete
  });
  await assert.rejects(() => storage.init(), /missing required methods/);
  for (const method of REQUIRED_METHODS) {
    assert.equal(typeof method, 'string');
  }
  assert.ok(REQUIRED_METHODS.includes('hgetall'));
  assert.ok(REQUIRED_METHODS.includes('publish'));
});

test('redis storage surfaces a clear error when the optional dependency is absent', () => {
  const modulePath = path.resolve(__dirname, '../src/storage/redis.js');
  const script = [
    "const Module = require('node:module');",
    'const original = Module._resolveFilename;',
    'Module._resolveFilename = function (request, ...rest) {',
    "  if (request === 'ioredis') { const err = new Error(\"Cannot find module 'ioredis'\"); err.code = 'MODULE_NOT_FOUND'; throw err; }",
    '  return original.call(this, request, ...rest);',
    '};',
    `const { createRedisStorage } = require(${JSON.stringify(modulePath)});`,
    "const storage = createRedisStorage({ url: 'redis://127.0.0.1:6379', prefix: 'sp-test' });",
    "storage.init().then(() => { console.log('UNEXPECTED_SUCCESS'); process.exit(2); }, (err) => { console.log(err.message); });"
  ].join('\n');

  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /STORAGE=redis requires the optional dependency 'ioredis'/);
  assert.match(result.stdout, /npm install ioredis/);
  assert.match(result.stdout, /Cannot find module 'ioredis'/);
});

// ------------------------------------------------------------------- factory

test('createStorage selects the backend from the configuration', async () => {
  const memory = createStorage({ config: testConfig({ STORAGE: 'memory' }), logger: createNullLogger() });
  assert.equal(memory.kind, 'memory');

  const dir = tempDir();
  const file = createStorage({
    config: testConfig({ STORAGE: 'file', STORAGE_FILE: path.join(dir, 'rooms.json') }),
    logger: createNullLogger()
  });
  assert.equal(file.kind, 'file');
  await file.init();
  await file.close();

  const client = createFakeRedis();
  const redis = createStorage({
    config: testConfig({ STORAGE: 'redis' }),
    logger: createNullLogger(),
    client
  });
  assert.equal(redis.kind, 'redis');

  assert.throws(
    () => createStorage({ config: Object.assign({}, testConfig(), { storage: 'sqlite' }), logger: createNullLogger() }),
    /unsupported STORAGE backend: sqlite/
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
