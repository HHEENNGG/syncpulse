/* SyncPulse 2.0 — background service worker (classic, MV3).
 *
 * Owns the WebSocket session (docs/PROTOCOL.md v3), persists config/settings/
 * ticket across service-worker recycling, and serves popup/options requests
 * (docs/INTERNAL_API.md §3). Reconnect scheduling uses chrome.alarms so it
 * survives worker shutdown; a periodic PING alarm doubles as keep-alive.
 */
'use strict';

importScripts('lib/syncmath.js', 'lib/config.js', 'lib/protocol.js', 'lib/backoff.js');

const Sync = globalThis.SyncPulseSync;
const Cfg = globalThis.SyncPulseConfig;
const Proto = globalThis.SyncPulseProtocol;
const Backoff = globalThis.SyncPulseBackoff;

const ALARM_RECONNECT = 'sp-reconnect';
const ALARM_PING = 'sp-ping';
const CONNECT_TIMEOUT_MS = 15000;
const PING_SAMPLES_MAX = 8;
const NOTIFY_MIN_GAP_MS = 2000;

/* ---------------- session state ---------------- */

let config = Cfg.sanitizeConfig(Cfg.DEFAULT_CONFIG);
let settings = Cfg.sanitizeSettings(null);
let boundTabId = null;
let boundTabUrl = '';
let ticket = null;
let autoReconnect = false;

let ws = null;
let generation = 0;
let phase = 'idle'; // idle | connecting | authenticating | connected
let lastError = null;
let serverInfo = null;
let peerId = null;
let roomState = null;
let lastSeq = -1;
let clockOffset = 0;
let rttMs = null;
let pingSamples = [];
let clientSeq = 0;
let lastNotifyAt = 0;
let lastAutoOpenUrl = '';
let lastAutoOpenAt = 0;
const AUTO_OPEN_COOLDOWN_MS = 15000;

const backoff = Backoff.create({ baseMs: 1000, maxMs: 30000, factor: 2, jitter: 0.25 });

let connectResolve = null;
let connectTimer = null;

/* ---------------- runtime log (ring buffer for the popup log panel) ---------------- */
const LOG_MAX = 200;
const logBuffer = [];
function logEvent(level, text) {
  logBuffer.push({ t: Date.now(), level: level || 'info', text: String(text) });
  if (logBuffer.length > LOG_MAX) logBuffer.splice(0, logBuffer.length - LOG_MAX);
}

function noop() {}

/* ---------------- storage ---------------- */

async function storageGet(keys) {
  try { return await chrome.storage.local.get(keys); } catch (err) { return {}; }
}

async function storageSet(items) {
  try { await chrome.storage.local.set(items); } catch (err) { /* ignore */ }
}

function persistSession() {
  return storageSet({
    [Cfg.STORAGE_KEYS.CONFIG]: config,
    [Cfg.STORAGE_KEYS.BOUND_TAB]: boundTabId,
    [Cfg.AUTO_RECONNECT_KEY]: autoReconnect
  });
}

let bootPromise = null;
/* 消息处理器一旦改过会话状态，启动时的 storage 快照就不得再覆盖它（竞态防护）。 */
let stateDirty = false;
function loadPersisted() {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const data = await storageGet([
      Cfg.STORAGE_KEYS.CONFIG,
      Cfg.STORAGE_KEYS.SETTINGS,
      Cfg.STORAGE_KEYS.BOUND_TAB,
      Cfg.STORAGE_KEYS.TICKET,
      Cfg.AUTO_RECONNECT_KEY
    ]);
    if (stateDirty) return;
    config = Cfg.sanitizeConfig(data[Cfg.STORAGE_KEYS.CONFIG] || Cfg.DEFAULT_CONFIG);
    settings = Cfg.sanitizeSettings(data[Cfg.STORAGE_KEYS.SETTINGS]);
    boundTabId = typeof data[Cfg.STORAGE_KEYS.BOUND_TAB] === 'number' ? data[Cfg.STORAGE_KEYS.BOUND_TAB] : null;
    ticket = Cfg.sanitizeTicket(data[Cfg.STORAGE_KEYS.TICKET]);
    autoReconnect = data[Cfg.AUTO_RECONNECT_KEY] === true;
    if (boundTabId != null) {
      try {
        const tab = await chrome.tabs.get(boundTabId);
        boundTabUrl = tab.url || '';
      } catch (err) {
        boundTabId = null;
        boundTabUrl = '';
      }
    }
    if (autoReconnect && Cfg.validateConfig(config).ok) connect();
  })();
  return bootPromise;
}

