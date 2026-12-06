/* SyncPulse 2.0 server — redis storage backend (STORAGE=redis).
 *
 * Rooms are stored in one hash (`<prefix>:rooms`, field = roomId, value = JSON)
 * and room state changes are fanned out over the pub/sub channel
 * `<prefix>:events` so other instances can relay ROOM_STATE to their own
 * members.
 *
 * `ioredis` is an OPTIONAL dependency: it is only required when this backend
 * is actually selected. The client is accessed through a deliberately small
 * interface so tests can inject a fake:
 *
 *   hget(key, field) / hset(key, field, value) / hdel(key, field) / hgetall(key)
 *   publish(channel, message) / subscribe(channel) / on(event, handler)
 *   duplicate() / quit()
 */
'use strict';

const crypto = require('node:crypto');

const REQUIRED_METHODS = ['hget', 'hset', 'hdel', 'hgetall', 'publish'];

function missingMethods(client) {
  return REQUIRED_METHODS.filter((name) => typeof client[name] !== 'function');
}

function loadIoredis() {
  try {
    // eslint-disable-next-line global-require
    return require('ioredis');
  } catch (err) {
    throw new Error(
      "STORAGE=redis requires the optional dependency 'ioredis', which is not installed. " +
        'Install it with `npm install ioredis` (or `npm install --include=optional`) and restart the server. ' +
        `Original error: ${err && err.message}`
    );
  }
}

function createRedisStorage(options = {}) {
  const prefix = options.prefix || 'syncpulse';
  const url = options.url || 'redis://127.0.0.1:6379';
  const logger = options.logger || null;
  const instanceId = options.instanceId || crypto.randomUUID();
  const roomsKey = `${prefix}:rooms`;
  const channel = `${prefix}:events`;

  let client = options.client || null;
  let subscriber = null;
  let ownsClients = false;
  const listeners = new Set();

  function log(level, message, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  }

  function ensureClient() {
    if (client) return client;
    const Redis = loadIoredis();
    client = new Redis(url);
    ownsClients = true;
    return client;
  }

  function dispatch(rawChannel, payload) {
    if (rawChannel !== channel) return;
    let event;
    try {
      event = JSON.parse(payload);
    } catch (err) {
      log('warn', 'ignoring malformed redis event', { error: String((err && err.message) || err) });
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (err) {
        log('warn', 'redis event listener failed', { error: String((err && err.message) || err) });
      }
    }
  }

  return {
    kind: 'redis',
    roomsKey,
    channel,
    instanceId,

    async init() {
      const main = ensureClient();
      const missing = missingMethods(main);
      if (missing.length > 0) {
        throw new Error(`redis client is missing required methods: ${missing.join(', ')}`);
      }
      subscriber = typeof main.duplicate === 'function' ? main.duplicate() : main;
      if (typeof subscriber.on === 'function') subscriber.on('message', dispatch);
      if (typeof subscriber.subscribe === 'function') await subscriber.subscribe(channel);
      log('info', 'redis storage ready', { roomsKey, channel, url: ownsClients ? url : 'injected' });
      return true;
    },

    async getRoom(roomId) {
      const raw = await client.hget(roomsKey, roomId);
      if (raw === null || raw === undefined) return null;
      try {
        return JSON.parse(raw);
      } catch (err) {
        log('warn', 'ignoring malformed room record', { roomId });
        return null;
      }
    },

    async putRoom(roomId, record) {
      await client.hset(roomsKey, roomId, JSON.stringify(record));
      return true;
    },

    async deleteRoom(roomId) {
      const removed = await client.hdel(roomsKey, roomId);
      return Number(removed) > 0;
    },

    async listRooms() {
      const all = (await client.hgetall(roomsKey)) || {};
      const out = [];
      for (const [roomId, raw] of Object.entries(all)) {
        try {
          out.push(Object.assign({ roomId }, JSON.parse(raw)));
        } catch (err) {
          out.push({ roomId });
        }
      }
      return out;
    },

    /** `event.origin` set by the caller is preserved so senders can skip echoes. */
    async publish(event) {
      const payload = Object.assign({}, event);
      if (!payload.origin) payload.origin = instanceId;
      return client.publish(channel, JSON.stringify(payload));
    },

    onEvent(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async close() {
      listeners.clear();
      const targets = [];
      if (subscriber && subscriber !== client && ownsClients) targets.push(subscriber);
      if (client && ownsClients) targets.push(client);
      for (const target of targets) {
        if (typeof target.quit === 'function') {
          try {
            await target.quit();
          } catch (err) {
            log('warn', 'redis quit failed', { error: String((err && err.message) || err) });
          }
        }
      }
      subscriber = null;
      return true;
    }
  };
}

module.exports = { createRedisStorage, REQUIRED_METHODS };
