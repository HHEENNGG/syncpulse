/* SyncPulse 2.0 — 腾讯视频 adapter (classic script, self-registering). */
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

  api.register({
    id: 'tencent',
    label: '腾讯视频',

    match: function (loc) {
      var h = hostname(loc);
      return h === 'v.qq.com' || h.endsWith('.v.qq.com') ||
        h === 'film.qq.com' || h.endsWith('.film.qq.com');
    },

    playerSelector: '#player-container video, .txp_video_player video, #tenvideo_video_player_0 video, video',

    extraTrackingParams: ['ptag', 'spm', 'from', 'coverId', 'vid', 'cid'],

    isAdPlaying: function (video) {
      try {
        /* 腾讯播放器广告期间会挂 txp-ad 相关层 / 播放独立的广告 video。 */
        var adLayers = document.querySelectorAll('.txp_ad, .txp-ad-layer, .txp_ad_link, .txp-advert, [class*="txp_ad"]');
        for (var i = 0; i < adLayers.length; i++) {
          if (isVisible(adLayers[i])) return true;
        }
        if (video && video.closest && video.closest('.txp_ad, .txp-ad-layer')) return true;
        var hint = document.querySelector('.txp_ad_countdown, .txp-ad-time');
        if (hint && isVisible(hint)) return true;
      } catch (err) {
        return false;
      }
      return false;
    },

    getMediaUrl: function () {
      try {
        /* 规范到 /x/cover/<cid>/<vid>.html 或 /x/page/<vid>.html */
        var m = location.pathname.match(/\/x\/(?:cover|page)\/([A-Za-z0-9]+)(?:\/([A-Za-z0-9]+))?\.html/);
        if (m) {
          return location.origin + '/x/' + (m[2] ? 'cover/' + m[1] + '/' + m[2] : 'page/' + m[1]) + '.html';
        }
        return location.href;
      } catch (err) {
        return location.href;
      }
    },

    getTitle: function () {
      var text = textOf('.video_title') || textOf('.player_title') || textOf('h1');
      if (text) return text;
      return String(document.title || '').replace(/\s*[-_]\s*腾讯视频\s*$/, '').trim();
    },

    onNavigate: function (cb) {
      api.watchLocation(cb, 1000);
    },

    scoreVideo: function (video, rect) {
      try {
        if (!video || !video.closest) return 0;
        var area = Math.max(0, rect.width) * Math.max(0, rect.height);
        if (video.closest('.txp_ad, .txp-ad-layer, [class*="txp_ad"]')) return -area;
        if (video.closest('#player-container, .txp_video_player, #tenvideo_video_player_0')) return area * 0.35;
      } catch (err) {
        return 0;
      }
      return 0;
    }
  });
})();