/* ---------------- messaging helpers ---------------- */

function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(msg)); } catch (err) { /* ignore */ }
  }
}

function sendToBoundTab(payload) {
  if (boundTabId == null) return;
  try {
    const p = chrome.tabs.sendMessage(boundTabId, payload);
    if (p && typeof p.catch === 'function') p.catch(noop);
  } catch (err) { /* tab gone */ }
}

function statusPayload() {
  return {
    ok: true,
    connected: phase === 'connected',
    connecting: phase === 'connecting' || phase === 'authenticating',
    lastError,
    config: {
      serverUrl: config.serverUrl,
      roomId: config.roomId,
      peerName: config.peerName,
      hasPasscode: Boolean(config.passcode)
    },
    boundTabId,
    boundTabUrl,
    peerId,
    roomState,
    rttMs,
    clockOffset,
    serverInfo: serverInfo ? { protocolVersion: serverInfo.protocolVersion, maxPeers: serverInfo.maxPeers } : null,
    peers: roomState && Array.isArray(roomState.peers) ? roomState.peers : [],
    settings
  };
}

function broadcastStatus() {
  sendToBoundTab({
    type: 'SYNC_STATUS',
    connected: phase === 'connected',
    isBoundTab: true,
    peerId,
    clockOffset,
    rttMs,
    roomState,
    settings,
    lastError
  });
}

function notify(message) {
  if (!settings.notifications || !chrome.notifications) return;
  const now = Date.now();
  if (now - lastNotifyAt < NOTIFY_MIN_GAP_MS) return;
  lastNotifyAt = now;
  try {
    chrome.notifications.create('sp-' + now, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'SyncPulse 同频',
      message: String(message).slice(0, 200)
    });
  } catch (err) { /* ignore */ }
}

/* ---------------- connect promise (POPUP_CONNECT) ---------------- */

function resolveConnect(result) {
  if (!connectResolve) return;
  const resolve = connectResolve;
  connectResolve = null;
  if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
  resolve(result);
}

function beginConnectPromise() {
  resolveConnect({ ok: false, error: '新的连接请求已发起' });
  return new Promise((resolve) => {
    connectResolve = resolve;
    connectTimer = setTimeout(() => {
      resolveConnect({ ok: false, error: '连接超时，后台将继续重试' });
    }, CONNECT_TIMEOUT_MS);
  });
}

/* ---------------- socket lifecycle ---------------- */

function closeSocket() {
  generation++;
  const socket = ws;
  ws = null;
  if (socket) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try { socket.close(); } catch (err) { /* ignore */ }
  }
}

function stopPingAlarm() {
  try { chrome.alarms.clear(ALARM_PING); } catch (err) { /* ignore */ }
}

function connect() {
  if (!autoReconnect) return;
  if (!Cfg.validateConfig(config).ok) return;
  closeSocket();
  phase = 'connecting';
  logEvent('info', '连接 ' + config.serverUrl + ' · 房间 ' + (config.roomId || '(新)'));
  broadcastStatus();
  const gen = generation;
  let socket;
  try {
    socket = new WebSocket(config.serverUrl);
  } catch (err) {
    lastError = '无法创建 WebSocket：' + String((err && err.message) || err);
    phase = 'idle';
    resolveConnect({ ok: false, code: 'BAD_SERVER_URL', error: lastError });
    broadcastStatus();
    return;
  }
  ws = socket;
  socket.onopen = () => {
    if (gen !== generation) return;
    phase = 'authenticating';
    wsSend(Proto.buildHello({ name: config.peerName }));
  };
  socket.onmessage = (event) => {
    if (gen !== generation) return;
    handleMessage(event);
  };
  socket.onclose = () => {
    if (gen !== generation) return;
    onSocketClosed();
  };
  socket.onerror = () => { /* onclose follows */ };
}

