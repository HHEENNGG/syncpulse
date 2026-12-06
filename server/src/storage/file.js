/* SyncPulse 2.0 server — file storage backend (STORAGE=file).
 *
 * Room verifiers and metadata are kept in a single JSON document. Writes are
 * debounced (STORAGE_DEBOUNCE_MS) and always atomic: the new document is
 * written to a temporary sibling file and then renamed over the target, so a
 * crash can never leave a half written file behind.
 */
'use strict';

const nodeFs = require('node:fs');
const nodePath = require('node:path');

function createFileStorage(options) {
  const file = options.file;
  if (typeof file !== 'string' || file === '') {
    throw new Error('file storage requires a "file" path');
  }
  const debounceMs = typeof options.debounceMs === 'number' ? options.debounceMs : 500;
  const logger = options.logger || null;
  const fs = options.fs || nodeFs;
  const path = options.path || nodePath;

  const rooms = new Map();
  let timer = null;
  let dirty = false;
  let closed = false;
  let writing = null;

  function log(level, message, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  }

  function schedule() {
    dirty = true;
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch((err) => {
        log('error', 'file storage flush failed', { file, error: String((err && err.message) || err) });
      });
    }, debounceMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function serialize() {
    const document = {
      version: 1,
      updatedAt: Date.now(),
      rooms: Object.fromEntries(rooms)
    };
    return `${JSON.stringify(document, null, 2)}\n`;
  }

  /** Atomic write: temp file + rename. Concurrent calls are chained. */
  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return Promise.resolve(false);
    dirty = false;
    const payload = serialize();
    const run = async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        await fs.promises.writeFile(temp, payload, 'utf8');
        await fs.promises.rename(temp, file);
      } catch (err) {
        try {
          await fs.promises.unlink(temp);
        } catch (cleanupErr) {
          /* the temp file may never have been created */
        }
        throw err;
      }
      return true;
    };
    writing = (writing || Promise.resolve()).then(run, run);
    return writing;
  }

  return {
    kind: 'file',
    file,

    async init() {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      let text;
      try {
        text = await fs.promises.readFile(file, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          log('info', 'file storage starts empty', { file });
          return true;
        }
        throw err;
      }
      let document;
      try {
        document = JSON.parse(text);
      } catch (err) {
        throw new Error(`file storage ${file} is not valid JSON: ${err.message}`);
      }
      const stored = document && typeof document === 'object' ? document.rooms : null;
      if (stored && typeof stored === 'object') {
        for (const [roomId, record] of Object.entries(stored)) {
          if (record && typeof record === 'object') rooms.set(roomId, record);
        }
      }
      log('info', 'file storage loaded', { file, rooms: rooms.size });
      return true;
    },

    async getRoom(roomId) {
      const record = rooms.get(roomId);
      return record ? JSON.parse(JSON.stringify(record)) : null;
    },

    async putRoom(roomId, record) {
      rooms.set(roomId, JSON.parse(JSON.stringify(record)));
      schedule();
      return true;
    },

    async deleteRoom(roomId) {
      const removed = rooms.delete(roomId);
      if (removed) schedule();
      return removed;
    },

    async listRooms() {
      return [...rooms.entries()].map(([roomId, record]) => Object.assign({ roomId }, JSON.parse(JSON.stringify(record))));
    },

    /** No cross-instance fan-out for a local file. */
    async publish() {
      return 0;
    },

    onEvent() {
      return () => {};
    },

    async close() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (dirty) await flush();
      if (writing) await writing.catch(() => {});
      return true;
    },

    flush,
    size: () => rooms.size
  };
}

module.exports = { createFileStorage };
