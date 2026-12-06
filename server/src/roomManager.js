/* SyncPulse 2.0 server — room coordination (docs/PROTOCOL.md §4, §5).
 *
 * The room manager owns every piece of authoritative state:
 *   - the anchor (anchorVideoTime / anchorServerTime / rate / playing)
 *   - the buffer wait set and wasPlayingBeforeBuffer
 *   - resumeAt, stalled peers, the monotonic seq counter
 *   - membership (with nickname de-duplication) and empty-room GC
 *
 * Projection and URL normalisation always go through the shared extension
 * module so server and client can never disagree (docs/PROTOCOL.md §7).
 */
'use strict';

const crypto = require('node:crypto');

const syncmath = require('../../extension/lib/syncmath.js');

const { projectTime, normalizeMediaUrl, clampRate } = syncmath;

const DEFAULT_NAME = '成员';
const MAX_NAME = 24;
const RESUME_ACTOR = '系统 恢复播放';

function createRoomManager(options) {
  const config = options.config;
  const logger = options.logger || null;
  const metrics = options.metrics || null;
  const storage = options.storage || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const instanceId = options.instanceId || crypto.randomUUID();

  const rooms = new Map();
  let watchdog = null;
  let gcTimer = null;
  let closed = false;

  function log(level, message, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  }

  function count(name, labels, by) {
    if (metrics && typeof metrics.inc === 'function') metrics.inc(name, labels, by);
  }

  function gauge(name, value) {
    if (metrics && typeof metrics.setGauge === 'function') metrics.setGauge(name, value);
  }

  function blankRoom(roomId, record) {
    const t = now();
    return {
      id: roomId,
      verifier: record.verifier,
      salt: record.salt,
      iterations: record.iterations,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : t,
      updatedAt: t,
      seq: 0,
      playing: false,
      anchorVideoTime: 0,
      anchorServerTime: t,
      rate: 1,
      url: '',
      title: '',
      lastActor: '',
      lastActorId: '',
      lastClientSeq: 0,
      resumeAt: 0,
      wasPlayingBeforeBuffer: false,
      peers: new Map(),
      buffering: new Set(),
      emptySince: t
    };
  }

  function bump(room, t) {
    room.seq += 1;
    room.updatedAt = t;
  }

  /** §5.3 — resume the room once nobody is buffering and playback was interrupted. */
  function resumeIfReady(room, t) {
    if (room.buffering.size !== 0 || !room.wasPlayingBeforeBuffer) return false;
    room.playing = true;
    room.anchorServerTime = t;
    room.resumeAt = t + config.resumeDelayMs;
    room.lastActor = RESUME_ACTOR;
    room.lastActorId = '';
    room.wasPlayingBeforeBuffer = false;
    return true;
  }

  function uniqueName(room, requested) {
    const raw = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : DEFAULT_NAME;
    const base = raw.slice(0, MAX_NAME);
    const taken = new Set();
    for (const peer of room.peers.values()) taken.add(peer.name);
    if (!taken.has(base)) return base.slice(0, MAX_NAME);
    for (let n = 2; n <= 999; n += 1) {
      const suffix = `#${n}`;
      const candidate = `${base.slice(0, Math.max(1, MAX_NAME - suffix.length))}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base.slice(0, MAX_NAME - 8)}#${now().toString(36)}`;
  }

  /** Remove a member and repair the buffer wait set. */
  function removePeer(room, peerId, t) {
    const peer = room.peers.get(peerId);
    if (!peer) return false;
    room.peers.delete(peerId);
    if (room.buffering.delete(peerId)) {
      peer.buffering = false;
      peer.bufferingSince = null;
      resumeIfReady(room, t);
    }
    return true;
  }

  function snapshotState(room) {
    const peers = [];
    for (const peer of room.peers.values()) {
      peers.push({ id: peer.id, name: peer.name, buffering: peer.buffering, stalled: peer.stalled });
    }
    return {
      roomId: room.id,
      seq: room.seq,
      playing: room.playing,
      anchorVideoTime: room.anchorVideoTime,
      anchorServerTime: room.anchorServerTime,
      rate: room.rate,
      url: room.url,
      title: room.title,
      peers,
      lastActor: room.lastActor,
      lastActorId: room.lastActorId,
      updatedAt: room.updatedAt,
      resumeAt: room.resumeAt,
      lastClientSeq: room.lastClientSeq
    };
  }

  function envelope(room) {
    return { type: 'ROOM_STATE', serverTime: now(), state: snapshotState(room) };
  }

  function deliver(room, packet, excludePeerId) {
    let sent = 0;
    for (const peer of room.peers.values()) {
      if (excludePeerId && peer.id === excludePeerId) continue;
      if (typeof peer.send !== 'function') continue;
      try {
        peer.send(packet);
        sent += 1;
      } catch (err) {
        log('warn', 'room broadcast failed', { roomId: room.id, peerId: peer.id, error: String((err && err.message) || err) });
      }
    }
    return sent;
  }

  function publishRemote(event) {
    if (!storage || typeof storage.publish !== 'function') return;
    try {
      const result = storage.publish(Object.assign({ origin: instanceId }, event));
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (err) {
      log('warn', 'cross-instance publish failed', { error: String((err && err.message) || err) });
    }
  }

  /** Broadcast the full room state to every member (and to other instances). */
  function broadcast(roomId, opts = {}) {
    const room = rooms.get(roomId);
    if (!room) return 0;
    const packet = opts.packet || envelope(room);
    const sent = deliver(room, packet, opts.excludePeerId);
    if (!opts.fromRemote) publishRemote({ type: 'room_state', roomId, packet });
    return sent;
  }

  function getRoom(roomId) {
    return rooms.get(roomId) || null;
  }

  /** Room credentials, from memory or from the configured storage backend. */
  async function getRoomMeta(roomId) {
    const room = rooms.get(roomId);
    if (room) {
      return {
        verifier: room.verifier,
        salt: room.salt,
        iterations: room.iterations,
        createdAt: room.createdAt,
        hydrated: true
      };
    }
    if (!storage || typeof storage.getRoom !== 'function') return null;
    const record = await storage.getRoom(roomId);
    if (!record) return null;
    return {
      verifier: record.verifier,
      salt: record.salt,
      iterations: record.iterations,
      createdAt: record.createdAt,
      hydrated: false
    };
  }

  async function hasRoom(roomId) {
    return (await getRoomMeta(roomId)) !== null;
  }

  /** Load a persisted room into memory (no members yet). */
  async function hydrate(roomId) {
    const existing = rooms.get(roomId);
    if (existing) return existing;
    if (!storage || typeof storage.getRoom !== 'function') return null;
    const record = await storage.getRoom(roomId);
    if (!record) return null;
    const room = blankRoom(roomId, record);
    rooms.set(roomId, room);
    gauge('rooms_active', rooms.size);
    log('info', 'room hydrated from storage', { roomId, rooms: rooms.size });
    return room;
  }

  async function createRoom(roomId, verifier, extra = {}) {
    if (rooms.has(roomId)) return { ok: false, code: 'ROOM_EXISTS' };
    if (rooms.size >= config.maxRooms) return { ok: false, code: 'ROOM_CAPACITY' };
    const record = {
      verifier,
      salt: extra.salt,
      iterations: extra.iterations,
      createdAt: now()
    };
    const room = blankRoom(roomId, record);
    rooms.set(roomId, room);
    if (storage && typeof storage.putRoom === 'function') {
      try {
        await storage.putRoom(roomId, record);
      } catch (err) {
        rooms.delete(roomId);
        log('error', 'failed to persist room', { roomId, error: String((err && err.message) || err) });
        return { ok: false, code: 'INTERNAL' };
      }
    }
    count('rooms_created_total');
    gauge('rooms_active', rooms.size);
    log('info', 'room created', { roomId, rooms: rooms.size });
    return { ok: true, room };
  }

  /**
   * Add a member. Does NOT broadcast — the caller sends JOINED first and then
   * calls broadcast() so the joiner never sees a ROOM_STATE before JOINED.
   */
  function join(roomId, peerId, name, send) {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND' };
    const reconnecting = room.peers.has(peerId);
    if (!reconnecting && room.peers.size >= config.maxPeers) {
      return { ok: false, code: 'ROOM_FULL' };
    }
    const t = now();
    if (reconnecting) {
      removePeer(room, peerId, t);
      log('debug', 'replacing stale member on reconnect', { roomId, peerId });
    }
    const finalName = uniqueName(room, name);
    const peer = {
      id: peerId,
      name: finalName,
      joinedAt: t,
      buffering: false,
      stalled: false,
      bufferingSince: null,
      reason: 'buffer',
      send: typeof send === 'function' ? send : null
    };
    room.peers.set(peerId, peer);
    room.emptySince = null;
    bump(room, t);
    gauge('peers_active', peerCount());
    return { ok: true, room, peer };
  }

  function leave(roomId, peerId) {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND' };
    const t = now();
    if (!removePeer(room, peerId, t)) return { ok: false, code: 'NOT_JOINED' };
    if (room.peers.size === 0) room.emptySince = t;
    bump(room, t);
    gauge('peers_active', peerCount());
    broadcast(roomId);
    return { ok: true, room };
  }

  /** §5.2 — anchor + op semantics. `action` is already validated. */
  function applyAction(roomId, peerId, action) {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, code: 'NOT_JOINED', message: 'room no longer exists' };
    const peer = room.peers.get(peerId);
    if (!peer) return { ok: false, code: 'NOT_JOINED', message: 'peer is not a member of the room' };

    const t = now();
    room.anchorVideoTime = action.videoTime;
    room.anchorServerTime = t;
    if (action.rate !== undefined) room.rate = clampRate(action.rate);
    if (action.url) room.url = normalizeMediaUrl(action.url);
    if (action.title) room.title = action.title;
    if (action.clientSeq !== undefined) room.lastClientSeq = action.clientSeq;
    room.resumeAt = 0;
    room.lastActorId = peerId;

    switch (action.op) {
      case 'play':
        if (room.buffering.size > 0) {
          room.playing = false;
          room.wasPlayingBeforeBuffer = true;
        } else {
          room.playing = true;
        }
        room.lastActor = `${peer.name} 播放`;
        break;
      case 'pause':
        room.playing = false;
        room.wasPlayingBeforeBuffer = false;
        room.lastActor = `${peer.name} 暂停`;
        break;
      case 'seek':
        room.lastActor = `${peer.name} 跳转`;
        break;
      case 'rate':
        room.lastActor = `${peer.name} ${room.rate}x`;
        break;
      default:
        return { ok: false, code: 'BAD_ACTION', message: 'unsupported action op' };
    }

    bump(room, t);
    count('actions_total', { op: action.op });
    broadcast(roomId);
    return { ok: true, room, changed: true, state: snapshotState(room) };
  }

  /** §5.3 — buffer wait set, resume and resumeAt. `bs` is already validated. */
  function applyBufferState(roomId, peerId, bs) {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, code: 'NOT_JOINED', message: 'room no longer exists' };
    const peer = room.peers.get(peerId);
    if (!peer) return { ok: false, code: 'NOT_JOINED', message: 'peer is not a member of the room' };

    const t = now();
    let changed = false;

    if (bs.isBuffering) {
      if (!room.buffering.has(peerId)) {
        room.buffering.add(peerId);
        peer.buffering = true;
        peer.bufferingSince = t;
        peer.reason = bs.reason;
        if (peer.stalled) peer.stalled = false;
        if (room.playing) {
          room.playing = false;
          room.anchorVideoTime = bs.currentTime;
          room.anchorServerTime = t;
          room.wasPlayingBeforeBuffer = true;
          room.lastActor = `${peer.name} 缓冲中`;
        }
        changed = true;
        count('buffer_events_total', { kind: 'start' });
      } else {
        peer.reason = bs.reason;
      }
    } else {
      if (peer.stalled) {
        peer.stalled = false;
        changed = true;
      }
      const wasWaiting = room.buffering.delete(peerId);
      if (wasWaiting || peer.buffering) {
        peer.buffering = false;
        peer.bufferingSince = null;
        resumeIfReady(room, t);
        changed = true;
        if (wasWaiting) count('buffer_events_total', { kind: 'end' });
      }
    }

    if (!changed) return { ok: true, room, changed: false, state: snapshotState(room) };
    bump(room, t);
    broadcast(roomId);
    return { ok: true, room, changed: true, state: snapshotState(room) };
  }

  /** §5.3 — give up on members that buffer longer than BUFFER_MAX_HOLD_MS. */
  function checkStalled(at) {
    const t = typeof at === 'number' ? at : now();
    let stalled = 0;
    for (const room of rooms.values()) {
      if (room.buffering.size === 0) continue;
      let changed = false;
      for (const peerId of [...room.buffering]) {
        const peer = room.peers.get(peerId);
        if (!peer) {
          room.buffering.delete(peerId);
          continue;
        }
        const since = peer.bufferingSince === null ? t : peer.bufferingSince;
        if (t - since < config.bufferMaxHoldMs) continue;
        room.buffering.delete(peerId);
        peer.stalled = true;
        peer.bufferingSince = null;
        changed = true;
        stalled += 1;
        count('stalled_total');
        log('warn', 'member stalled, room stops waiting', {
          roomId: room.id,
          peerId,
          name: peer.name,
          heldMs: t - since
        });
      }
      if (!changed) continue;
      resumeIfReady(room, t);
      bump(room, t);
      broadcast(room.id);
    }
    return stalled;
  }

  /** Destroy rooms that have been empty for at least ROOM_TTL_MS. */
  async function sweep(at) {
    const t = typeof at === 'number' ? at : now();
    let destroyed = 0;
    for (const room of [...rooms.values()]) {
      if (room.peers.size > 0) continue;
      if (room.emptySince === null) continue;
      if (t - room.emptySince < config.roomTtlMs) continue;
      rooms.delete(room.id);
      destroyed += 1;
      count('rooms_destroyed_total');
      gauge('rooms_active', rooms.size);
      log('info', 'empty room garbage collected', { roomId: room.id, idleMs: t - room.emptySince });
      if (storage && typeof storage.deleteRoom === 'function') {
        try {
          await storage.deleteRoom(room.id);
        } catch (err) {
          log('warn', 'failed to delete room from storage', { roomId: room.id, error: String((err && err.message) || err) });
        }
      }
      publishRemote({ type: 'room_destroyed', roomId: room.id });
    }
    return destroyed;
  }

  /** Project the room anchor to `serverNowMs` using the shared math module. */
  function projectRoomTime(roomId, serverNowMs) {
    const room = rooms.get(roomId);
    if (!room) return null;
    return projectTime(snapshotState(room), typeof serverNowMs === 'number' ? serverNowMs : now());
  }

  function roomCount() {
    return rooms.size;
  }

  function peerCount() {
    let total = 0;
    for (const room of rooms.values()) total += room.peers.size;
    return total;
  }

  function stats() {
    return { rooms: rooms.size, peers: peerCount(), instanceId, closed };
  }

  async function init() {
    if (storage && typeof storage.onEvent === 'function') {
      storage.onEvent((event) => {
        if (!event || event.origin === instanceId) return;
        if (event.type === 'room_state' && event.packet) {
          const room = rooms.get(event.roomId);
          if (room) deliver(room, event.packet, null);
        }
      });
    }
    gauge('rooms_active', rooms.size);
    gauge('peers_active', peerCount());
    return true;
  }

  function startWatchdog() {
    if (closed) return;
    if (!watchdog) {
      const interval = Math.max(25, Math.min(1000, Math.floor(config.bufferMaxHoldMs / 4)));
      watchdog = setInterval(() => {
        try {
          checkStalled();
        } catch (err) {
          log('error', 'stalled watchdog failed', { error: String((err && err.message) || err) });
        }
      }, interval);
      if (typeof watchdog.unref === 'function') watchdog.unref();
    }
    if (!gcTimer) {
      const interval = Math.max(25, Math.min(30000, Math.floor(config.roomTtlMs / 2)));
      gcTimer = setInterval(() => {
        sweep().catch((err) => {
          log('error', 'room sweep failed', { error: String((err && err.message) || err) });
        });
      }, interval);
      if (typeof gcTimer.unref === 'function') gcTimer.unref();
    }
  }

  function stopWatchdog() {
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    if (gcTimer) {
      clearInterval(gcTimer);
      gcTimer = null;
    }
  }

  function close() {
    closed = true;
    stopWatchdog();
    for (const room of rooms.values()) {
      room.peers.clear();
      room.buffering.clear();
    }
    rooms.clear();
    gauge('rooms_active', 0);
    gauge('peers_active', 0);
  }

  return {
    instanceId,
    init,
    startWatchdog,
    stopWatchdog,
    close,
    getRoom,
    getRoomMeta,
    hasRoom,
    hydrate,
    createRoom,
    join,
    leave,
    applyAction,
    applyBufferState,
    checkStalled,
    sweep,
    broadcast,
    snapshotState,
    envelope,
    projectRoomTime,
    roomCount,
    peerCount,
    stats
  };
}

module.exports = { createRoomManager, DEFAULT_NAME, MAX_NAME, RESUME_ACTOR };