function onSocketClosed() {
  ws = null;
  stopPingAlarm();
  const wasConnected = phase === 'connected';
  logEvent(wasConnected ? 'warn' : 'info', '连接断开' + (autoReconnect ? '，将自动重连' : ''));
  if (wasConnected) {
    roomState = null;
    lastSeq = -1;
    peerId = null;
  }
  if (autoReconnect) {
    phase = 'connecting';
    scheduleReconnect();
  } else {
    phase = 'idle';
  }
  broadcastStatus();
}

function scheduleReconnect() {
  const delay = backoff.next();
  logEvent('info', '将于 ' + Math.round(delay / 1000) + 's 后重连（第 ' + backoff.attempts() + ' 次）');
  try {
    chrome.alarms.create(ALARM_RECONNECT, { when: Date.now() + delay });
  } catch (err) {
    setTimeout(() => { if (autoReconnect && phase !== 'connected') connect(); }, delay);
  }
}

function stopSession(errorText, code) {
  logEvent('err', '连接停止：' + (errorText || code || '未知'));
  autoReconnect = false;
  lastError = errorText || null;
  closeSocket();
  stopPingAlarm();
  try { chrome.alarms.clear(ALARM_RECONNECT); } catch (err) { /* ignore */ }
  phase = 'idle';
  roomState = null;
  lastSeq = -1;
  peerId = null;
  persistSession();
  resolveConnect({ ok: false, code: code || 'STOPPED', error: errorText || '连接已停止' });
  broadcastStatus();
}

function disconnect() {
  logEvent('info', '已退出房间');
  stateDirty = true;
  autoReconnect = false;
  if (phase === 'connected') wsSend(Proto.buildLeave());
  closeSocket();
  stopPingAlarm();
  try { chrome.alarms.clear(ALARM_RECONNECT); } catch (err) { /* ignore */ }
  phase = 'idle';
  lastError = null;
  roomState = null;
  lastSeq = -1;
  peerId = null;
  serverInfo = null;
  pingSamples = [];
  lastAutoOpenUrl = '';
  lastAutoOpenAt = 0;
  rttMs = null;
  clockOffset = 0;
  ticket = null;
  storageSet({ [Cfg.STORAGE_KEYS.TICKET]: null });
  persistSession();
  resolveConnect({ ok: false, error: '已退出房间' });
  broadcastStatus();
}

/* ---------------- inbound protocol ---------------- */

function handleMessage(event) {
  const msg = Proto.parseServerMessage(event.data);
  if (!msg) return;
  switch (msg.type) {
    case 'HELLO_OK': return onHelloOk(msg);
    case 'CHALLENGE': return onChallenge(msg);
    case 'JOINED': return onJoined(msg);
    case 'ROOM_STATE': return onRoomState(msg);
    case 'PONG': return onPong(msg);
    case 'LEFT': return; // membership is carried by ROOM_STATE
    case 'ERROR': return onError(msg);
    default: return;
  }
}

function onHelloOk(msg) {
  const hello = Proto.sanitizeHelloOk(msg);
  if (!hello) return;
  if (hello.protocolVersion !== Proto.PROTOCOL_VERSION) {
    stopSession(Proto.describeError('UNSUPPORTED_VERSION'), 'UNSUPPORTED_VERSION');
    return;
  }
  serverInfo = hello;
  if (Number.isFinite(hello.serverTime)) clockOffset = hello.serverTime - Date.now();
  if (Proto.ticketUsable(ticket, config.roomId, Date.now())) {
    wsSend(Proto.buildAuthTicket({ roomId: config.roomId, name: config.peerName, ticket: ticket.ticket }));
  } else {
    wsSend(Proto.buildAuthRequest(config.roomId));
  }
}

