/* SyncPulse 2.0 server — storage backend factory.
 *
 * STORAGE=memory (default) | file | redis. Every backend implements the same
 * asynchronous interface:
 *
 *   init() / close()
 *   getRoom(roomId) -> record | null
 *   putRoom(roomId, record) -> true
 *   deleteRoom(roomId) -> boolean
 *   listRooms() -> [{roomId, ...record}]
 *   publish(event) / onEvent(listener)
 */
'use strict';

const { createMemoryStorage } = require('./memory.js');
const { createFileStorage } = require('./file.js');
const { createRedisStorage } = require('./redis.js');

function createStorage(options) {
  const config = options.config;
  const logger = options.logger || null;
  switch (config.storage) {
    case 'memory':
      return createMemoryStorage({ logger });
    case 'file':
      return createFileStorage({
        file: config.storageFile,
        debounceMs: config.storageDebounceMs,
        logger
      });
    case 'redis':
      return createRedisStorage({
        url: config.redisUrl,
        prefix: config.redisPrefix,
        logger,
        client: options.client || null
      });
    default:
      throw new Error(`unsupported STORAGE backend: ${config.storage}`);
  }
}

module.exports = { createStorage, createMemoryStorage, createFileStorage, createRedisStorage };
