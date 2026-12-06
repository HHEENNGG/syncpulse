# SyncPulse 扩展内部契约（popup / content ↔ background）

`docs/PROTOCOL.md` 定义扩展与服务端之间的线上协议；本文档定义**扩展内部**各脚本之间的消息、设置与模块布局，是并行开发的边界。任何未在此列出的消息一律忽略。

## 1. 目录与加载方式

```text
extension/
  manifest.json
  background.js          经典 service worker（不要用 "type":"module"），用 importScripts 加载 lib/*
  lib/syncmath.js        共享同步数学（已完成，禁止修改）
  lib/config.js          UMD：默认值、校验、storage key、设置 schema
  lib/protocol.js        UMD：客户端消息构造/校验、错误码 → 用户文案、重连决策
  lib/backoff.js         UMD：指数退避 + 抖动
  adapters/registry.js   经典脚本：注册表 + 通用适配器
  adapters/youtube.js    经典脚本：自注册
  adapters/bilibili.js
  adapters/youku.js
  adapters/iqiyi.js
  adapters/tencent.js
  adapters/vimeo.js
  content_main.js        MAIN world 桥（闭合 Shadow DOM）
  content_hud.js         经典脚本：HUD（Shadow DOM，暴露 globalThis.SyncPulseHud）
  content_isolated.js    播放器发现 / 同步执行 / 消息桥接
  popup/                 popup.html popup.css popup.js
  options/               options.html options.css options.js
  icons/
```

- 所有 `lib/*.js` 必须是 **UMD**（`module.exports` + `globalThis.X`），纯逻辑、无 DOM/chrome API 依赖，可在 Node 中 `require` 做单元测试。
- content script 无法使用 ES module，因此 `adapters/*`、`content_hud.js` 是经典脚本，通过 `globalThis.SyncPulseAdapters` / `globalThis.SyncPulseHud` 协作；`manifest.json` 中同一 `content_scripts` 条目的 `js` 数组顺序即加载顺序。
- `background.js` 是经典 service worker：`importScripts('lib/syncmath.js','lib/config.js','lib/protocol.js','lib/backoff.js')`。

## 2. 配置与设置（`chrome.storage.local`）

| key | 内容 |
| --- | --- |
| `syncPulseConfig` | `{ serverUrl, roomId, passcode, peerName }` |
| `syncPulseSettings` | 见下 |
| `syncPulseBoundTabId` | 数字或 null |
| `syncPulseTicket` | `{ roomId, ticket, exp }`（服务端签发的重连票据） |
| `syncPulseManualVideo` | `{ [origin]: { index, selector } }` 手动主播放器选择 |

`syncPulseSettings` 默认值（`lib/config.js` 导出 `DEFAULT_SETTINGS` 与 `sanitizeSettings`）：

```js
{
  hudEnabled: true,
  hudPosition: 'top-right',        // 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left'
  autoFollowRoomUrl: false,        // true = 房间 URL 与当前页不一致时自动跳转（sessionStorage 去重 + 冷却 + 页面宽限，防循环）
  autoOpenOnJoin: true,            // true = 有新成员加入时后台新标签页打开房间视频；自己加入已有房间且绑定页为内部页(newtab)时，前台开片并自动绑定
  suppressDuringAds: true,         // 广告期间不上报动作，并上报 reason:'ad' 的缓冲
  notifications: true,             // 成员加入/离开的系统通知
  actionToast: true,               // true = 他人操作时画面中央浮现操作提示（受 hudEnabled 总开关约束）
  syncIntervalMs: 1000,            // 1000–5000
  tolerance: { none: 0.08, nudge: 0.35, seek: 1.2, maxNudge: 0.05 }
}
```

`sanitizeSettings` 必须：未知字段丢弃；`hudPosition` 非法时回落 `'top-right'`；`syncIntervalMs` 夹到 `[1000, 5000]`；`tolerance` 各字段夹到合法范围（`none` 0.02–0.5、`nudge` 0.1–2、`seek` 0.5–10、`maxNudge` 0.01–0.2，且保证 `none < nudge < seek`）。

## 3. popup / options → background（`chrome.runtime.sendMessage`）

所有请求都**必须**得到回复（`reply` 或 `sendResponse`），失败时 `{ ok:false, error:'<英文或中文短句>' }`。

