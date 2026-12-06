/* SyncPulse 2.0 — HUD (classic script, ISOLATED world).
 *
 * Exposes globalThis.SyncPulseHud.create({position, enabled}) -> instance:
 *   update(state)      state = {connected, connecting, roomId, playing, peers,
 *                               bufferingCount, stalledCount, lastActor,
 *                               lastError, driftSec, videoLabel}
 *   setEnabled(bool) / setPosition(pos) / destroy()
 *
 * Rendered inside an open shadow root on a fixed host element so page CSS
 * cannot leak in. pointer-events:none — the HUD never intercepts player input.
 */
(function (root) {
  'use strict';

  var g = root || (typeof globalThis !== 'undefined' ? globalThis : this);
  if (g.SyncPulseHud) return;

  var POSITIONS = {
    'top-right': 'top:12px;right:12px;',
    'top-left': 'top:12px;left:12px;',
    'bottom-right': 'bottom:12px;right:12px;',
    'bottom-left': 'bottom:12px;left:12px;'
  };

  var CSS = [
    ':host{all:initial;}',
    '.hud{position:fixed;z-index:2147483647;pointer-events:none;',
    '  font:12px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;',
    '  color:#e8eaed;background:rgba(17,19,24,.82);border:1px solid rgba(255,255,255,.12);',
    '  border-radius:10px;padding:8px 12px;min-width:150px;max-width:280px;',
    '  backdrop-filter:blur(6px);box-shadow:0 4px 18px rgba(0,0,0,.35);}',
    '.row{display:flex;align-items:center;gap:6px;white-space:nowrap;}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#9aa0a6;flex:none;}',
    '.dot.on{background:#34a853;}.dot.wait{background:#fbbc04;}.dot.err{background:#ea4335;}',
    '.title{font-weight:600;overflow:hidden;text-overflow:ellipsis;}',
    '.meta{color:#9aa0a6;margin-top:2px;overflow:hidden;text-overflow:ellipsis;}',
    '.warn{color:#fbbc04;}.bad{color:#ea4335;}',
    '.hidden{display:none;}',
    '.toast{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%) scale(.94);',
    '  z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .18s ease,transform .18s ease;',
    '  font:600 18px/1.4 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;',
    '  color:#fff;background:rgba(17,19,24,.88);border:1px solid rgba(255,255,255,.16);',
    '  border-radius:14px;padding:14px 24px;backdrop-filter:blur(8px);',
    '  box-shadow:0 10px 40px rgba(0,0,0,.5);display:flex;align-items:center;gap:12px;max-width:80vw;}',
    '.toast.show{opacity:1;transform:translate(-50%,-50%) scale(1);}',
    '.toast .ico{font-size:24px;line-height:1;flex:none;}',
    '.toast .txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}'
  ].join('\n');

  function esc(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var enabled = opts.enabled !== false;
    var position = POSITIONS[opts.position] ? opts.position : 'top-right';
    var host = null;
    var shadow = null;
    var els = null;
    var toastEl = null;
    var toastTimer = null;
    var destroyed = false;

    function mount() {
      if (destroyed || host) return;
      var parent = document.body || document.documentElement;
      if (!parent) return;
      host = document.createElement('div');
      host.setAttribute('data-syncpulse-hud', '1');
      host.style.cssText = 'position:static;width:0;height:0;overflow:visible;';
      shadow = host.attachShadow({ mode: 'open' });
      var style = document.createElement('style');
      style.textContent = CSS;
      var box = document.createElement('div');
      box.className = 'hud';
      box.setAttribute('style', POSITIONS[position]);
      box.innerHTML =
        '<div class="row"><span class="dot"></span><span class="title">SyncPulse</span></div>' +
        '<div class="meta room"></div>' +
        '<div class="meta state"></div>' +
        '<div class="meta extra hidden"></div>';
      shadow.appendChild(style);
      shadow.appendChild(box);
      toastEl = document.createElement('div');
      toastEl.className = 'toast';
      toastEl.innerHTML = '<span class="ico"></span><span class="txt"></span>';
      shadow.appendChild(toastEl);
      parent.appendChild(host);
      els = {
        box: box,
        dot: box.querySelector('.dot'),
        title: box.querySelector('.title'),
        room: box.querySelector('.room'),
        state: box.querySelector('.state'),
        extra: box.querySelector('.extra')
      };
      box.classList.toggle('hidden', !enabled);
    }

    function update(state) {
      if (destroyed) return;
      mount();
      if (!els || !state || typeof state !== 'object') return;
      var connected = state.connected === true;
      var connecting = state.connecting === true;
      els.dot.className = 'dot' + (connected ? ' on' : connecting ? ' wait' : state.lastError ? ' err' : '');
      els.title.textContent = connected ? 'SyncPulse · 已同步' : connecting ? 'SyncPulse · 连接中' : 'SyncPulse · 未连接';

      var peers = Array.isArray(state.peers) ? state.peers : [];
      var roomText = state.roomId ? '房间 ' + state.roomId + ' · ' + peers.length + ' 人' : '尚未加入房间';
      els.room.textContent = roomText;

      var parts = [];
      if (connected) {
        parts.push(state.playing ? '▶ 播放中' : '⏸ 已暂停');
        if (typeof state.driftSec === 'number' && Number.isFinite(state.driftSec)) {
          parts.push('偏差 ' + (state.driftSec >= 0 ? '+' : '') + state.driftSec.toFixed(2) + 's');
        }
        if (state.bufferingCount > 0) parts.push(state.bufferingCount + ' 人缓冲中');
        if (state.stalledCount > 0) parts.push(state.stalledCount + ' 人卡住');
      }
      els.state.textContent = parts.join(' · ');
      els.state.className = 'meta state' + (state.stalledCount > 0 ? ' warn' : '');

      var extra = '';
      if (state.lastError) extra = String(state.lastError);
      else if (state.lastActor) extra = '最近操作：' + state.lastActor;
      else if (state.videoLabel) extra = String(state.videoLabel);
      els.extra.textContent = extra;
      els.extra.className = 'meta extra' + (state.lastError ? ' bad' : '') + (extra ? '' : ' hidden');
    }

    function setEnabled(value) {
      enabled = value !== false;
      if (destroyed) return;
      mount();
      if (els) els.box.classList.toggle('hidden', !enabled);
    }

    function setPosition(pos) {
      if (!POSITIONS[pos]) return;
      position = pos;
      if (els) els.box.setAttribute('style', POSITIONS[position]);
    }

    /* Centered, auto-fading overlay announcing a peer's action. */
    function toast(text, icon) {
      if (destroyed || !enabled) return;
      mount();
      if (!toastEl) return;
      var label = String(text == null ? '' : text);
      if (!label) return;
      toastEl.querySelector('.ico').textContent = icon ? String(icon) : '🎬';
      toastEl.querySelector('.txt').textContent = label;
      toastEl.classList.add('show');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () {
        toastTimer = null;
        if (toastEl) toastEl.classList.remove('show');
      }, 2600);
    }

    function destroy() {
      destroyed = true;
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
      if (host && host.parentNode) host.parentNode.removeChild(host);
      host = null; shadow = null; els = null; toastEl = null;
    }

    if (enabled) {
      if (document.body) mount();
      else document.addEventListener('DOMContentLoaded', function () { mount(); }, { once: true });
    }

    return { update: update, toast: toast, setEnabled: setEnabled, setPosition: setPosition, destroy: destroy };
  }

  g.SyncPulseHud = { create: create, POSITIONS: Object.keys(POSITIONS) };
})(typeof globalThis !== 'undefined' ? globalThis : this);
