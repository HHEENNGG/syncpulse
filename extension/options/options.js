/* SyncPulse 2.0 — options page controller.
 * Settings schema and message names follow docs/INTERNAL_API.md (§2, §3).
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  /* Kept in sync with lib/config.js DEFAULT_SETTINGS; the background sanitizes whatever we send. */
  const DEFAULTS = {
    hudEnabled: true,
    hudPosition: 'top-right',
    actionToast: true,
    autoFollowRoomUrl: false,
    autoOpenOnJoin: true,
    suppressDuringAds: true,
    notifications: true,
    syncIntervalMs: 1000,
    tolerance: { none: 0.08, nudge: 0.35, seek: 1.2, maxNudge: 0.05 }
  };

  const RANGES = {
    none: [0.02, 0.5],
    nudge: [0.1, 2],
    seek: [0.5, 10],
    maxNudge: [0.01, 0.2]
  };

  const POSITIONS = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];

  let settings = structuredCloneSettings(DEFAULTS);

  function structuredCloneSettings(src) {
    return JSON.parse(JSON.stringify(src));
  }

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

  function toast(text, isError) {
    const el = $('toast');
    el.textContent = text;
    el.classList.toggle('err', Boolean(isError));
    el.hidden = !text;
    if (text) setTimeout(() => { el.hidden = true; }, 4000);
  }

  function setSaveHint(text, kind) {
    const el = $('saveHint');
    el.textContent = text || '';
    el.classList.toggle('ok', kind === 'ok');
    el.classList.toggle('err', kind === 'err');
  }

  /* ---------- form <-> settings ---------- */

  function readNumber(id, fallback) {
    const raw = $(id).value;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  }

  function collect() {
    const position = document.querySelector('input[name="hudPosition"]:checked');
    return {
      hudEnabled: $('hudEnabled').checked,
      hudPosition: POSITIONS.includes(position?.value) ? position.value : DEFAULTS.hudPosition,
      actionToast: $('actionToast').checked,
      autoFollowRoomUrl: $('autoFollowRoomUrl').checked,
      autoOpenOnJoin: $('autoOpenOnJoin').checked,
      suppressDuringAds: $('suppressDuringAds').checked,
      notifications: $('notifications').checked,
      syncIntervalMs: Math.min(5000, Math.max(1000, Math.round(readNumber('syncIntervalMs', 1000)))),
      tolerance: {
        none: readNumber('tolNone', DEFAULTS.tolerance.none),
        nudge: readNumber('tolNudge', DEFAULTS.tolerance.nudge),
        seek: readNumber('tolSeek', DEFAULTS.tolerance.seek),
        maxNudge: readNumber('tolMaxNudge', DEFAULTS.tolerance.maxNudge)
      }
    };
  }

  function fill(next) {
    settings = {
      ...DEFAULTS,
      ...next,
      tolerance: { ...DEFAULTS.tolerance, ...(next?.tolerance || {}) }
    };
    $('hudEnabled').checked = Boolean(settings.hudEnabled);
    $('actionToast').checked = Boolean(settings.actionToast);
    const radio = document.querySelector(`input[name="hudPosition"][value="${settings.hudPosition}"]`);
    if (radio) radio.checked = true;
    $('autoFollowRoomUrl').checked = Boolean(settings.autoFollowRoomUrl);
    $('autoOpenOnJoin').checked = Boolean(settings.autoOpenOnJoin);
    $('suppressDuringAds').checked = Boolean(settings.suppressDuringAds);
    $('notifications').checked = Boolean(settings.notifications);
    $('syncIntervalMs').value = String(settings.syncIntervalMs);
    $('syncIntervalOut').textContent = String(settings.syncIntervalMs);
    $('tolNone').value = String(settings.tolerance.none);
    $('tolNudge').value = String(settings.tolerance.nudge);
    $('tolSeek').value = String(settings.tolerance.seek);
    $('tolMaxNudge').value = String(settings.tolerance.maxNudge);
    validate();
  }

  function validate() {
    const t = collect().tolerance;
    const errors = [];
    const ids = { none: 'tolNone', nudge: 'tolNudge', seek: 'tolSeek', maxNudge: 'tolMaxNudge' };
    for (const [key, [min, max]] of Object.entries(RANGES)) {
      const el = $(ids[key]);
      const ok = Number.isFinite(t[key]) && t[key] >= min && t[key] <= max;
      el.classList.toggle('invalid', !ok);
      if (!ok) errors.push(`${key} 需在 ${min}–${max} 之间`);
    }
    if (t.none >= t.nudge) errors.push('必须满足 none < nudge');
    if (t.nudge >= t.seek) errors.push('必须满足 nudge < seek');
    const errEl = $('tolError');
    errEl.textContent = errors.join('；');
    errEl.hidden = errors.length === 0;
    $('saveBtn').disabled = errors.length > 0;
    return errors.length === 0;
  }

  /* ---------- actions ---------- */

  async function save(next) {
    const payload = next || collect();
    setSaveHint('保存中…');
    const reply = await send({ type: 'POPUP_SET_SETTINGS', settings: payload });
    if (!reply || reply.ok === false) {
      const reason = reply?.error || '未知错误';
      setSaveHint(`保存失败：${reason}`, 'err');
      toast(`保存失败：${reason}`, true);
      return false;
    }
    settings = reply.settings || payload;
    fill(settings);
    setSaveHint('已保存', 'ok');
    toast('设置已保存并同步到绑定页面。', false);
    return true;
  }

  async function exportJson() {
    const text = JSON.stringify(collect(), null, 2);
    const area = $('exportArea');
    area.value = text;
    area.hidden = false;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      area.focus();
      area.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
    }
    toast(copied ? '设置 JSON 已复制到剪贴板。' : '已在下方显示设置 JSON，请手动复制。', !copied);
  }

  function wire() {
    $('form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (validate()) save();
    });
    $('exportBtn').addEventListener('click', exportJson);
    $('resetBtn').addEventListener('click', () => {
      fill(structuredCloneSettings(DEFAULTS));
      save(structuredCloneSettings(DEFAULTS));
    });
    $('syncIntervalMs').addEventListener('input', (event) => {
      $('syncIntervalOut').textContent = event.target.value;
    });
    for (const id of ['tolNone', 'tolNudge', 'tolSeek', 'tolMaxNudge']) {
      $(id).addEventListener('input', validate);
    }
  }

  async function main() {
    wire();
    try {
      $('versionText').textContent = chrome.runtime.getManifest().version || '—';
    } catch {
      $('versionText').textContent = '—';
    }
    const reply = await send({ type: 'POPUP_GET_SETTINGS' });
    if (reply && reply.ok !== false && reply.settings) {
      fill(reply.settings);
      setSaveHint('');
    } else {
      fill(structuredCloneSettings(DEFAULTS));
      const reason = reply?.error || '未知错误';
      setSaveHint(`无法读取已保存的设置（${reason}），显示默认值。`, 'err');
    }
  }

  main();
})();
