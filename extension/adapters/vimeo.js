/* SyncPulse 2.0 — Vimeo adapter (classic script, self-registering). */
(function () {
  'use strict';

  var api = typeof globalThis !== 'undefined' ? globalThis.SyncPulseAdapters : null;
  if (!api || typeof api.register !== 'function') return;

  function hostname(loc) {
    return (loc && typeof loc.hostname === 'string' ? loc.hostname : '').toLowerCase();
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
    id: 'vimeo',
    label: 'Vimeo',

    match: function (loc) {
      var h = hostname(loc);
      return h === 'vimeo.com' || h.endsWith('.vimeo.com') ||
        h === 'player.vimeo.com' || h.endsWith('.player.vimeo.com');
    },

    playerSelector: '.player video, .vp-video video, video',

    extraTrackingParams: ['app_id', 'player_id', 'h', 'quality', 'loop', 'muted', 'autoplay', 'texttrack'],

    isAdPlaying: function () {
      /* Vimeo 正片无贴片广告；播放器内广告层出现时视为广告。 */
      try {
        var ad = document.querySelector('.vp-ads, .player-ads, [data-ad-playing="true"]');
        return Boolean(ad);
      } catch (err) {
        return false;
      }
    },

    getMediaUrl: function () {
      try {
        /* player.vimeo.com/video/<id> -> vimeo.com/<id>，去掉查询参数。 */
        var m = location.pathname.match(/\/video\/(\d+)/);
        if (m && hostname(location) === 'player.vimeo.com') {
          return 'https://vimeo.com/' + m[1];
        }
        var page = location.pathname.match(/^\/(\d+)(?:\/|$)/);
        if (page && hostname(location) !== 'player.vimeo.com') {
          return location.origin + '/' + page[1];
        }
        return location.origin + location.pathname;
      } catch (err) {
        return location.href;
      }
    },

    getTitle: function () {
      var text = textOf('h1') || textOf('.player-title');
      if (text) return text;
      return String(document.title || '').replace(/\s*on Vimeo\s*$/i, '').trim();
    },

    onNavigate: function (cb) {
      api.watchLocation(cb, 1000);
    },

    scoreVideo: function (video, rect) {
      try {
        if (!video || !video.closest) return 0;
        var area = Math.max(0, rect.width) * Math.max(0, rect.height);
        if (video.closest('.player, .vp-video, .vp-player')) return area * 0.35;
      } catch (err) {
        return 0;
      }
      return 0;
    }
  });
})();
