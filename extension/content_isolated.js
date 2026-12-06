/* SyncPulse 2.0 — ISOLATED world content script.
 *
 * Responsibilities (docs/INTERNAL_API.md §4–§6):
 *   - discover candidate <video> elements (incl. open shadow roots; the MAIN
 *     world bridge re-opens closed ones) and pick the primary player
 *   - report local user actions / buffering to the background service worker
 *   - apply authoritative room state: play/pause/seek/rate with drift control
 *   - render the HUD, follow room URL when enabled, handle manual selection
 *
 * Depends on classic scripts loaded before it in the manifest js array:
 *   lib/syncmath.js, lib/config.js, lib/protocol.js, adapters/*, content_hud.js
 */
(function () {
  'use strict';

  if (window.__syncPulseIsolated) return;
  window.__syncPulseIsolated = true;

  var Sync = globalThis.SyncPulseSync;
  var Cfg = globalThis.SyncPulseConfig;
  var Proto = globalThis.SyncPulseProtocol;
  var Adapters = globalThis.SyncPulseAdapters;
  var HudApi = globalThis.SyncPulseHud;
  if (!Sync || !Cfg || !Adapters) return;

  var SUPPRESS_MS = 400;         // fallback echo-suppression window after remote apply
  var BUFFER_DEBOUNCE_MS = 300;  // waiting -> buffering grace period
  var STALL_AFTER_MS = 8000;     // frozen currentTime while playing -> stall
  var FOLLOW_COOLDOWN_MS = 10000;
  var FOLLOW_GRACE_MS = 3000;    // let a freshly loaded SPA settle before auto-navigating
  var RESCAN_DEBOUNCE_MS = 500;

  /* ---------------- state ---------------- */

  var state = {
    connected: false,
    isBoundTab: false,
    peerId: null,
    clockOffset: 0,
    rttMs: null,
    roomState: null,
    lastSeq: -1,
    settings: Cfg.sanitizeSettings(null),
    lastError: null
  };

  var adapter = Adapters.pick() || Adapters.generic;
  var candidates = [];
  var primary = null;
  var primaryBindings = [];
  var suppressUntil = 0;
  var internalRateChange = false;
  /* 一次性回声标志：远端应用引发的 play/pause/seeked 事件只消费标志，不上行。
   * 比长时间窗更精确——稳态微调（nudge）不再吞掉用户的本地操作。 */
  var expect = { play: false, pause: false, seeked: false };
  var pendingPlay = false;
  var manualMap = {};
  var hud = null;
  var syncTimer = null;
  var bufferTimer = null;
  var rescanTimer = null;
  var isBuffering = false;
  var adActive = false;
  var stall = { time: -1, since: 0, reported: false };
  var lastFollow = { url: '', at: 0 };
  var lastToast = { actor: '', seq: -1 };
  var pageLoadedAt = Date.now();
  var lastFoundKey = '';
  var tickCount = 0;

  function noop() {}

  function send(msg) {
    try {
      var p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(noop);
    } catch (err) { /* extension context invalidated */ }
  }

  function suppress() {
    suppressUntil = Date.now() + SUPPRESS_MS;
  }

  function suppressed() {
    return Date.now() < suppressUntil;
  }

  /* ---------------- media metadata ---------------- */

  function mediaUrl() {
    try {
      var url = adapter && typeof adapter.getMediaUrl === 'function' ? adapter.getMediaUrl() : location.href;
      return typeof url === 'string' && url ? url : location.href;
    } catch (err) {
      return location.href;
    }
  }

  function mediaTitle() {
    try {
      var title = adapter && typeof adapter.getTitle === 'function' ? adapter.getTitle() : document.title;
      return String(title || document.title || '').slice(0, Cfg.MAX_TITLE_LEN);
    } catch (err) {
      return String(document.title || '').slice(0, Cfg.MAX_TITLE_LEN);
    }
  }

  function extraParams() {
    return adapter && Array.isArray(adapter.extraTrackingParams) ? adapter.extraTrackingParams : [];
  }

  /* ---------------- video discovery ---------------- */

  function walk(node, out, seen) {
    if (!node) return;
    var children = node.children;
    if (!children) return;
    for (var i = 0; i < children.length; i++) {
      var el = children[i];
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.tagName === 'VIDEO') out.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, out, seen);
      walk(el, out, seen);
    }
  }

  function collectVideos() {
    var out = [];
    var seen = new Set();
    try {
      walk(document.documentElement, out, seen);
    } catch (err) { /* ignore */ }
    return out;
  }

  function visibleArea(el) {
    try {
      var r = el.getBoundingClientRect();
      var w = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
      var h = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
      if (w <= 0 || h <= 0) return { area: 0, rect: r };
      var cs = window.getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return { area: 0, rect: r };
      return { area: w * h, rect: r };
    } catch (err) {
      return { area: 0, rect: { width: 0, height: 0 } };
    }
  }

  function scoreVideo(el) {
    var v = visibleArea(el);
    var score = v.area;
    try {
      if (adapter && typeof adapter.scoreVideo === 'function') score += adapter.scoreVideo(el, v.rect) || 0;
    } catch (err) { /* ignore */ }
    if (!el.paused && !el.ended) score += v.area * 0.25;
    if (el.readyState >= 2) score += v.area * 0.1;
    return score;
  }

  function manualChoice() {
    var entry = manualMap[location.origin];
    if (!entry || typeof entry !== 'object') return null;
    if (entry.selector) {
      try {
        var el = document.querySelector(entry.selector);
        if (el && el.tagName === 'VIDEO' && candidates.indexOf(el) >= 0) return el;
      } catch (err) { /* bad selector */ }
    }
    if (Number.isFinite(entry.index) && entry.index >= 0 && entry.index < candidates.length) {
      return candidates[entry.index];
    }
    return null;
  }

  function discover() {
    candidates = collectVideos();
    var chosen = manualChoice();
    if (!chosen && candidates.length > 0) {
      var best = null;
      var bestScore = -Infinity;
      for (var i = 0; i < candidates.length; i++) {
        var s = scoreVideo(candidates[i]);
        if (s > bestScore) { bestScore = s; best = candidates[i]; }
      }
      if (bestScore > 0) chosen = best;
    }
    if (chosen !== primary) setPrimary(chosen);
    else if (primary) reportFound();
  }

  function scheduleRescan() {
    if (rescanTimer) return;
    rescanTimer = setTimeout(function () {
      rescanTimer = null;
      discover();
    }, RESCAN_DEBOUNCE_MS);
  }

  function reportFound() {
    if (!primary) return;
    var url = mediaUrl();
    var title = mediaTitle();
    var key = url + '|' + title + '|' + candidates.length;
    if (key === lastFoundKey) return;
    lastFoundKey = key;
    send({ type: 'VIDEO_FOUND', url: url, title: title, videoCount: candidates.length });
  }

  /* ---------------- primary player bindings ---------------- */

  function bind(el, type, fn) {
    el.addEventListener(type, fn);
    primaryBindings.push({ el: el, type: type, fn: fn });
  }

  function unbindPrimary() {
    for (var i = 0; i < primaryBindings.length; i++) {
      var b = primaryBindings[i];
      try { b.el.removeEventListener(b.type, b.fn); } catch (err) { /* ignore */ }
    }
    primaryBindings = [];
  }

  function setPrimary(video) {
    unbindPrimary();
    primary = video || null;
    isBuffering = false;
    adActive = false;
    expect.play = false; expect.pause = false; expect.seeked = false;
    pendingPlay = false;
    stall = { time: -1, since: 0, reported: false };
    if (bufferTimer) { clearTimeout(bufferTimer); bufferTimer = null; }
    if (!primary) { updateHud(); return; }

    bind(primary, 'play', function () {
      if (expect.play) { expect.play = false; return; }
      if (primary && primary.seeking) { pendingPlay = true; return; } // seek 完成后带正确时间上行
      localAction('play');
    });
    bind(primary, 'pause', function () {
      if (expect.pause) { expect.pause = false; return; }
      if (primary && primary.ended) return; // ended fires pause too
      localAction('pause');
    });
    bind(primary, 'seeked', function () {
      if (expect.seeked) { expect.seeked = false; return; }
      if (pendingPlay) { pendingPlay = false; localAction('play'); return; }
      localAction('seek');
    });
    bind(primary, 'ratechange', function () {
      if (internalRateChange) return;
      localAction('rate');
    });
    bind(primary, 'waiting', function () {
      if (bufferTimer) clearTimeout(bufferTimer);
      bufferTimer = setTimeout(function () {
        bufferTimer = null;
        if (!primary || primary.paused) return;
        if (primary.readyState < 3) setBuffering(true, adActive ? 'ad' : 'buffer');
      }, BUFFER_DEBOUNCE_MS);
    });
    var clearBuffer = function () {
      if (bufferTimer) { clearTimeout(bufferTimer); bufferTimer = null; }
      if (isBuffering) setBuffering(false, adActive ? 'ad' : 'buffer');
    };
    bind(primary, 'playing', clearBuffer);
    bind(primary, 'canplay', clearBuffer);
    bind(primary, 'emptied', function () {
      if (bufferTimer) { clearTimeout(bufferTimer); bufferTimer = null; }
      isBuffering = false;
    });

    reportFound();
    updateHud();
  }

  /* ---------------- local -> background ---------------- */

  function localAction(op) {
    if (!state.connected || !state.isBoundTab || !primary) return;
    if (suppressed()) return;
    if (adActive) return; // actions during ads are never authoritative
    var msg = {
      type: 'LOCAL_ACTION',
      op: op,
      videoTime: primary.currentTime,
      rate: primary.playbackRate,
      url: mediaUrl(),
      title: mediaTitle()
    };
    send(msg);
  }

  function setBuffering(flag, reason) {
    if (!state.connected || !state.isBoundTab || !primary) { isBuffering = flag; return; }
    if (flag === isBuffering && reason !== 'ad') return;
    isBuffering = flag;
    send({
      type: 'BUFFER_STATE',
      isBuffering: flag,
      currentTime: primary.currentTime,
      reason: reason || 'buffer'
    });
  }

  function updateAdState() {
    if (!primary || !state.settings.suppressDuringAds) {
      if (adActive) { adActive = false; if (isBuffering) setBuffering(false, 'ad'); }
      return;
    }
    var nowAd = false;
    try { nowAd = adapter && typeof adapter.isAdPlaying === 'function' ? adapter.isAdPlaying(primary) === true : false; } catch (err) { nowAd = false; }
    if (nowAd === adActive) return;
    adActive = nowAd;
    setBuffering(nowAd, 'ad');
  }

  function checkStall() {
    if (!primary || primary.paused || adActive || isBuffering) {
      if (stall.reported && primary && !primary.paused) { /* keep until time moves */ }
      stall.time = -1;
      stall.since = 0;
      return;
    }
    var t = primary.currentTime;
    var now = Date.now();
    if (t !== stall.time) {
      stall.time = t;
      stall.since = now;
      if (stall.reported) {
        stall.reported = false;
        setBuffering(false, 'stall');
      }
      return;
    }
    if (!stall.reported && stall.since > 0 && now - stall.since >= STALL_AFTER_MS && primary.readyState >= 2) {
      stall.reported = true;
      setBuffering(true, 'stall');
    }
  }

  /* ---------------- remote -> player ---------------- */

  function safePlay() {
    if (!primary || !primary.paused) return;
    expect.play = true;
    suppress();
    try {
      var p = primary.play();
      if (p && typeof p.catch === 'function') p.catch(function () { expect.play = false; });
    } catch (err) { expect.play = false; /* autoplay policy */ }
  }

  function safePause() {
    if (!primary || primary.paused) return;
    expect.pause = true;
    suppress();
    try { primary.pause(); } catch (err) { expect.pause = false; /* ignore */ }
  }

  function safeSeek(target) {
    if (!primary) return;
    var max = Number.isFinite(primary.duration) && primary.duration > 0 ? primary.duration : Sync.MAX_VIDEO_TIME;
    var t = Math.max(0, Math.min(target, max));
    if (Math.abs(primary.currentTime - t) < 0.05) return;
    expect.seeked = true;
    suppress();
    try { primary.currentTime = t; } catch (err) { expect.seeked = false; /* ignore */ }
  }

  function safeRate(rate) {
    if (!primary) return;
    var r = Sync.clampRate(rate);
    if (Math.abs(primary.playbackRate - r) < 0.001) return;
    internalRateChange = true;
    try { primary.playbackRate = r; } catch (err) { /* ignore */ }
    setTimeout(function () { internalRateChange = false; }, 250);
  }

  function readFollowedUrl() {
    try { return sessionStorage.getItem('syncPulseFollowedUrl') || ''; } catch (err) { return ''; }
  }

  function followRoomUrl(rs) {
    if (!state.settings.autoFollowRoomUrl || !rs.url) return;
    if (!state.connected || !state.isBoundTab) return;
    var roomUrl = Sync.normalizeMediaUrl(rs.url, extraParams());
    var localUrl = Sync.normalizeMediaUrl(mediaUrl(), extraParams());
    if (!roomUrl || roomUrl === localUrl) return;
    /* 已经为这个完全相同的房间 URL 导航过（sessionStorage 跨同源刷新持久）：
     * 不再重复跳转，避免规范化不一致导致的反复刷新循环。 */
    if (rs.url === readFollowedUrl()) return;
    var now = Date.now();
    if (now - pageLoadedAt < FOLLOW_GRACE_MS) return;   // 页面刚加载，先让 SPA 稳定
    if (now - lastFollow.at < FOLLOW_COOLDOWN_MS) return;
    lastFollow = { url: rs.url, at: now };
    try { sessionStorage.setItem('syncPulseFollowedUrl', rs.url); } catch (err) { /* ignore */ }
    try { location.assign(rs.url); } catch (err) { /* ignore */ }
  }

  function applyRoomState() {
    var rs = state.roomState;
    if (!state.connected || !state.isBoundTab || !rs || !primary) return;
    followRoomUrl(rs);
    if (adActive) return; // never fight an ad

    var serverNow = Date.now() + state.clockOffset;
    if (rs.resumeAt && rs.resumeAt > serverNow) {
      safePause(); // hold until the coordinated resume moment
      return;
    }

    var target = Sync.projectTime(rs, serverNow);
    if (rs.playing) {
      /* The acting peer is the reference: never chase our own echo, otherwise a
         local rate/seek change is fought by the stale room state before it round-trips. */
      if (rs.lastActorId && state.peerId && rs.lastActorId === state.peerId) return;
      var diff = target - primary.currentTime;
      var d = Sync.classifyDrift(diff, state.settings.tolerance);
      if (d.mode === 'seek') {
        safeSeek(target);
        safeRate(rs.rate);
      } else if (d.mode === 'nudge') {
        safeRate(rs.rate * d.rateFactor);
      } else {
        safeRate(rs.rate);
      }
      safePlay();
    } else {
      safePause();
      if (Math.abs(target - primary.currentTime) >= state.settings.tolerance.seek) safeSeek(target);
      safeRate(rs.rate);
    }
  }

  /* ---------------- HUD ---------------- */

  function ensureHud() {
    if (!HudApi || typeof HudApi.create !== 'function') return;
    if (!hud) {
      hud = HudApi.create({ position: state.settings.hudPosition, enabled: state.settings.hudEnabled });
    }
  }

  function updateHud() {
    ensureHud();
    if (!hud) return;
    // Hide the corner HUD entirely until we are actually in a room.
    hud.setEnabled(state.connected && state.settings.hudEnabled);
    var rs = state.roomState;
    var driftSec = null;
    if (state.connected && rs && primary) {
      driftSec = Sync.projectTime(rs, Date.now() + state.clockOffset) - primary.currentTime;
    }
    var peers = rs && Array.isArray(rs.peers) ? rs.peers : [];
    var bufferingCount = 0;
    var stalledCount = 0;
    for (var i = 0; i < peers.length; i++) {
      if (peers[i].buffering) bufferingCount++;
      if (peers[i].stalled) stalledCount++;
    }
    hud.update({
      connected: state.connected,
      connecting: !state.connected && !state.lastError && state.isBoundTab,
      roomId: rs ? rs.roomId : '',
      playing: rs ? rs.playing : false,
      peers: peers,
      bufferingCount: bufferingCount,
      stalledCount: stalledCount,
      lastActor: rs ? rs.lastActor : '',
      lastError: state.lastError,
      driftSec: driftSec,
      videoLabel: primary ? '主播放器 ' + (candidates.indexOf(primary) + 1) + '/' + candidates.length : ''
    });
  }

  /* ---------------- centered action toast ---------------- */

  function actionIcon(text) {
    if (/暂停$/.test(text)) return '⏸';
    if (/跳转$/.test(text)) return '⏩';
    if (/x$/.test(text)) return '🔊';
    if (/播放$/.test(text)) return '▶';
    return '🎬';
  }

  /* Announce a peer's action in a centered overlay. Skips our own actions,
   * buffering notices, join/leave broadcasts (unchanged lastActor), and the
   * stale action present in the first state we receive on joining. */
  function maybeToast(rs) {
    if (!rs) return;
    var prev = lastToast.actor;
    var isFirst = lastToast.seq === -1;
    lastToast = { actor: rs.lastActor || '', seq: rs.seq };
    if (isFirst || !rs.lastActor || rs.lastActor === prev) return;
    if (!state.settings.actionToast || !state.settings.hudEnabled) return;
    if (rs.lastActorId && state.peerId && rs.lastActorId === state.peerId) return;
    if (/缓冲中$/.test(rs.lastActor)) return;
    ensureHud();
    if (hud && typeof hud.toast === 'function') hud.toast(rs.lastActor, actionIcon(rs.lastActor));
  }

  /* ---------------- sync loop ---------------- */

  function tick() {
    tickCount++;
    if (!primary || !primary.isConnected) discover();
    else if (tickCount % 5 === 0) discover(); // periodic rescan for late players
    updateAdState();
    checkStall();
    applyRoomState();
    updateHud();
  }

  function startSyncTimer() {
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = setInterval(tick, state.settings.syncIntervalMs);
  }

  /* ---------------- status application ---------------- */

  function applySettings(raw) {
    var next = Cfg.sanitizeSettings(raw);
    var intervalChanged = next.syncIntervalMs !== state.settings.syncIntervalMs;
    var hudChanged = next.hudEnabled !== state.settings.hudEnabled || next.hudPosition !== state.settings.hudPosition;
    state.settings = next;
    if (intervalChanged) startSyncTimer();
    if (hud) {
      if (hudChanged) {
        hud.setEnabled(state.connected && next.hudEnabled);
        hud.setPosition(next.hudPosition);
      }
    } else {
      ensureHud();
      if (hud) { hud.setEnabled(state.connected && next.hudEnabled); hud.setPosition(next.hudPosition); }
    }
  }

  function applyRoomStateMessage(raw, clockOffset, rttMs) {
    var rs = Proto && typeof Proto.sanitizeRoomState === 'function' ? Proto.sanitizeRoomState(raw) : null;
    if (!rs) return;
    if (!Sync.isNewerState(rs, state.lastSeq)) return;
    state.lastSeq = rs.seq;
    state.roomState = rs;
    if (typeof clockOffset === 'number' && Number.isFinite(clockOffset)) state.clockOffset = clockOffset;
    if (typeof rttMs === 'number' && Number.isFinite(rttMs)) state.rttMs = rttMs;
    applyRoomState();
    updateHud();
    maybeToast(rs);
  }

  function applyStatus(msg) {
    if (!msg || typeof msg !== 'object') return;
    state.connected = msg.connected === true;
    state.isBoundTab = msg.isBoundTab === true;
    if (typeof msg.peerId === 'string' && msg.peerId) state.peerId = msg.peerId;
    if (typeof msg.clockOffset === 'number' && Number.isFinite(msg.clockOffset)) state.clockOffset = msg.clockOffset;
    if (typeof msg.rttMs === 'number' && Number.isFinite(msg.rttMs)) state.rttMs = msg.rttMs;
    state.lastError = typeof msg.lastError === 'string' && msg.lastError ? msg.lastError : null;
    if (msg.settings) applySettings(msg.settings);
    if (msg.roomState) {
      var rs = Proto.sanitizeRoomState(msg.roomState);
      if (rs && Sync.isNewerState(rs, state.lastSeq)) {
        state.lastSeq = rs.seq;
        state.roomState = rs;
      }
    } else if (!state.connected) {
      state.roomState = null;
      state.lastSeq = -1;
    }
    if (!state.connected) {
      isBuffering = false;
      adActive = false;
    }
    updateHud();
  }

  /* ---------------- manual selection ---------------- */

  function videoDescriptors() {
    var out = [];
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      var r = el.getBoundingClientRect();
      out.push({
        index: i,
        label: '播放器 ' + (i + 1) + '（' + Math.round(r.width) + '×' + Math.round(r.height) + (el.paused ? ' · 已暂停' : ' · 播放中') + '）',
        width: Math.round(r.width),
        height: Math.round(r.height),
        currentTime: el.currentTime,
        duration: Number.isFinite(el.duration) ? el.duration : 0,
        paused: el.paused,
        isPrimary: el === primary
      });
    }
    return out;
  }

  function selectVideo(index) {
    if (!Number.isFinite(index) || index < 0 || index >= candidates.length) return false;
    var el = candidates[index];
    manualMap[location.origin] = { index: index, selector: '' };
    try {
      chrome.storage.local.set({ syncPulseManualVideo: Cfg.sanitizeManualVideoMap(manualMap) });
    } catch (err) { /* ignore */ }
    setPrimary(el);
    return true;
  }

  /* ---------------- message listeners ---------------- */

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return false;
    switch (msg.type) {
      case 'SYNC_STATUS':
        applyStatus(msg);
        return false;
      case 'ROOM_STATE':
        applyRoomStateMessage(msg.roomState, msg.clockOffset, msg.rttMs);
        return false;
      case 'SETTINGS_UPDATED':
        applySettings(msg.settings);
        updateHud();
        return false;
      case 'LIST_VIDEOS':
        discover();
        sendResponse({ ok: true, videos: videoDescriptors(), primaryIndex: primary ? candidates.indexOf(primary) : -1 });
        return false;
      case 'SELECT_VIDEO':
        discover();
        if (selectVideo(msg.index)) sendResponse({ ok: true });
        else sendResponse({ ok: false, error: 'invalid-index' });
        return false;
      default:
        return false;
    }
  });

  /* MAIN world bridge: closed shadow roots were re-opened -> rescan */
  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.source === 'syncpulse-main-event' && data.event === 'shadow-opened') scheduleRescan();
  });
  document.addEventListener('syncpulse-shadow-opened', function () { scheduleRescan(); });

  /* ---------------- boot ---------------- */

  function boot() {
    try {
      chrome.storage.local.get([Cfg.STORAGE_KEYS.MANUAL_VIDEO]).then(function (stored) {
        manualMap = Cfg.sanitizeManualVideoMap(stored && stored[Cfg.STORAGE_KEYS.MANUAL_VIDEO]);
        discover();
      }).catch(function () { discover(); });
    } catch (err) {
      discover();
    }

    startSyncTimer();
    ensureHud();

    if (adapter && typeof adapter.onNavigate === 'function') {
      try {
        adapter.onNavigate(function () {
          lastFoundKey = '';
          scheduleRescan();
          setTimeout(reportFound, RESCAN_DEBOUNCE_MS + 100);
        });
      } catch (err) { /* ignore */ }
    }

    try {
      var observer = new MutationObserver(function () { scheduleRescan(); });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch (err) { /* ignore */ }

    window.addEventListener('pagehide', function () {
      if (syncTimer) clearInterval(syncTimer);
      if (hud) hud.destroy();
    });

    try {
      window.postMessage({ source: 'syncpulse-isolated-cmd', cmd: 'ping' }, '*');
    } catch (err) { /* ignore */ }

    /* Ask the background for the current status (service-worker rebuild path). */
    try {
      chrome.runtime.sendMessage({ type: 'CONTENT_READY', url: location.href, title: document.title })
        .then(function (reply) { if (reply && reply.ok !== false) applyStatus(reply); })
        .catch(noop);
    } catch (err) { /* ignore */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
