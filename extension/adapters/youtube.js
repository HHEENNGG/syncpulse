/* SyncPulse 2.0 — YouTube adapter (classic script, self-registering). */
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
      var text = el && el.textContent ? el.textContent.trim() : '';
      return text;
    } catch (err) {
      return '';
    }
  }

  function stripSuffix(title) {
    return String(title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  api.register({
    id: 'youtube',
    label: 'YouTube',

    match: function (loc) {
      var h = hostname(loc);
      return h === 'youtube.com' || h.endsWith('.youtube.com') ||
        h === 'youtu.be' || h.endsWith('.youtu.be') ||
        h === 'youtube-nocookie.com' || h.endsWith('.youtube-nocookie.com');
    },

    playerSelector: '.html5-video-player video, #movie_player video, video',

    /* `t`/`start` are already dropped by syncmath; these are YouTube-only. */
    extraTrackingParams: ['pp', 'feature', 'ab_channel', 'si', 'kw', 'embeds_referring_euri'],

    isAdPlaying: function (video) {
      try {
        var player = video && video.closest ? video.closest('.html5-video-player') : null;
        if (!player) player = document.querySelector('.html5-video-player');
        if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
          return true;
        }
        var overlays = document.querySelectorAll('.ytp-ad-player-overlay, .ytp-ad-text, .ytp-ad-preview-container');
        for (var i = 0; i < overlays.length; i++) {
          if (isVisible(overlays[i])) return true;
        }
      } catch (err) {
        return false;
      }
      return false;
    },

    getMediaUrl: function () {
      try {
        if (location.pathname === '/watch') {
          var v = new URLSearchParams(location.search).get('v');
          if (v) return location.origin + '/watch?v=' + encodeURIComponent(v);
        }
        return location.href;
      } catch (err) {
        return location.href;
      }
    },

    getTitle: function () {
      var text = textOf('h1.ytd-watch-metadata yt-formatted-string') || textOf('#title h1');
      if (text) return text;
      return stripSuffix(document.title);
    },

    onNavigate: function (cb) {
      if (typeof cb !== 'function') return;
      try {
        document.addEventListener('yt-navigate-finish', function () {
          try {
            cb(location.href);
          } catch (err) {
            /* ignore */
          }
        });
      } catch (err) {
        /* ignore */
      }
      api.watchLocation(cb, 1000);
    },

    scoreVideo: function (video, rect) {
      try {
        if (!video || !video.closest) return 0;
        var area = Math.max(0, rect.width) * Math.max(0, rect.height);
        if (video.closest('#inline-preview-player, .ytp-inline-preview, .ytp-cued-thumbnail-overlay')) {
          return -area * 0.6;
        }
        if (video.closest('.html5-video-player, #movie_player')) return area * 0.35;
      } catch (err) {
        return 0;
      }
      return 0;
    }
  });
})();