function onChallenge(msg) {
  const challenge = Proto.sanitizeChallenge(msg);
  if (!challenge) {
    stopSession('服务端挑战消息不合法', 'BAD_MESSAGE');
    return;
  }
  const gen = generation;
  Proto.computeProof(config.passcode, challenge, config.roomId)
    .then((result) => {
      if (gen !== generation) return;
      const auth = Proto.buildAuthProof({
        roomId: config.roomId,
        name: config.peerName,
        nonce: challenge.nonce,
        proof: result.proof,
        verifier: challenge.mode === 'create' ? result.verifier : undefined
      });
      if (auth) wsSend(auth);
    })
    .catch(() => {
      if (gen !== generation) return;
      stopSession('本地加密计算失败，请重试', 'AUTH_COMPUTE');
    });
}

function onJoined(msg) {
  const joined = Proto.sanitizeJoined(msg);
  if (!joined) return;
  phase = 'connected';
  logEvent('ok', '已加入房间 ' + config.roomId + '（成员 ' + ((joined.roomState && joined.roomState.peers && joined.roomState.peers.length) || 1) + '）');
  peerId = joined.peerId;
  backoff.reset();
  lastError = null;
  if (Number.isFinite(joined.serverTime)) clockOffset = joined.serverTime - Date.now();
  pingSamples = [];
  if (joined.ticket) {
    ticket = { roomId: config.roomId, ticket: joined.ticket, exp: Date.now() + Proto.TICKET_TTL_MS };
    storageSet({ [Cfg.STORAGE_KEYS.TICKET]: ticket });
  }
  const rs = Proto.sanitizeRoomState(joined.roomState);
  if (rs) {
    roomState = rs;
    lastSeq = rs.seq;
  }
  autoOpenForJoiner(rs);
  try {
    chrome.alarms.create(ALARM_PING, { periodInMinutes: 0.5 });
  } catch (err) { /* ignore */ }
  for (let i = 0; i < 3; i++) {
    setTimeout(() => { if (phase === 'connected') wsSend(Proto.buildPing(Date.now())); }, i * 300);
  }
  resolveConnect({ ok: true });
  broadcastStatus();
}

function onRoomState(msg) {
  const rs = Proto.sanitizeRoomState(msg.state);
  if (!rs || !Sync.isNewerState(rs, lastSeq)) return;
  const previous = roomState;
  roomState = rs;
  lastSeq = rs.seq;
  if (Number.isFinite(msg.serverTime)) {
    // refine offset gently from broadcasts (PING samples remain authoritative)
    const sample = msg.serverTime - Date.now();
    clockOffset = Math.round((clockOffset * 3 + sample) / 4);
  }
  if (previous && settings.notifications) {
    const before = new Map(previous.peers.map((p) => [p.id, p.name]));
    const after = new Map(rs.peers.map((p) => [p.id, p.name]));
    for (const [id, name] of after) {
      if (!before.has(id) && id !== peerId) notify(name + ' 加入了房间');
    }
    for (const [id, name] of before) {
      if (!after.has(id) && id !== peerId) notify(name + ' 离开了房间');
    }
  }
  maybeAutoOpenTab(rs, previous);
  sendToBoundTab({ type: 'ROOM_STATE', roomState: rs, clockOffset, rttMs, serverTime: msg.serverTime });
}

/* When a genuinely new peer joins, open the room's video link in a background
 * tab so existing members converge on the same video. Deduped by URL + cooldown,
 * skipped if the bound tab is already on that video. Never fires on our own join
 * (previous == null) and never rebinds the current tab. */
