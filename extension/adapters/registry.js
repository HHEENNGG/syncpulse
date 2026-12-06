/* SyncPulse 2.0 — adapter registry + generic HTML5 adapter.
 *
 * Classic script (no ES modules). Loaded FIRST in the ISOLATED content script
 * js array so site adapters can self-register through
 * globalThis.SyncPulseAdapters.register(...).
 *
 * Adapter contract (docs/INTERNAL_API.md §6):
 *   { id, match(loc) -> bool, playerSelector?, extraTrackingParams?,
 *     isAdPlaying?(video) -> bool, getMediaUrl?() -> string, getTitle?() -> string,
 *     onNavigate?(cb) -> void, scoreVideo?(video, rect) -> number }
 * scoreVideo returns an additive bonus in "visible px²" units.
 */
(function (root) {
  'use strict';

  var g = root || (typeof globalThis !== 'undefined' ? globalThis : this);
  var api = g.SyncPulseAdapters;

  if (!api || typeof api.register !== 'function') {
    var adapters = [];
    var MAX_ADAPTERS = 32;

    api = {
      /** Register (or replace) an adapter. Returns true when accepted. */
      register: function (adapter) {
        if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) return false;
        var id = typeof adapter.id === 'string' ? adapter.id.trim() : '';
        if (!id || id.length > 64) return false;
        if (typeof adapter.match !== 'function') return false;
        var normalized = {
          id: id,
          label: typeof adapter.label === 'string' ? adapter.label.slice(0, 64) : id,
          match: adapter.match,
          playerSelector: typeof adapter.playerSelector === 'string' ? adapter.playerSelector : '',
          extraTrackingParams: Array.isArray(adapter.extraTrackingParams)
            ? adapter.extraTrackingParams.filter(function (p) { return typeof p === 'string' && p.length > 0 && p.length <= 64; }).slice(0, 64)
            : [],
          isAdPlaying: typeof adapter.isAdPlaying === 'function' ? adapter.isAdPlaying : function () { return false; },
          getMediaUrl: typeof adapter.getMediaUrl === 'function' ? adapter.getMediaUrl : function () { return typeof location !== 'undefined' ? location.href : ''; },
          getTitle: typeof adapter.getTitle === 'function' ? adapter.getTitle : function () { return typeof document !== 'undefined' ? document.title : ''; },
          onNavigate: typeof adapter.onNavigate === 'function' ? adapter.onNavigate : null,
          scoreVideo: typeof adapter.scoreVideo === 'function' ? adapter.scoreVideo : function () { return 0; }
        };
        for (var i = 0; i < adapters.length; i++) {
          if (adapters[i].id === id) {
            adapters[i] = normalized;
            return true;
          }
        }
        if (adapters.length >= MAX_ADAPTERS) return false;
        adapters.push(normalized);
        return true;
      },

      /** All registered adapters, generic last. */
      all: function () {
        return adapters.slice();
      },

      get: function (id) {
        for (var i = 0; i < adapters.length; i++) {
          if (adapters[i].id === id) return adapters[i];
        }
        return null;
      },

      /**
       * pick(list) — the adapter that applies to the current page, or null.
       * `list` is optional: an array of adapters to search (defaults to the
       * registry) or a location-like object used for matching.
       */
      pick: function (list) {
        var candidates = Array.isArray(list) ? list : adapters;
        var loc = !Array.isArray(list) && list && typeof list === 'object' && typeof list.hostname === 'string'
          ? list
          : (typeof location !== 'undefined' ? location : null);
        var generic = null;
        for (var i = 0; i < candidates.length; i++) {
          var adapter = candidates[i];
          if (!adapter || typeof adapter !== 'object') continue;
          if (adapter.id === 'generic') {
            generic = adapter;
            continue;
          }
          var hit = false;
          try {
            hit = adapter.match(loc) === true;
          } catch (err) {
            hit = false;
          }
          if (hit) return adapter;
        }
        return generic || null;
      },

      /**
       * SPA navigation watcher shared by the site adapters: popstate +
       * hashchange + a low-frequency href poll (content scripts cannot patch
       * the page's own history object from the ISOLATED world).
       */
      watchLocation: function (cb, intervalMs) {
        if (typeof cb !== 'function') return function () {};
        var last = typeof location !== 'undefined' ? location.href : '';
        var period = typeof intervalMs === 'number' && intervalMs >= 200 ? intervalMs : 1000;
        var timer = setInterval(function () {
          var now = typeof location !== 'undefined' ? location.href : '';
          if (now !== last) {
            last = now;
            try {
              cb(now);
            } catch (err) {
              /* a site adapter callback must never break the watcher */
            }
          }
        }, period);
        var onPop = function () {
          var now = typeof location !== 'undefined' ? location.href : '';
          if (now !== last) {
            last = now;
            try {
              cb(now);
            } catch (err) {
              /* ignore */
            }
          }
        };
        if (typeof window !== 'undefined' && window.addEventListener) {
          window.addEventListener('popstate', onPop);
          window.addEventListener('hashchange', onPop);
        }
        return function stop() {
          clearInterval(timer);
          if (typeof window !== 'undefined' && window.removeEventListener) {
            window.removeEventListener('popstate', onPop);
            window.removeEventListener('hashchange', onPop);
          }
        };
      }
    };

    api.generic = null;
    g.SyncPulseAdapters = api;
  }

  /* ---------- built-in generic HTML5 adapter ---------- */

  api.register({
    id: 'generic',
    label: '通用 HTML5',
    match: function () {
      return true;
    },
    playerSelector: 'video',
    extraTrackingParams: [],
    isAdPlaying: function () {
      return false;
    },
    getMediaUrl: function () {
      return typeof location !== 'undefined' ? location.href : '';
    },
    getTitle: function () {
      return typeof document !== 'undefined' ? document.title : '';
    },
    scoreVideo: function () {
      return 0;
    }
  });

  api.generic = api.get('generic');
})(typeof globalThis !== 'undefined' ? globalThis : this);
