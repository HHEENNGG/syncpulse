/* SyncPulse 2.0 server — HTTP + WebSocket assembly and the v3 message loop.
 *
 * Connection lifecycle:
 *   (HELLO) -> AUTH_REQUEST -> CHALLENGE -> AUTH -> JOINED -> ACTION / BUFFER_STATE / LEAVE
 * PING is accepted in every phase. Every state change broadcasts a full
 * ROOM_STATE snapshot carrying serverTime.
 */
'use strict';

const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const protocol = require('./protocol.js');
const { createSlidingWindow } = require('./rateLimit.js');
const { createRoomManager } = require('./roomManager.js');
const { createAuth } = require('./auth.js');
const { createHttpServer } = require('./http.js');
const { createMetrics } = require('./metrics.js');

const CLOSE_FLUSH_MS = 250;

function createServer(options) {
  const config = options.config;
  const logger = options.logger || {
    debug() {},
    info() {},
    warn() {},
    error() {}
  };
  const metrics = options.metrics || createMetrics();
  const storage = options.storage || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const auth = options.auth || createAuth({ config, logger, metrics, now });
  const rooms = options.rooms || createRoomManager({ config, logger, metrics, storage, now });

  const connLimiter = createSlidingWindow({ limit: config.connRatePerMin, windowMs: 60000, now });
  const connections = new Map();
  let activeConnections = 0;
  let ready = false;
  let shuttingDown = false;

  const httpServer = createHttpServer({
    config,
    logger,
    metrics,
    isReady: () => ready && !shuttingDown
  });

  const wss = new WebSocketServer({
    server: httpServer,
    // Own size check happens first so the server can answer ERROR + 1009 itself.
    maxPayload: Math.max(config.maxMessageBytes * 4, 65536),
    perMessageDeflate: false
  });

  function normalizeIp(address) {
    if (typeof address !== 'string' || address === '') return 'unknown';
    return address.startsWith('::ffff:') ? address.slice(7) : address;
  }

  function resolveIp(req) {
    if (config.trustProxy) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && forwarded.trim() !== '') {
        return normalizeIp(forwarded.split(',')[0].trim());
      }
      const real = req.headers['x-real-ip'];
      if (typeof real === 'string' && real.trim() !== '') return normalizeIp(real.trim());
    }
    return normalizeIp(req.socket && req.socket.remoteAddress);
  }

  function send(conn, packet) {
    if (!conn || !conn.ws || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(JSON.stringify(packet));
      return true;
    } catch (err) {
      logger.warn('failed to send frame', {
        connId: conn.id,
        type: packet && packet.type,
        error: String((err && err.message) || err)
      });
      return false;
    }
  }

  function errorPacket(code, message, extra) {
    const def = protocol.ERROR_CODES[code] || protocol.ERROR_CODES.INTERNAL;
    return Object.assign(
      {
        type: 'ERROR',
        code,
        message: protocol.truncateMessage(message || code),
        fatal: def.fatal
      },
      extra || {}
    );
  }

  function closeSocket(conn, code, reason) {
    try {
      conn.ws.close(code, String(reason || '').slice(0, 120));
    } catch (err) {
      /* socket already gone */
    }
  }

  /** Non-fatal ERROR: the connection stays open. */
  function sendError(conn, code, message, extra) {
    metrics.inc('errors_total', { code });
    return send(conn, errorPacket(code, message, extra));
  }

  /** Fatal ERROR: flush the frame, then close with the mapped close code. */
  function fail(conn, code, message, extra) {
    metrics.inc('errors_total', { code });
    const def = protocol.ERROR_CODES[code] || protocol.ERROR_CODES.INTERNAL;
    const packet = errorPacket(code, message, extra);
    const closeCode = def.closeCode === null ? 1008 : def.closeCode;
    if (!conn.ws || conn.ws.readyState !== WebSocket.OPEN) {
      closeSocket(conn, closeCode, code);
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      closeSocket(conn, closeCode, code);
    };
    const timer = setTimeout(finish, CLOSE_FLUSH_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      conn.ws.send(JSON.stringify(packet), finish);
    } catch (err) {
      finish();
    }
  }

  function rejectEarly(ws, code, message, extra) {
    const def = protocol.ERROR_CODES[code] || protocol.ERROR_CODES.INTERNAL;
    const closeCode = def.closeCode === null ? 1008 : def.closeCode;
    metrics.inc('errors_total', { code });
    const packet = errorPacket(code, message, extra);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        ws.close(closeCode, code);
      } catch (err) {
        /* ignore */
      }
    };
    const timer = setTimeout(finish, CLOSE_FLUSH_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      ws.send(JSON.stringify(packet), finish);
    } catch (err) {
      finish();
    }
  }

  function recordAuthFailure(conn, reason) {
    metrics.inc('auth_failure_total', { reason });
    const result = auth.recordAuthFailure(conn.ip);
    logger.warn('authentication failed', {
      connId: conn.id,
      ip: conn.ip,
      reason,
      failures: result.count
    });
    if (result.locked) metrics.inc('auth_locked_total');
    return result;
  }

  // ---------------------------------------------------------------- handlers

  function handlePing(conn, message) {
    const result = protocol.validatePing(message);
    if (!result.ok) {
      logger.debug('ignoring malformed PING', { connId: conn.id });
      return;
    }
    const t1 = now();
    send(conn, { type: 'PONG', t0: result.value.t0, t1, t2: now() });
  }

  function handleHello(conn, message) {
    const result = protocol.validateHello(message);
    if (!result.ok) {
      fail(conn, result.code, result.message, { supported: [...protocol.SUPPORTED_VERSIONS] });
      return;
    }
    const negotiated = protocol.resolveVersion(result.value.v, { allowLegacy: config.allowLegacyAuth });
    if (!negotiated.ok) {
      fail(conn, 'UNSUPPORTED_VERSION', `unsupported protocol version ${result.value.v}`, {
        supported: [...protocol.SUPPORTED_VERSIONS]
      });
      return;
    }
    if (conn.phase !== 'init') {
      logger.debug('ignoring duplicate HELLO', { connId: conn.id, phase: conn.phase });
      return;
    }
    conn.phase = 'hello';
    conn.client = result.value.client;
    conn.helloName = result.value.name;
    conn.protocolVersion = negotiated.protocolVersion;
    send(conn, {
      type: 'HELLO_OK',
      protocolVersion: negotiated.protocolVersion,
      serverTime: now(),
      maxPeers: config.maxPeers,
      maxMessageBytes: config.maxMessageBytes
    });
    logger.debug('hello', { connId: conn.id, ip: conn.ip, client: conn.client, v: result.value.v });
  }

  async function handleAuthRequest(conn, message) {
    const result = protocol.validateAuthRequest(message);
    if (!result.ok) {
      sendError(conn, result.code, result.message);
      return;
    }
    if (auth.isAuthLocked(conn.ip)) {
      metrics.inc('auth_locked_total');
      fail(conn, 'AUTH_LOCKED', 'too many failed authentications from this address');
      return;
    }
    const roomId = result.value.roomId;
    const meta = await rooms.getRoomMeta(roomId);
    const exists = meta !== null;
    const salt = exists ? meta.salt : crypto.randomBytes(16).toString('base64url');
    const iterations = exists ? meta.iterations : config.kdfIterations;
    const challenge = auth.createChallenge({
      roomId,
      mode: exists ? 'join' : 'create',
      salt,
      iterations
    });
    send(conn, {
      type: 'CHALLENGE',
      roomId,
      nonce: challenge.nonce,
      salt: challenge.salt,
      iterations: challenge.iterations,
      kdf: protocol.KDF,
      mode: challenge.mode
    });
    logger.debug('challenge issued', { connId: conn.id, roomId, mode: challenge.mode });
  }

  async function completeJoin(conn, room, requestedName, peerId) {
    const reconnecting = Boolean(peerId && room.peers.has(peerId));
    if (!reconnecting && room.peers.size >= config.maxPeers) {
      fail(conn, 'ROOM_FULL', `room is full (${config.maxPeers} members)`);
      return;
    }
    const id = peerId || crypto.randomBytes(16).toString('hex');
    const sendFn = (packet) => send(conn, packet);
    const joined = rooms.join(room.id, id, requestedName || conn.helloName, sendFn);
    if (!joined.ok) {
      fail(conn, joined.code === 'ROOM_FULL' ? 'ROOM_FULL' : 'INTERNAL', 'unable to join the room');
      return;
    }
    conn.phase = 'joined';
    conn.roomId = room.id;
    conn.peerId = id;
    conn.name = joined.peer.name;
    conn.left = false;

    auth.recordAuthSuccess(conn.ip);
    const ticket = auth.issueTicket({ rid: room.id, pid: id });
    metrics.inc('auth_success_total');
    metrics.inc('tickets_issued_total');

    send(conn, {
      type: 'JOINED',
      peerId: id,
      ticket,
      serverTime: now(),
      roomState: rooms.snapshotState(room)
    });
    rooms.broadcast(room.id, { excludePeerId: id });

    logger.info('member joined', {
      connId: conn.id,
      ip: conn.ip,
      roomId: room.id,
      peerId: id,
      name: joined.peer.name,
      peers: room.peers.size
    });
  }

  async function handleProofAuth(conn, request) {
    const consumed = auth.consumeChallenge(request.nonce, request.roomId);
    if (!consumed.ok) {
      recordAuthFailure(conn, `challenge-${consumed.reason}`);
      fail(conn, 'AUTH_FAILED', `challenge is ${consumed.reason}`);
      return;
    }
    const challenge = consumed.challenge;
    const meta = await rooms.getRoomMeta(request.roomId);

    if (meta) {
      if (!auth.verifyProof(meta.verifier, request.nonce, request.roomId, request.proof)) {
        recordAuthFailure(conn, 'proof');
        fail(conn, 'AUTH_FAILED', 'proof verification failed');
        return;
      }
    } else {
      if (!request.verifier) {
        recordAuthFailure(conn, 'missing-verifier');
        fail(conn, 'AUTH_FAILED', 'verifier is required to create a room');
        return;
      }
      if (!auth.verifyProof({ type: 'v3', value: request.verifier }, request.nonce, request.roomId, request.proof)) {
        recordAuthFailure(conn, 'proof');
        fail(conn, 'AUTH_FAILED', 'proof does not match the supplied verifier');
        return;
      }
      if (rooms.roomCount() >= config.maxRooms) {
        fail(conn, 'ROOM_CAPACITY', `server room capacity reached (${config.maxRooms} rooms)`);
        return;
      }
      const created = await rooms.createRoom(
        request.roomId,
        { type: 'v3', value: request.verifier },
        { salt: challenge.salt, iterations: challenge.iterations }
      );
      if (!created.ok) {
        fail(conn, created.code === 'ROOM_CAPACITY' ? 'ROOM_CAPACITY' : 'INTERNAL', 'unable to create the room');
        return;
      }
    }

    const room = rooms.getRoom(request.roomId) || (await rooms.hydrate(request.roomId));
    if (!room) {
      fail(conn, 'INTERNAL', 'room disappeared during authentication');
      return;
    }
    await completeJoin(conn, room, request.name, null);
  }

  async function handleTicketAuth(conn, request) {
    const verified = auth.verifyTicket(request.ticket, { roomId: request.roomId });
    if (!verified.ok) {
      metrics.inc('tickets_rejected_total', { reason: verified.reason });
      logger.warn('ticket rejected', { connId: conn.id, ip: conn.ip, reason: verified.reason });
      fail(conn, 'TICKET_INVALID', `ticket is ${verified.reason}`);
      return;
    }
    const room = rooms.getRoom(request.roomId) || (await rooms.hydrate(request.roomId));
    if (!room) {
      metrics.inc('tickets_rejected_total', { reason: 'room-missing' });
      fail(conn, 'TICKET_INVALID', 'room no longer exists');
      return;
    }
    auth.revokeTicket(request.ticket);
    await completeJoin(conn, room, request.name, verified.payload.pid);
  }

  async function handleAuth(conn, message) {
    if (conn.phase === 'joined') {
      fail(conn, 'ALREADY_JOINED', 'this connection is already authenticated');
      return;
    }
    const result = protocol.validateAuth(message);
    if (!result.ok) {
      if (result.code === 'BAD_ROOM_ID') {
        sendError(conn, result.code, result.message);
        return;
      }
      if (result.code === 'AUTH_FAILED') recordAuthFailure(conn, 'malformed-credentials');
      fail(conn, result.code, result.message);
      return;
    }
    const request = result.value;
    if (auth.isAuthLocked(conn.ip)) {
      metrics.inc('auth_locked_total');
      fail(conn, 'AUTH_LOCKED', 'too many failed authentications from this address');
      return;
    }
    if (request.form === 'ticket') {
      await handleTicketAuth(conn, request);
      return;
    }
    await handleProofAuth(conn, request);
  }

  function handleAction(conn, message) {
    if (conn.phase !== 'joined') {
      fail(conn, 'NOT_JOINED', 'join a room before sending runtime messages');
      return;
    }
    const gate = conn.actionLimiter.allow('action');
    if (!gate.allowed) {
      metrics.inc('rate_limit_hits_total', { kind: 'action' });
      logger.warn('action rate limit hit', { connId: conn.id, ip: conn.ip, roomId: conn.roomId });
      fail(conn, 'RATE_LIMIT', 'action rate limit exceeded');
      return;
    }
    const result = protocol.validateAction(message);
    if (!result.ok) {
      sendError(conn, result.code, result.message);
      return;
    }
    const applied = rooms.applyAction(conn.roomId, conn.peerId, result.value);
    if (!applied.ok) {
      fail(conn, applied.code === 'BAD_ACTION' ? 'INTERNAL' : 'NOT_JOINED', applied.message);
    }
  }

  function handleBufferState(conn, message) {
    if (conn.phase !== 'joined') {
      fail(conn, 'NOT_JOINED', 'join a room before sending runtime messages');
      return;
    }
    const result = protocol.validateBufferState(message);
    if (!result.ok) {
      sendError(conn, result.code, result.message);
      return;
    }
    const applied = rooms.applyBufferState(conn.roomId, conn.peerId, result.value);
    if (!applied.ok) {
      fail(conn, applied.code === 'BAD_BUFFER_STATE' ? 'INTERNAL' : 'NOT_JOINED', applied.message);
    }
  }

  function handleLeave(conn) {
    if (conn.phase !== 'joined') {
      fail(conn, 'NOT_JOINED', 'join a room before sending runtime messages');
      return;
    }
    const roomId = conn.roomId;
    const peerId = conn.peerId;
    conn.left = true;
    conn.phase = 'left';
    send(conn, { type: 'LEFT', reason: 'client' });
    rooms.leave(roomId, peerId);
    logger.info('member left', { connId: conn.id, ip: conn.ip, roomId, peerId });
    closeSocket(conn, 1000, 'client left');
  }

  async function handleLegacyJoin(conn, message) {
    if (conn.phase === 'joined') {
      fail(conn, 'ALREADY_JOINED', 'this connection is already authenticated');
      return;
    }
    const result = protocol.validateLegacyJoin(message);
    if (!result.ok) {
      if (result.code === 'BAD_ROOM_ID') {
        sendError(conn, result.code, result.message);
        return;
      }
      recordAuthFailure(conn, 'malformed-legacy-join');
      fail(conn, result.code, result.message);
      return;
    }
    if (auth.isAuthLocked(conn.ip)) {
      metrics.inc('auth_locked_total');
      fail(conn, 'AUTH_LOCKED', 'too many failed authentications from this address');
      return;
    }
    const request = result.value;
    const verifier = { type: 'legacy', value: request.passcodeHash };
    const meta = await rooms.getRoomMeta(request.roomId);
    if (meta) {
      if (!auth.verifierEquals(meta.verifier, verifier)) {
        recordAuthFailure(conn, 'legacy-passcode');
        fail(conn, 'AUTH_FAILED', 'room credentials do not match');
        return;
      }
    } else {
      if (rooms.roomCount() >= config.maxRooms) {
        fail(conn, 'ROOM_CAPACITY', `server room capacity reached (${config.maxRooms} rooms)`);
        return;
      }
      const created = await rooms.createRoom(request.roomId, verifier, {
        salt: crypto.randomBytes(16).toString('base64url'),
        iterations: config.kdfIterations
      });
      if (!created.ok) {
        fail(conn, created.code === 'ROOM_CAPACITY' ? 'ROOM_CAPACITY' : 'INTERNAL', 'unable to create the room');
        return;
      }
    }
    const room = rooms.getRoom(request.roomId) || (await rooms.hydrate(request.roomId));
    if (!room) {
      fail(conn, 'INTERNAL', 'room disappeared during authentication');
      return;
    }
    logger.info('legacy v2 join accepted', { connId: conn.id, ip: conn.ip, roomId: request.roomId });
    await completeJoin(conn, room, request.name, null);
  }

  async function handle(conn, message) {
    switch (message.type) {
      case 'PING':
        return handlePing(conn, message);
      case 'HELLO':
        return handleHello(conn, message);
      case 'AUTH_REQUEST':
        return handleAuthRequest(conn, message);
      case 'AUTH':
        return handleAuth(conn, message);
      case 'ACTION':
        return handleAction(conn, message);
      case 'BUFFER_STATE':
        return handleBufferState(conn, message);
      case 'LEAVE':
        return handleLeave(conn);
      case 'JOIN':
        if (config.allowLegacyAuth) return handleLegacyJoin(conn, message);
        logger.debug('ignoring v2 JOIN (ALLOW_LEGACY_AUTH=0)', { connId: conn.id });
        return undefined;
      default:
        logger.debug('ignoring unknown message type', {
          connId: conn.id,
          type: String(message.type).slice(0, 32)
        });
        return undefined;
    }
  }

  // ------------------------------------------------------------- connection

  function onMessage(conn, data, isBinary) {
    const frame = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (frame.length > config.maxMessageBytes) {
      logger.warn('frame too large', { connId: conn.id, ip: conn.ip, bytes: frame.length });
      fail(conn, 'PAYLOAD_TOO_LARGE', `message exceeds ${config.maxMessageBytes} bytes`);
      return;
    }
    if (isBinary) {
      fail(conn, 'BAD_MESSAGE', 'binary frames are not supported');
      return;
    }
    const gate = conn.msgLimiter.allow('connection');
    if (!gate.allowed) {
      metrics.inc('rate_limit_hits_total', { kind: 'message' });
      logger.warn('message rate limit hit', { connId: conn.id, ip: conn.ip });
      fail(conn, 'RATE_LIMIT', 'message rate limit exceeded');
      return;
    }
    const parsed = protocol.parseMessage(frame.toString('utf8'));
    if (!parsed.ok) {
      fail(conn, parsed.code, parsed.message);
      return;
    }
    const message = parsed.value;
    metrics.inc('messages_total', { type: String(message.type).slice(0, 32) });
    Promise.resolve()
      .then(() => handle(conn, message))
      .catch((err) => {
        logger.error('message handler failed', {
          connId: conn.id,
          type: message.type,
          error: String((err && err.stack) || err)
        });
        fail(conn, 'INTERNAL', 'internal server error');
      });
  }

  function onClose(conn, code) {
    if (!connections.has(conn.id)) return;
    connections.delete(conn.id);
    activeConnections = Math.max(0, activeConnections - 1);
    metrics.setGauge('connections_active', activeConnections);
    if (conn.phase === 'joined' && !conn.left && conn.roomId && conn.peerId) {
      try {
        rooms.leave(conn.roomId, conn.peerId);
      } catch (err) {
        logger.warn('failed to remove member on close', {
          connId: conn.id,
          roomId: conn.roomId,
          error: String((err && err.message) || err)
        });
      }
      logger.info('member disconnected', {
        connId: conn.id,
        ip: conn.ip,
        roomId: conn.roomId,
        peerId: conn.peerId,
        closeCode: code
      });
      return;
    }
    logger.debug('connection closed', { connId: conn.id, ip: conn.ip, closeCode: code, phase: conn.phase });
  }

  wss.on('connection', (ws, req) => {
    metrics.inc('connections_total');
    if (shuttingDown) {
      rejectEarly(ws, 'SERVER_SHUTDOWN', 'server is shutting down');
      return;
    }
    const ip = resolveIp(req);

    if (activeConnections >= config.maxConnections) {
      metrics.inc('rate_limit_hits_total', { kind: 'capacity' });
      logger.warn('connection refused, global capacity reached', { ip, active: activeConnections });
      rejectEarly(ws, 'RATE_LIMIT', `server connection capacity reached (${config.maxConnections})`);
      return;
    }
    const gate = connLimiter.allow(ip);
    if (!gate.allowed) {
      metrics.inc('rate_limit_hits_total', { kind: 'connection' });
      logger.warn('connection rate limit hit', { ip });
      rejectEarly(ws, 'RATE_LIMIT', 'too many new connections from this address');
      return;
    }
    if (auth.isAuthLocked(ip)) {
      metrics.inc('auth_locked_total');
      logger.warn('connection refused, address locked', { ip });
      rejectEarly(ws, 'AUTH_LOCKED', 'too many failed authentications from this address');
      return;
    }

    activeConnections += 1;
    metrics.setGauge('connections_active', activeConnections);

    const conn = {
      id: crypto.randomUUID(),
      ws,
      ip,
      phase: 'init',
      client: '',
      helloName: undefined,
      protocolVersion: config.protocolVersion,
      roomId: null,
      peerId: null,
      name: null,
      left: false,
      msgLimiter: createSlidingWindow({ limit: config.rateLimitPer10s, windowMs: 10000, now }),
      actionLimiter: createSlidingWindow({ limit: config.actionRatePer10s, windowMs: 10000, now })
    };
    connections.set(conn.id, conn);
    logger.debug('connection opened', { connId: conn.id, ip, active: activeConnections });

    ws.on('message', (data, isBinary) => onMessage(conn, data, isBinary));
    ws.on('error', (err) => {
      logger.warn('socket error', { connId: conn.id, ip, error: String((err && err.message) || err) });
    });
    ws.on('close', (code) => onClose(conn, code));
  });

  wss.on('error', (err) => {
    logger.error('websocket server error', { error: String((err && err.message) || err) });
  });

  // ------------------------------------------------------------- lifecycle

  async function listen(port, host) {
    if (shuttingDown) throw new Error('server is shutting down');
    await rooms.init();
    const listenPort = port === undefined ? config.port : port;
    const listenHost = host === undefined ? config.host : host;
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      httpServer.once('error', onError);
      httpServer.listen(listenPort, listenHost, () => {
        httpServer.removeListener('error', onError);
        resolve();
      });
    });
    rooms.startWatchdog();
    ready = true;
    const address = httpServer.address();
    logger.info('server listening', {
      host: address.address,
      port: address.port,
      storage: config.storage,
      protocolVersion: config.protocolVersion,
      legacyAuth: config.allowLegacyAuth
    });
    return { host: address.address, port: address.port };
  }

  /**
   * Graceful shutdown: notify every connection, close sockets, stop timers and
   * flush the storage backend.
   */
  async function close(options2 = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;
    const graceMs = typeof options2.graceMs === 'number' ? options2.graceMs : 1000;
    logger.info('graceful shutdown started', { connections: connections.size, graceMs });

    const open = [...connections.values()];
    for (const conn of open) {
      fail(conn, 'SERVER_SHUTDOWN', 'server is shutting down');
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(graceMs, CLOSE_FLUSH_MS + 50));
      if (typeof timer.unref === 'function') timer.unref();
    });
    for (const conn of open) {
      try {
        conn.ws.terminate();
      } catch (err) {
        /* ignore */
      }
    }
    connections.clear();
    activeConnections = 0;
    metrics.setGauge('connections_active', 0);

    rooms.close();
    auth.close();

    await new Promise((resolve) => {
      let pending = 2;
      let settled = false;
      const done = () => {
        if (settled) return;
        pending -= 1;
        if (pending <= 0) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, Math.max(graceMs, 250));
      if (typeof timer.unref === 'function') timer.unref();
      try {
        wss.close(done);
      } catch (err) {
        done();
      }
      try {
        httpServer.close(done);
      } catch (err) {
        done();
      }
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });

    if (storage && typeof storage.close === 'function') {
      try {
        await storage.close();
      } catch (err) {
        logger.error('storage close failed', { error: String((err && err.message) || err) });
      }
    }
    logger.info('graceful shutdown complete');
  }

  return {
    config,
    logger,
    metrics,
    storage,
    auth,
    rooms,
    httpServer,
    wss,
    listen,
    close,
    isReady: () => ready && !shuttingDown,
    connectionCount: () => connections.size
  };
}

module.exports = { createServer };
