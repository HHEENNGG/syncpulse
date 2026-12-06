/* 测试播放器页面的辅助脚本：只暴露读取/控制入口，供 E2E 通过 page.evaluate 调用。 */
(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const main = document.getElementById('main');
  const alt = document.getElementById('alt');
  const peer = params.get('peer') || 'A';

  document.title = `player-${peer}`;
  document.getElementById('heading').textContent = `SyncPulse E2E · ${peer}`;

  const describe = (video) => ({
    currentTime: video.currentTime,
    paused: video.paused,
    playbackRate: video.playbackRate,
    readyState: video.readyState,
    duration: video.duration,
    seeking: video.seeking,
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight
  });

  window.__e2e = {
    peer,
    main,
    alt,
    state: () => describe(main),
    altState: () => describe(alt),
    /** 收集页面上所有 shadow host 的标签名（用于验证 HUD 存在）。 */
    shadowHosts: () => {
      const hosts = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) {
            hosts.push(el.tagName.toLowerCase());
            walk(el.shadowRoot);
          }
        }
      };
      walk(document);
      return hosts;
    },
    /** HUD 文本（穿透 shadow DOM）。 */
    hudText: () => {
      const parts = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
        if (root.textContent) parts.push(root.textContent);
      };
      walk(document);
      return parts.join(' ').replace(/\s+/g, ' ').slice(0, 2000);
    },
    /** 居中操作提示：返回 {text, shown}。 */
    toast: () => {
      const host = document.querySelector('[data-syncpulse-hud]');
      const el = host && host.shadowRoot && host.shadowRoot.querySelector('.toast');
      if (!el) return { text: '', shown: false };
      return { text: (el.textContent || '').replace(/\s+/g, ' ').trim(), shown: el.classList.contains('show') };
    }
  };
})();
