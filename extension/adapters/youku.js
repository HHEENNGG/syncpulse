/* SyncPulse 2.0 — Youku adapter (classic script, self-registering). */
(function () {
  'use strict';

  var api = typeof globalThis !== 'undefined' ? globalThis.SyncPulseAdapters : null;
  if (!api || typeof api.register !== 'function') return;

  function hostname(loc) {
    return (loc && typeof loc.hostname === 'string' ? loc.hostname : '').toLowerCase();
  }

  function isVisible(el) {
    try {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      var cs = window.getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
    } catch (err) {
      return false;
    }
  }

  function textOf(selector) {
    try {
      var el = document.querySelector(selector);
      return el && el.textContent ? el.textContent.trim() : '';
    } catch (err) {
      return '';
    }
  }

  function stripSuffix(title) {
    return String(title || '').replace(/\s*[-_]\s*优酷\s*$/i, '').trim();
  }

  api.register({
    id: 'youku',
    label: '优酷',

    match: function (loc) {
      var h = hostname(loc);
      return h === 'youku.com' || h.endsWith('.youku.com');
    },

    playerSelector: '.youku-player video, .kui-player video, #player video, video',

    extraTrackingParams: ['spm', 'scm', 'from', 'sharefrom', 'sharekey', 'vd_source', 'id_'],

    isAdPlaying: function (video) {
      try {
        if (video && video.closest && video.closest('.youku-player-ad, .kui-player-ad, .ad-player')) return true;
        var nodes = document.querySelectorAll('.youku-player-ad, .kui-player-ad, .ad-player, .youku-ad-layer');
        for (var i = 0; i < nodes.length; i++) {
          if (isVisible(nodes[i])) return true;
        }
      } catch (err) {
        return false;
      }
      return false;
    },

    getMediaUrl: function () {
      try {
        return location.href;
      } catch (err) {
        return '';
      }
    },

    getTitle: function () {
      var text = textOf('.video-title') || textOf('.youku-player-title') || textOf('h1.title');
      if (text) return text;
      return stripSuffix(document.title);
    },

    onNavigate: function (cb) {
      if (typeof cb !== 'function') return;
      api.watchLocation(cb, 1000);
    },

    scoreVideo: function (video, rect) {
      try {
        if (!video || !video.closest) return 0;
        var area = Math.max(0, rect.width) * Math.max(0, rect.height);
        if (video.closest('.preview-player, .kui-player-preview, .youku-preview')) return -area * 0.6;
        if (video.closest('.youku-player, .kui-player, #player')) return area * 0.3;
      } catch (err) {
        return 0;
      }
      return 0;
    }
  });
})();