function maybeAutoOpenTab(rs, previous) {
  if (!settings.autoOpenOnJoin || !previous) return;
  if (!rs.url || !/^https?:\/\//i.test(rs.url)) return;
  const before = new Set(previous.peers.map((p) => p.id));
  const joined = rs.peers.some((p) => p.id !== peerId && !before.has(p.id));
  if (!joined) return;
  if (boundTabUrl && Sync.normalizeMediaUrl(rs.url) === Sync.normalizeMediaUrl(boundTabUrl)) return;
  const now = Date.now();
  if (rs.url === lastAutoOpenUrl && now - lastAutoOpenAt < AUTO_OPEN_COOLDOWN_MS) return;
  lastAutoOpenUrl = rs.url;
  lastAutoOpenAt = now;
  logEvent('info', '新成员加入，后台打开视频 ' + rs.url);
  try { chrome.tabs.create({ url: rs.url, active: false }); } catch (err) { /* ignore */ }
}

/* When WE join a room that is already watching a video, and our bound tab is a
 * browser-internal page (newtab etc.) or unset, open the room's video in a new
 * foreground tab and bind it — so joining lands you straight on the video.
 * Never overrides a real video page the user deliberately bound. */
function autoOpenForJoiner(rs) {
  if (!settings.autoOpenOnJoin) return;
  if (!rs || !rs.url || !/^https?:\/\//i.test(rs.url)) return;
  if (boundTabUrl && Sync.normalizeMediaUrl(rs.url) === Sync.normalizeMediaUrl(boundTabUrl)) return;
  const boundIsReal = typeof boundTabUrl === 'string' && /^https?:\/\//i.test(boundTabUrl);
  if (boundIsReal) return;
  const now = Date.now();
  if (rs.url === lastAutoOpenUrl && now - lastAutoOpenAt < AUTO_OPEN_COOLDOWN_MS) return;
  lastAutoOpenUrl = rs.url;
  lastAutoOpenAt = now;
  logEvent('info', '加入已有房间，自动开片并绑定 ' + rs.url);
  try {
    chrome.tabs.create({ url: rs.url, active: true }, (tab) => {
      if (chrome.runtime.lastError || !tab || tab.id == null) return;
      bindTab(tab.id).catch(() => { /* ignore */ });
    });
  } catch (err) { /* ignore */ }
}

function onPong(msg) {
  const pong = Proto.sanitizePong(msg);
  if (!pong) return;
  pingSamples.push({ t0: pong.t0, t1: pong.t1, t2: pong.t2, t3: Date.now() });
  if (pingSamples.length > PING_SAMPLES_MAX) pingSamples.shift();
  const estimate = Sync.estimateOffset(pingSamples);
  clockOffset = estimate.offsetMs;
  rttMs = estimate.rttMs;
}

function onError(msg) {
  const code = typeof msg.code === 'string' ? msg.code : 'INTERNAL';
  const text = Proto.describeError(code);
  logEvent('err', '服务端错误 ' + code + '：' + text);
  const decision = Proto.reconnectDecision(code, msg.fatal);
  if (decision === 'stop') {
    stopSession(text, code);
    return;
  }
  if (decision === 'challenge') {
    ticket = null;
    storageSet({ [Cfg.STORAGE_KEYS.TICKET]: null });
    closeSocket();
    if (autoReconnect) {
      backoff.reset();
      connect();
    }
    return;
  }
  if (decision === 'backoff') {
    lastError = text;
    closeSocket();
    if (autoReconnect) {
      phase = 'connecting';
      scheduleReconnect();
    } else {
      phase = 'idle';
    }
    broadcastStatus();
    return;
  }
  /* ignore: non-fatal field error, keep the connection */
}

/* ---------------- alarms ---------------- */

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_RECONNECT) {
    loadPersisted().then(() => {
      if (autoReconnect && phase !== 'connected') connect();
    });
  } else if (alarm.name === ALARM_PING) {
    if (phase === 'connected') wsSend(Proto.buildPing(Date.now()));
  }
});

/* ---------------- popup / options requests ---------------- */

