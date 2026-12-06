/* SyncPulse 2.0 — MAIN world bridge (classic script, document_start).
 *
 * Runs in the page's MAIN world so it can hook Element.prototype.attachShadow
 * BEFORE any page script runs. Closed shadow roots hide their <video> from the
 * ISOLATED content script (el.shadowRoot === null in every world), so the hook
 * re-opens them: attachShadow({mode:'closed'}) is forwarded as mode:'open'.
 * The element is marked with a DOM attribute (visible across worlds) and a
 * DOM event is dispatched so the ISOLATED script can rescan immediately.
 *
 * Bridge messages (window.postMessage, same frame only):
 *   ISOLATED -> MAIN : {source:'syncpulse-isolated-cmd', cmd:'ping'}
 *   MAIN -> ISOLATED : {source:'syncpulse-main-status', ok:true, version:2}
 *   MAIN -> ISOLATED : {source:'syncpulse-main-event', event:'shadow-opened'}
 */
(function () {
  'use strict';

  if (window.__syncPulseMainBridge) return;
  window.__syncPulseMainBridge = true;

  var VERSION = 2;
  var MARK_ATTR = 'data-syncpulse-shadow';

  function post(msg) {
    try {
      window.postMessage(msg, window.location.origin === 'null' ? '*' : window.location.origin);
    } catch (err) {
      try { window.postMessage(msg, '*'); } catch (err2) { /* ignore */ }
    }
  }

  /* ---- attachShadow hook: closed -> open, mark + notify ---- */
  try {
    var proto = Element.prototype;
    var original = proto.attachShadow;
    if (typeof original === 'function' && !original.__syncPulseHooked) {
      var hooked = function (init) {
        var opts = init && typeof init === 'object' ? init : {};
        var wasClosed = opts.mode === 'closed';
        var root;
        if (wasClosed) {
          var copy = {};
          for (var key in opts) {
            if (Object.prototype.hasOwnProperty.call(opts, key)) copy[key] = opts[key];
          }
          copy.mode = 'open';
          root = original.call(this, copy);
          try {
            this.setAttribute(MARK_ATTR, '1');
            post({ source: 'syncpulse-main-event', event: 'shadow-opened' });
            this.dispatchEvent(new CustomEvent('syncpulse-shadow-opened', { bubbles: true, composed: true }));
          } catch (err) { /* marking must never break the page */ }
        } else {
          root = original.call(this, opts);
        }
        return root;
      };
      hooked.__syncPulseHooked = true;
      proto.attachShadow = hooked;
    }
  } catch (err) {
    /* Some pages freeze Element.prototype; the ISOLATED script still finds
     * videos in open roots, so degrade silently. */
  }

  /* ---- command bridge ---- */
  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.source !== 'syncpulse-isolated-cmd') return;
    if (data.cmd === 'ping') {
      post({ source: 'syncpulse-main-status', ok: true, version: VERSION });
    }
  });

  post({ source: 'syncpulse-main-status', ok: true, version: VERSION });
})();