| 请求 | 回复 |
| --- | --- |
| `{type:'POPUP_GET_STATUS'}` | `{ok:true, connected, connecting, lastError, config:{serverUrl,roomId,peerName,hasPasscode}, boundTabId, boundTabUrl, roomState, rttMs, clockOffset, serverInfo:{protocolVersion,maxPeers}, peers:[{id,name,buffering,stalled}], settings}` |
| `{type:'POPUP_CONNECT', config:{serverUrl,roomId,passcode,peerName}, tabId}` | `{ok:true}` 或 `{ok:false, error}`（校验失败/服务端拒绝时带 `code`） |
| `{type:'POPUP_DISCONNECT'}` | `{ok:true}` |
| `{type:'POPUP_PING_SERVER', serverUrl}` | `{ok:true, rttMs, protocolVersion, serverTime}` 或 `{ok:false, error}`（**不加入房间**，仅做 `HELLO`+`PING` 探测） |
| `{type:'POPUP_GET_SETTINGS'}` | `{ok:true, settings}` |
| `{type:'POPUP_SET_SETTINGS', settings}` | `{ok:true, settings}`（已 sanitize），并向绑定页广播 `SETTINGS_UPDATED` |
| `{type:'POPUP_BIND_TAB', tabId}` | `{ok:true, boundTabId}` |
| `{type:'POPUP_LIST_TABS'}` | `{ok:true, tabs:[{id,title,url}], boundTabId}`（仅 `http(s)` 网页标签页，供弹窗下拉选择同步页） |
| `{type:'POPUP_GET_LOGS'}` | `{ok:true, logs:[{t,level,text}]}`（后台环形日志，最多 200 条，供弹窗日志面板） |
| `{type:'POPUP_CLEAR_LOGS'}` | `{ok:true}`（清空日志缓冲） |
| `{type:'POPUP_LIST_VIDEOS'}` | `{ok:true, videos:[{index,label,width,height,currentTime,duration,paused,isPrimary}], primaryIndex}` 或 `{ok:false, error:'no-bound-tab'}` |
| `{type:'POPUP_SELECT_VIDEO', index}` | `{ok:true}` |

`POPUP_CONNECT` 的服务端拒绝（`AUTH_FAILED`、`ROOM_FULL`、`ROOM_CAPACITY`、`AUTH_LOCKED`、`UNSUPPORTED_VERSION`）必须以 `{ok:false, code, error}` 回复，并**停止自动重连**，把 `lastError` 写入状态供 popup 展示。

## 4. background → 绑定页（`chrome.tabs.sendMessage`）

| 消息 | 说明 |
| --- | --- |
| `{type:'SYNC_STATUS', connected, isBoundTab, clockOffset, rttMs, roomState, settings, lastError}` | 连接状态变化 / 页面就绪 / 被唤醒时 |
| `{type:'ROOM_STATE', roomState, clockOffset, rttMs, serverTime}` | 房间状态更新 |
| `{type:'SETTINGS_UPDATED', settings}` | 设置变更 |

## 5. content → background

| 消息 | 说明 |
| --- | --- |
| `{type:'CONTENT_READY', url, title}` | content script 启动后立即发送；background **必须**回复当前 `{connected,isBoundTab,clockOffset,rttMs,roomState,settings}`（service worker 被回收后重建场景） |
| `{type:'VIDEO_FOUND', url, title, videoCount}` | 发现主播放器 |
| `{type:'LOCAL_ACTION', op, videoTime, rate, url, title}` | 本地用户动作（`play`/`pause`/`seek`/`rate`） |
| `{type:'BUFFER_STATE', isBuffering, currentTime, reason}` | `reason` ∈ `buffer`/`ad`/`stall` |
| `{type:'LIST_VIDEOS'}` | 回复 `{ok:true, videos, primaryIndex}` |
| `{type:'SELECT_VIDEO', index}` | 手动指定主播放器（按当前页候选列表下标），回复 `{ok:true}` |

background 只接受**绑定页**（`sender.tab.id === boundTabId`）的 `LOCAL_ACTION` / `BUFFER_STATE` / `LIST_VIDEOS` / `SELECT_VIDEO`；`CONTENT_READY` 与 `VIDEO_FOUND` 来自任意页（用于提示"该页可绑定"）。

## 6. 站点适配器接口（`globalThis.SyncPulseAdapters`）

```js
SyncPulseAdapters.register({
  id: 'youtube',                       // 唯一
  match: (loc) => loc.hostname.endsWith('youtube.com'),  // loc = location
  playerSelector: '.html5-video-player video',          // 可选：优先查找
  extraTrackingParams: ['pp'],                           // 可选：追加到 URL 规范化
  isAdPlaying: (video) => boolean,     // 可选
  getMediaUrl: () => string,           // 可选：当前媒体规范 URL（默认 location.href）
  getTitle: () => string,              // 可选
  onNavigate: (cb) => void,            // 可选：SPA 路由变化回调
  scoreVideo: (video, rect) => number  // 可选：主播放器打分加成
});
SyncPulseAdapters.pick(list)           // 返回当前页生效的适配器或 null
```

通用适配器（`registry.js` 内置）始终存在：纯 HTML5 `<video>`，无广告判定。