async function bindTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  boundTabId = tabId;
  boundTabUrl = tab.url || '';
  logEvent('info', '绑定同步页：' + (boundTabUrl || '(未知)'));
  await storageSet({ [Cfg.STORAGE_KEYS.BOUND_TAB]: boundTabId });
  broadcastStatus();
  return { ok: true, boundTabId };
}

async function forwardToBoundTab(payload) {
  if (boundTabId == null) return { ok: false, error: 'no-bound-tab' };
  try {
    const reply = await chrome.tabs.sendMessage(boundTabId, payload);
    return reply && typeof reply === 'object' ? reply : { ok: false, error: 'no-response' };
  } catch (err) {
    return { ok: false, error: 'tab-unreachable' };
  }
}

function pingServer(serverUrl) {
  return new Promise((resolve) => {
    if (!Cfg.isValidServerUrl(serverUrl)) {
      resolve({ ok: false, error: '服务端地址不合法' });
      return;
    }
    let socket;
    try { socket = new WebSocket(serverUrl); } catch (err) {
      resolve({ ok: false, error: '无法创建连接' });
      return;
    }
    let done = false;
    let hello = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch (err) { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: '探测超时' }), 8000);
    socket.onopen = () => {
      try { socket.send(JSON.stringify(Proto.buildHello({}))); } catch (err) { finish({ ok: false, error: '发送失败' }); }
    };
    socket.onmessage = (event) => {
      const msg = Proto.parseServerMessage(event.data);
      if (!msg) return;
      if (msg.type === 'HELLO_OK') {
        hello = Proto.sanitizeHelloOk(msg);
        try { socket.send(JSON.stringify(Proto.buildPing(Date.now()))); } catch (err) { finish({ ok: false, error: '发送失败' }); }
      } else if (msg.type === 'PONG') {
        const pong = Proto.sanitizePong(msg);
        if (pong && hello) {
          const estimate = Sync.estimateOffset([{ t0: pong.t0, t1: pong.t1, t2: pong.t2, t3: Date.now() }]);
          finish({
            ok: true,
            rttMs: Math.round(estimate.rttMs),
            protocolVersion: hello.protocolVersion,
            serverTime: hello.serverTime
          });
        }
      } else if (msg.type === 'ERROR') {
        finish({ ok: false, code: msg.code, error: Proto.describeError(msg.code) });
      }
    };
    socket.onerror = () => finish({ ok: false, error: '连接失败' });
    socket.onclose = () => finish({ ok: false, error: '连接已关闭' });
  });
}

