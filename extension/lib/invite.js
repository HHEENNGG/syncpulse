/* SyncPulse — 邀请文本的生成与解析（popup 与单元测试共用，保证格式一致）。
 * UMD：浏览器挂 globalThis.SyncPulseInvite，Node 下 module.exports。 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SyncPulseInvite = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ROOM_RE = /^[A-Za-z0-9_-]{3,40}$/;
  const CJK_RE = /[\u4e00-\u9fa5]/;

  /* 生成邀请文本。密码出于安全不写入正文：有密码时提示单独告知。 */
  function buildInvite({ serverUrl, roomId, hasPasscode }) {
    return [
      'SyncPulse 同频 · 一起看',
      `服务端：${serverUrl}`,
      `房间号：${roomId}`,
      hasPasscode ? '密码：请单独告知（不要发在公开群组）' : '密码：无'
    ].join('\n');
  }

  /* 解析剪贴板内容，返回 { kind, ... }：
   *   empty   空
   *   invite  邀请文本 → { room, server|null, pass|null, passPlaceholder }
   *   server  裸 ws/wss 地址 → { server }
   *   room    裸房间号 → { room }
   *   url     视频/网页链接 → { url }
   *   unknown 无法识别
   * 兼容「房间号 / 房间」「服务端 / 服务器」两种写法。 */
  function parseClipboard(text) {
    if (!text || !String(text).trim()) return { kind: 'empty' };
    const str = String(text);

    const room = (str.match(/房间号?[：:]\s*([A-Za-z0-9_-]{3,40})/) || [])[1];
    if (room) {
      const pass = (str.match(/密码[：:]\s*(\S+)/) || [])[1];
      const serverRaw = (str.match(/服务[端器][：:]\s*(\S+)/) || [])[1];
      const server = serverRaw && /^wss?:\/\//i.test(serverRaw) ? serverRaw : null;
      const noPass = pass === '无' || pass === '（无）' || pass === '(无)';
      const realPass = Boolean(pass) && !noPass && !CJK_RE.test(pass);
      return {
        kind: 'invite',
        room,
        server,
        pass: realPass ? pass : null,
        passPlaceholder: Boolean(pass) && !noPass && !realPass
      };
    }

    const bare = str.trim();
    if (/^wss?:\/\//i.test(bare)) return { kind: 'server', server: bare };
    if (ROOM_RE.test(bare)) return { kind: 'room', room: bare };
    const urlMatch = bare.match(/https?:\/\/[^\s，。、）)]+/i);
    if (urlMatch) return { kind: 'url', url: urlMatch[0] };
    return { kind: 'unknown' };
  }

  return { buildInvite, parseClipboard, ROOM_RE };
});
