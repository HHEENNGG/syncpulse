/* SyncPulse 2.0 — popup controller.
 * Talks to the service worker only through docs/INTERNAL_API.md §3 messages.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const Inv = globalThis.SyncPulseInvite;
  const ROOM_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;
  const POLL_MS = 2000;

  const CODE_TEXT = {
    AUTH_FAILED: '房间密码不正确',
    AUTH_LOCKED: '认证失败次数过多，请稍后再试',
    ROOM_FULL: '房间人数已满',
    ROOM_CAPACITY: '服务端房间数量已达上限',
    UNSUPPORTED_VERSION: '服务端协议版本不兼容，请升级扩展或服务端',
    TICKET_INVALID: '重连票据已失效，正在重新认证',
    RATE_LIMIT: '操作过于频繁，已被服务端限流',
    SERVER_SHUTDOWN: '服务端正在重启，稍后自动重连',
    BAD_ROOM_ID: '房间号格式不合法',
    NOT_JOINED: '尚未加入房间',
    ALREADY_JOINED: '已经加入房间',
    BAD_MESSAGE: '消息格式错误',
    PAYLOAD_TOO_LARGE: '消息过大',
    INTERNAL: '服务端内部错误'
  };

  let status = null;
  let settings = null;
  let pollTimer = null;
  let busy = false;

  /* ---------- background messaging ---------- */

  function send(msg, timeoutMs = 8000) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'background-timeout' }), timeoutMs);
      try {
        chrome.runtime.sendMessage(msg, (reply) => {
          const err = chrome.runtime.lastError;
          if (err) return finish({ ok: false, error: err.message || 'runtime-error' });
          finish(reply || { ok: false, error: 'no-reply' });
        });
      } catch (err) {
        finish({ ok: false, error: String((err && err.message) || err) });
      }
    });
  }

  function describeError(reply) {
    if (!reply) return '未知错误';
    if (reply.code && CODE_TEXT[reply.code]) return CODE_TEXT[reply.code];
    if (reply.error) return String(reply.error);
    return '未知错误';
  }

  /* ---------- helpers ---------- */

  function formatTime(sec) {
    const total = Number(sec);
    if (!Number.isFinite(total) || total < 0) return '--:--';
    const s = Math.floor(total);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function shortUrl(raw) {
    if (!raw) return '—';
    try {
      const u = new URL(raw);
      const path = u.pathname === '/' ? '' : u.pathname;
      const text = `${u.hostname}${path}${u.search}`;
      return text.length > 46 ? `${text.slice(0, 45)}…` : text;
    } catch {
      const text = String(raw);
      return text.length > 46 ? `${text.slice(0, 45)}…` : text;
    }
  }

  function setHint(el, text, kind) {
    el.textContent = text || '';
    el.classList.toggle('err', kind === 'err');
    el.classList.toggle('ok', kind === 'ok');
  }

  function showError(text) {
    $('errorText').textContent = text;
    $('errorBox').hidden = !text;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  /* ---------- validation ---------- */

  function validateServerUrl() {
    const input = $('serverUrl');
    const value = input.value.trim();
    let ok = false;
    let hint = '';
    if (!value) {
      hint = '请填写服务端地址，例如 wss://sync.example.com';
    } else if (!/^wss?:\/\//i.test(value)) {
      hint = '必须以 ws:// 或 wss:// 开头';
    } else {
      try {
        const u = new URL(value);
        ok = Boolean(u.hostname);
        if (ok && /^ws:\/\//i.test(value) && !/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) {
          hint = '提示：公网服务端应使用 wss://，明文 ws:// 仅限本机或可信内网';
        }
      } catch {
        hint = '服务端地址格式不合法';
      }
    }
    input.classList.toggle('invalid', !ok);
    setHint($('serverHint'), hint, ok ? '' : 'err');
    return ok;
  }

  function validateRoomId() {
    const input = $('roomId');
    const value = input.value.trim();
    const ok = ROOM_ID_RE.test(value);
    input.classList.toggle('invalid', !ok);
    setHint(
      $('roomHint'),
      ok ? '' : value ? '房间号需为 3–40 位字母、数字、- 或 _' : '请填写或随机生成房间号',
      ok ? '' : 'err'
    );
    return ok;
  }

  function validateForm() {
    const urlOk = validateServerUrl();
    const roomOk = validateRoomId();
    $('connectBtn').disabled = busy || !(urlOk && roomOk);
    $('pingBtn').disabled = busy || !urlOk;
    return urlOk && roomOk;
  }

  /* ---------- rendering ---------- */

  function renderBadge(kind, text) {
    const badge = $('badge');
    badge.className = `badge badge-${kind}`;
    badge.textContent = text;
  }

  function renderPeers(roomState) {
    const list = $('peerList');
    list.textContent = '';
    const peers = Array.isArray(roomState?.peers) ? roomState.peers : [];
    if (peers.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '暂无成员';
      list.appendChild(li);
      return;
    }
    for (const peer of peers) {
      const li = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = 'dot';
      if (peer.stalled) dot.style.background = 'var(--err)';
      else if (peer.buffering) dot.style.background = 'var(--warn)';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = peer.name || '成员';
      li.append(dot, name);
      if (peer.stalled) {
        const tag = document.createElement('span');
        tag.className = 'tag tag-stalled';
        tag.textContent = '卡住';
        li.appendChild(tag);
      } else if (peer.buffering) {
        const tag = document.createElement('span');
        tag.className = 'tag tag-buffer';
        tag.textContent = '缓冲中';
        li.appendChild(tag);
      }
      list.appendChild(li);
    }
  }

  function renderRoom() {
    const connected = Boolean(status?.connected);
    const roomState = status?.roomState || null;
    $('roomPanel').hidden = !(connected && roomState);
    $('formPanel').hidden = connected;
    if (connected && roomState) {
      $('roomIdText').textContent = roomState.roomId || status?.config?.roomId || '—';
      const peers = Array.isArray(roomState.peers) ? roomState.peers : [];
      $('peerCount').textContent = `${peers.length} 人`;
      $('rttText').textContent = Number.isFinite(status.rttMs) ? `${Math.round(status.rttMs)} ms` : '—';
      const rate = Number.isFinite(roomState.rate) ? `${roomState.rate}x` : '';
      $('playState').textContent = `${roomState.playing ? '播放中' : '已暂停'}${rate ? ` · ${rate}` : ''}`;
      $('roomUrl').textContent = shortUrl(roomState.url);
      $('roomUrl').title = roomState.url || '';
      $('openVideoBtn').hidden = !/^https?:\/\//i.test(roomState.url || '');
      renderPeers(roomState);
    }
  }

  function renderHeader() {
    const connected = Boolean(status?.connected);
    const connecting = Boolean(status?.connecting);
    const lastError = status?.lastError;
    if (connected) {
      const roomId = status?.roomState?.roomId || status?.config?.roomId || '';
      const peers = Array.isArray(status?.roomState?.peers) ? status.roomState.peers.length : 0;
      $('statusText').textContent = `房间 ${roomId} · ${peers} 人在线`;
      renderBadge('connected', '已连接');
    } else if (connecting) {
      $('statusText').textContent = status?.config?.serverUrl
        ? `正在连接 ${status.config.serverUrl}`
        : '正在连接…';
      renderBadge('connecting', '连接中');
    } else if (lastError) {
      $('statusText').textContent = String(lastError);
      renderBadge('error', '错误');
    } else {
      $('statusText').textContent = '未连接';
      renderBadge('idle', '离线');
    }
    $('disconnectBtn').disabled = busy;
  }

  function renderBoundTab() {
    const el = $('boundTabText');
    if (status?.boundTabUrl) {
      el.textContent = `已绑定：${shortUrl(status.boundTabUrl)}`;
      el.title = status.boundTabUrl;
    } else if (status?.boundTabId != null) {
      el.textContent = `已绑定标签页 #${status.boundTabId}`;
      el.title = '';
    } else {
      el.textContent = '未绑定页面';
      el.title = '';
    }
  }

  function renderSettings() {
    const s = settings || {};
    $('setHud').checked = s.hudEnabled !== false;
    $('setFollow').checked = Boolean(s.autoFollowRoomUrl);
    $('setNotify').checked = s.notifications !== false;
  }

  function renderAll() {
    renderHeader();
    renderRoom();
    renderBoundTab();
    renderSettings();
    validateForm();
  }

  /* ---------- data flow ---------- */

  async function refreshStatus() {
    const reply = await send({ type: 'POPUP_GET_STATUS' });
    if (!reply || reply.ok === false) {
      if (reply && reply.error) showError(`无法获取状态：${reply.error}`);
      return;
    }
    status = reply;
    if (reply.settings) settings = reply.settings;
    if (!reply.connected && reply.lastError) showError(String(reply.lastError));
    renderAll();
  }

  async function refreshVideos() {
    const list = $('videoList');
    if (!status?.connected) {
      list.textContent = '';
      setHint($('videoHint'), '先加入房间，再在视频标签页点底部「绑定当前页」。');
      return;
    }
    if (status.boundTabId == null) {
      list.textContent = '';
      setHint($('videoHint'), '尚未绑定同步页：请切到视频标签页，点底部「绑定当前页」。');
      return;
    }
    const reply = await send({ type: 'POPUP_LIST_VIDEOS' });
    list.textContent = '';
    if (!reply || reply.ok === false) {
      setHint(
        $('videoHint'),
        reply && reply.error === 'no-bound-tab'
          ? '当前没有绑定页面。'
          : '未在绑定页面中找到可同步的视频播放器。'
      );
      return;
    }
    const videos = Array.isArray(reply.videos) ? reply.videos : [];
    if (videos.length === 0) {
      setHint($('videoHint'), '未在绑定页面中找到可同步的视频播放器。');
      return;
    }
    setHint($('videoHint'), videos.length > 1 ? '点击选择要同步的播放器。' : '已自动选择唯一播放器。');
    for (const video of videos) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = video.isPrimary ? 'primary-video' : '';
      btn.dataset.index = String(video.index);
      const main = document.createElement('span');
      main.className = 'v-main';
      const label = video.label || `播放器 ${Number(video.index) + 1}`;
      main.textContent = `${label}${video.isPrimary ? '（当前）' : ''}`;
      const sub = document.createElement('span');
      sub.className = 'v-sub';
      const size = video.width && video.height ? `${Math.round(video.width)}×${Math.round(video.height)}` : '尺寸未知';
      const time = `${formatTime(video.currentTime)} / ${formatTime(video.duration)}`;
      sub.textContent = `${size} · ${time} · ${video.paused ? '已暂停' : '播放中'}`;
      btn.append(main, sub);
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res = await send({ type: 'POPUP_SELECT_VIDEO', index: video.index });
        btn.disabled = false;
        if (!res || res.ok === false) showError(`选择播放器失败：${describeError(res)}`);
        else refreshVideos();
      });
      li.appendChild(btn);
      list.appendChild(li);
    }
  }

  async function refreshTabPicker() {
    const sel = $('tabSelect');
    if (document.activeElement === sel) return; // 用户正在选择时不打断
    const warn = $('bindWarn');
    const reply = await send({ type: 'POPUP_LIST_TABS' });
    const tabs = reply && reply.ok !== false && Array.isArray(reply.tabs) ? reply.tabs : [];
    const current = status?.boundTabId;
    sel.textContent = '';
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = tabs.length ? '— 选择要同步的标签页 —' : '（没有可同步的网页标签页）';
    sel.appendChild(ph);
    for (const t of tabs) {
      const opt = document.createElement('option');
      opt.value = String(t.id);
      opt.textContent = `${(t.title || '').slice(0, 40) || shortUrl(t.url)} · ${shortUrl(t.url)}`;
      opt.title = t.url;
      sel.appendChild(opt);
    }
    sel.value = current != null && tabs.some((t) => t.id === current) ? String(current) : '';
    sel.disabled = !status?.connected;

    const url = status?.boundTabUrl || '';
    const internal = status?.connected && current != null && !/^https?:\/\//i.test(url);
    if (internal) {
      warn.hidden = false;
      warn.textContent = `当前绑定的是浏览器内部页（${url || 'newtab'}），无法注入同步脚本。请在上方下拉框选择视频所在的标签页。`;
    } else if (status?.connected && current == null) {
      warn.hidden = false;
      warn.textContent = '尚未绑定同步页：请在上方下拉框选择视频所在的标签页。';
    } else {
      warn.hidden = true;
      warn.textContent = '';
    }
  }

  async function onPickTab() {
    const sel = $('tabSelect');
    const id = Number(sel.value);
    if (!Number.isInteger(id) || id <= 0) return;
    const reply = await send({ type: 'POPUP_BIND_TAB', tabId: id });
    if (!reply || reply.ok === false) {
      showError(`绑定失败：${describeError(reply)}`);
      return;
    }
    showError('');
    await refreshStatus();
    await refreshVideos();
  }

  async function saveSettings(patch) {
    const merged = { ...(settings || {}), ...patch };
    const reply = await send({ type: 'POPUP_SET_SETTINGS', settings: merged });
    if (!reply || reply.ok === false) {
      showError(`保存设置失败：${describeError(reply)}`);
      renderSettings();
      return;
    }
    settings = reply.settings || merged;
    renderSettings();
  }

  /* ---------- actions ---------- */

  function setBusy(value) {
    busy = value;
    $('connectBtn').textContent = value ? '连接中…' : '加入';
    validateForm();
  }

  async function onConnect() {
    if (busy || !validateForm()) return;
    showError('');
    setHint($('pingResult'), '');
    setBusy(true);
    let tabId;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab?.id;
    } catch {
      tabId = undefined;
    }
    const config = {
      serverUrl: $('serverUrl').value.trim(),
      roomId: $('roomId').value.trim(),
      passcode: $('passcode').value,
      peerName: $('peerName').value.trim() || '观众'
    };
    const reply = await send({ type: 'POPUP_CONNECT', config, tabId }, 20000);
    setBusy(false);
    if (!reply || reply.ok === false) {
      showError(`加入失败：${describeError(reply)}`);
      await refreshStatus();
      return;
    }
    await refreshStatus();
    await refreshVideos();
  }

  async function onDisconnect() {
    if (busy) return;
    setBusy(true);
    const reply = await send({ type: 'POPUP_DISCONNECT' });
    setBusy(false);
    if (!reply || reply.ok === false) showError(`退出失败：${describeError(reply)}`);
    else showError('');
    await refreshStatus();
    await refreshVideos();
  }

  async function onBindTab() {
    if (busy) return;
    let tabId;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab?.id;
    } catch {
      tabId = undefined;
    }
    if (tabId == null) {
      showError('无法获取当前标签页。');
      return;
    }
    setBusy(true);
    const reply = await send({ type: 'POPUP_BIND_TAB', tabId });
    setBusy(false);
    if (!reply || reply.ok === false) {
      showError(`绑定失败：${describeError(reply)}`);
    } else {
      showError('');
    }
    await refreshStatus();
    await refreshVideos();
  }

  async function onPing() {
    if (busy || !validateServerUrl()) return;
    $('pingBtn').disabled = true;
    setHint($('pingResult'), '正在测试…');
    const reply = await send({ type: 'POPUP_PING_SERVER', serverUrl: $('serverUrl').value.trim() }, 12000);
    $('pingBtn').disabled = false;
    if (!reply || reply.ok === false) {
      setHint($('pingResult'), `连接失败：${describeError(reply)}`, 'err');
      return;
    }
    const rtt = Number.isFinite(reply.rttMs) ? `${Math.round(reply.rttMs)} ms` : '未知';
    const version = reply.protocolVersion != null ? `协议 v${reply.protocolVersion}` : '协议版本未知';
    setHint($('pingResult'), `连接正常 · RTT ${rtt} · ${version}`, 'ok');
  }

  async function onCopyInvite() {
    const serverUrl = (status?.config?.serverUrl || $('serverUrl').value || '').trim();
    const roomId = status?.roomState?.roomId || status?.config?.roomId || $('roomId').value.trim();
    if (!serverUrl || !roomId) {
      showError('缺少服务端地址或房间号，无法生成邀请。');
      return;
    }
    const invite = Inv.buildInvite({
      serverUrl,
      roomId,
      hasPasscode: Boolean(status?.config?.hasPasscode)
    });
    const ok = await copyText(invite);
    const btn = $('copyInviteBtn');
    btn.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => {
      btn.textContent = '复制邀请';
    }, 1500);
  }

  function onGenerateRoom() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let id = '';
    for (const b of bytes) id += alphabet[b % alphabet.length];
    $('roomId').value = id;
    validateForm();
  }

  function onTogglePass() {
    const input = $('passcode');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('togglePassBtn').textContent = showing ? '显示' : '隐藏';
  }

  /* ---------- open video / clipboard / logs ---------- */

  function onOpenVideo() {
    const url = status?.roomState?.url;
    if (!url || !/^https?:\/\//i.test(url)) {
      showError('房间暂无可打开的视频链接。');
      return;
    }
    chrome.tabs.create({ url, active: true });
  }

  async function onClipboardJoin() {
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      showError('无法读取剪贴板，请在浏览器设置中允许剪贴板权限后重试。');
      return;
    }
    const parsed = Inv.parseClipboard(text);
    switch (parsed.kind) {
      case 'empty':
        showError('剪贴板为空。');
        return;
      case 'invite':
        $('roomId').value = parsed.room;
        if (parsed.server) $('serverUrl').value = parsed.server;
        if (parsed.pass) $('passcode').value = parsed.pass;
        // 邀请里密码是「请单独告知…」占位提示且本地未填密码 → 不盲目连接，提示先取密码
        if (parsed.passPlaceholder && !$('passcode').value.trim()) {
          setHint($('pingResult'), '已填入房间号与服务器；该房间设有密码，请单独获取并输入后点「加入」。', 'ok');
          return;
        }
        validateForm();
        await onConnect();
        return;
      case 'server':
        $('serverUrl').value = parsed.server;
        validateForm();
        await onConnect();
        return;
      case 'room':
        $('roomId').value = parsed.room;
        validateForm();
        await onConnect();
        return;
      case 'url': {
        let tab = null;
        try {
          tab = await chrome.tabs.create({ url: parsed.url, active: true });
        } catch {
          showError('打开剪贴板中的链接失败。');
          return;
        }
        if (tab && tab.id != null) await send({ type: 'POPUP_BIND_TAB', tabId: tab.id });
        if ($('roomId').value.trim()) {
          validateForm();
          await onConnect();
        } else {
          setHint($('pingResult'), '已打开并绑定该视频，填写房间号后点「加入」即可同步。', 'ok');
        }
        return;
      }
      default:
        showError('无法识别剪贴板内容。支持：邀请文本（房间号：…）、房间号、ws 服务器地址或视频链接。');
    }
  }

  function fmtTime(t) {
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  async function refreshLogs() {
    const reply = await send({ type: 'POPUP_GET_LOGS' });
    const box = $('logBox');
    if (!box || !reply || reply.ok === false || !Array.isArray(reply.logs)) return;
    box.textContent = '';
    const frag = document.createDocumentFragment();
    for (const entry of reply.logs.slice(-100)) {
      const line = document.createElement('div');
      const time = document.createElement('span');
      time.className = 'lg-time';
      time.textContent = '[' + fmtTime(entry.t) + '] ';
      line.appendChild(time);
      const msg = document.createElement('span');
      if (entry.level === 'err') msg.className = 'lg-err';
      else if (entry.level === 'ok') msg.className = 'lg-ok';
      msg.textContent = entry.text;
      line.appendChild(msg);
      frag.appendChild(line);
    }
    box.appendChild(frag);
    box.scrollTop = box.scrollHeight;
  }

  async function onClearLogs() {
    await send({ type: 'POPUP_CLEAR_LOGS' });
    await refreshLogs();
  }

  /* ---------- wiring ---------- */

  function initFormFromStatus() {
    const cfg = status?.config || {};
    if (!$('serverUrl').value) $('serverUrl').value = cfg.serverUrl || 'ws://127.0.0.1:8090';
    if (!$('roomId').value) $('roomId').value = cfg.roomId || '';
    if (!$('peerName').value) $('peerName').value = cfg.peerName || '观众';
  }

  function wire() {
    $('connectBtn').addEventListener('click', onConnect);
    $('disconnectBtn').addEventListener('click', onDisconnect);
    $('bindTabBtn').addEventListener('click', onBindTab);
    $('tabSelect').addEventListener('change', onPickTab);
    $('pingBtn').addEventListener('click', onPing);
    $('genBtn').addEventListener('click', onGenerateRoom);
    $('togglePassBtn').addEventListener('click', onTogglePass);
    $('copyInviteBtn').addEventListener('click', onCopyInvite);
    $('openVideoBtn').addEventListener('click', onOpenVideo);
    $('clipboardBtn').addEventListener('click', onClipboardJoin);
    $('logClearBtn').addEventListener('click', onClearLogs);
    $('errorClose').addEventListener('click', () => showError(''));
    $('optionsBtn').addEventListener('click', () => {
      try {
        chrome.runtime.openOptionsPage();
      } catch {
        chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
      }
    });

    for (const id of ['serverUrl', 'roomId', 'peerName']) {
      $(id).addEventListener('input', validateForm);
    }
    $('setHud').addEventListener('change', (e) => saveSettings({ hudEnabled: e.target.checked }));
    $('setFollow').addEventListener('change', (e) => saveSettings({ autoFollowRoomUrl: e.target.checked }));
    $('setNotify').addEventListener('change', (e) => saveSettings({ notifications: e.target.checked }));
  }

  async function main() {
    wire();
    const [statusReply, settingsReply] = await Promise.all([
      send({ type: 'POPUP_GET_STATUS' }),
      send({ type: 'POPUP_GET_SETTINGS' })
    ]);
    if (statusReply && statusReply.ok !== false) {
      status = statusReply;
      initFormFromStatus();
    } else {
      showError('后台服务未就绪，请重新打开扩展。');
    }
    if (settingsReply && settingsReply.ok !== false && settingsReply.settings) {
      settings = settingsReply.settings;
    } else if (status?.settings) {
      settings = status.settings;
    }
    renderAll();
    await refreshVideos();
    await refreshTabPicker();
    await refreshLogs();
    pollTimer = setInterval(() => {
      if (!busy) { refreshStatus(); refreshTabPicker(); refreshLogs(); }
    }, POLL_MS);
    window.addEventListener('unload', () => clearInterval(pollTimer));
  }

  main();
})();