async function handleRequest(msg, sender) {
  switch (msg.type) {
    case 'POPUP_GET_STATUS':
      await loadPersisted();
      return statusPayload();

    case 'POPUP_GET_LOGS':
      return { ok: true, logs: logBuffer.slice() };

    case 'POPUP_CLEAR_LOGS':
      logBuffer.length = 0;
      return { ok: true };

    case 'POPUP_CONNECT': {
      await loadPersisted();
      const validation = Cfg.validateConfig(msg.config);
      if (!validation.ok) return { ok: false, code: validation.code, error: validation.error };
      stateDirty = true;
      config = Cfg.sanitizeConfig(msg.config);
      autoReconnect = true;
      lastError = null;
      ticket = null;
      await storageSet({ [Cfg.STORAGE_KEYS.TICKET]: null });
      await persistSession();
      if (msg.tabId != null) {
        try { await bindTab(msg.tabId); } catch (err) {
          return { ok: false, error: '绑定的标签页不存在' };
        }
      }
      backoff.reset();
      const promise = beginConnectPromise();
      connect();
      return promise;
    }

    case 'POPUP_DISCONNECT':
      disconnect();
      return { ok: true };

    case 'POPUP_PING_SERVER':
      return pingServer(msg.serverUrl);

    case 'POPUP_GET_SETTINGS':
      await loadPersisted();
      return { ok: true, settings };

    case 'POPUP_SET_SETTINGS': {
      await loadPersisted();
      stateDirty = true;
      settings = Cfg.sanitizeSettings(msg.settings);
      await storageSet({ [Cfg.STORAGE_KEYS.SETTINGS]: settings });
      sendToBoundTab({ type: 'SETTINGS_UPDATED', settings });
      broadcastStatus();
      return { ok: true, settings };
    }

    case 'POPUP_BIND_TAB':
      try { return await bindTab(msg.tabId); } catch (err) {
        return { ok: false, error: '标签页不存在' };
      }

    case 'POPUP_LIST_TABS': {
      try {
        const tabs = await chrome.tabs.query({});
        const list = tabs
          .filter((t) => typeof t.url === 'string' && /^https?:\/\//i.test(t.url))
          .map((t) => ({ id: t.id, title: t.title || t.url, url: t.url }));
        return { ok: true, tabs: list, boundTabId };
      } catch (err) {
        return { ok: false, error: '无法枚举标签页' };
      }
    }

    case 'POPUP_LIST_VIDEOS':
      return forwardToBoundTab({ type: 'LIST_VIDEOS' });

    case 'POPUP_SELECT_VIDEO':
      return forwardToBoundTab({ type: 'SELECT_VIDEO', index: msg.index });

    /* ---- content script messages (INTERNAL_API §5) ---- */

    case 'CONTENT_READY': {
      await loadPersisted();
      const isBoundTab = Boolean(sender.tab && sender.tab.id === boundTabId);
      if (isBoundTab) {
        boundTabUrl = sender.tab.url || boundTabUrl;
        broadcastStatus();
      }
      if (autoReconnect && !ws && phase === 'idle' && Cfg.validateConfig(config).ok) connect();
      const status = statusPayload();
      status.isBoundTab = isBoundTab;
      return status;
    }

    case 'VIDEO_FOUND':
      if (sender.tab && sender.tab.id === boundTabId) {
        boundTabUrl = sender.tab.url || boundTabUrl;
      }
      return { ok: true };

    case 'LOCAL_ACTION': {
      if (!sender.tab || sender.tab.id !== boundTabId) return { ok: false, error: 'not-bound' };
      if (phase !== 'connected') return { ok: false, error: 'not-connected' };
      clientSeq++;
      const action = Proto.buildAction({
        op: msg.op,
        videoTime: msg.videoTime,
        rate: msg.rate,
        url: msg.url,
        title: msg.title,
        clientSeq
      });
      if (action) wsSend(action);
      return { ok: true };
    }

    case 'BUFFER_STATE': {
      if (!sender.tab || sender.tab.id !== boundTabId) return { ok: false, error: 'not-bound' };
      if (phase !== 'connected') return { ok: false, error: 'not-connected' };
      const bufferState = Proto.buildBufferState({
        isBuffering: msg.isBuffering,
        currentTime: msg.currentTime,
        reason: msg.reason
      });
      if (bufferState) wsSend(bufferState);
      return { ok: true };
    }

    default:
      return { ok: false, error: 'unknown-request' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return false;
  if (msg.type.startsWith('POPUP_') || ['CONTENT_READY', 'VIDEO_FOUND', 'LOCAL_ACTION', 'BUFFER_STATE'].includes(msg.type)) {
    handleRequest(msg, sender)
      .then((reply) => { try { sendResponse(reply); } catch (err) { /* port closed */ } })
      .catch((err) => { try { sendResponse({ ok: false, error: String((err && err.message) || err) }); } catch (err2) { /* ignore */ } });
    return true; // async response
  }
  return false;
});

/* ---------------- tab lifecycle ---------------- */

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === boundTabId) {
    boundTabId = null;
    boundTabUrl = '';
    storageSet({ [Cfg.STORAGE_KEYS.BOUND_TAB]: null });
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId === boundTabId && typeof changeInfo.url === 'string') {
    boundTabUrl = changeInfo.url;
  }
});

chrome.runtime.onInstalled.addListener(() => { loadPersisted(); });
chrome.runtime.onStartup.addListener(() => { loadPersisted(); });

loadPersisted();
