/* SyncPulse 2.0 server — in-memory storage backend (STORAGE=memory).
 *
 * Single process only: rooms live for the lifetime of the process. This is the
 * default because it needs no external dependency.
 */
'use strict';

function clone(record) {
  if (!record || typeof record !== 'object') return record;
  return JSON.parse(JSON.stringify(record));
}

function createMemoryStorage(options = {}) {
  const rooms = new Map();
  const listeners = new Set();

  return {
    kind: 'memory',

    async init() {
      return true;
    },

    async getRoom(roomId) {
      const record = rooms.get(roomId);
      return record ? clone(record) : null;
    },

    async putRoom(roomId, record) {
      rooms.set(roomId, clone(record));
      return true;
    },

    async deleteRoom(roomId) {
      return rooms.delete(roomId);
    },

    async listRooms() {
      return [...rooms.entries()].map(([roomId, record]) => Object.assign({ roomId }, clone(record)));
    },

    /** Loopback delivery keeps the code path identical to the redis backend. */
    async publish(event) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch (err) {
          /* a broken listener must not break the publisher */
        }
      }
      return listeners.size;
    },

    onEvent(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async close() {
      listeners.clear();
      rooms.clear();
      return true;
    },

    size: () => rooms.size
  };
}

module.exports = { createMemoryStorage };
