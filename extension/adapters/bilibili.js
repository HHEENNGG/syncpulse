/* SyncPulse 2.0 — Bilibili adapter (classic script, self-registering). */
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
    return String(title || '').replace(/\s*[-_]\s*(哔哩哔哩|bilibili)\s*$/i, '').trim();
  }

  api.register({
    id: 'bilibili',
    label: '哔哩哔哩',

    match: function (loc) {
      var h = hostname(loc);
      return h === 'bilibili.com' || h.endsWith('.bilibili.com') || h === 'b23.tv' || h.endsWith('.b23.tv');
    },

    playerSelector: '.bpx-player-video-wrap video, .bilibili-player-video video, video',

    /* NOTE: `p` (multi-part page) and `t` handling stay untouched — `p` is
     * part of the media identity, `t` is already dropped by syncmath. */
    extraTrackingParams: [
      'vd_source', 'spm_id_from', 'from', 'from_source', 'share_source', 'share_medium',
      'share_plat', 'share_session_id', 'share_tag', 'bbid', 'ts', 'unique_k',
      'is_story_h5', 'mid', 'plat_id', 'buvid'
    ],

    isAdPlaying: function (video) {
      try {
        if (video && video.closest && video.closest('.bpx-player-ad, .bilibili-player-video-ad')) return true;
        var nodes = document.querySelectorAll('.bpx-player-ad-wrap, .bilibili-player-video-ad, .bpx-player-ad');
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
      var text = textOf('.video-title') || textOf('h1.video-title') || textOf('.bpx-player-title');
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
        if (video.closest('.bpx-player-preview, .bilibili-player-preview, .video-card-preview, .bpx-preview')) {
          return -area * 0.6;
        }
        if (video.closest('.bpx-player, .bilibili-player')) return area * 0.3;
      } catch (err) {
        return 0;
      }
      return 0;
    }
  });
})();
