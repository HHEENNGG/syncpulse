# SyncPulse 2.1 架构说明

## 数据流

```text
Popup / Options UI
  └─ chrome.runtime messaging（POPUP_* 请求 / 回复）
      └─ MV3 Service Worker（background.js，经典脚本 + importScripts lib/*）
          ├─ config / settings / ticket / boundTab 持久化（chrome.storage.local）
          ├─ WebSocket 生命周期：HELLO→AUTH_REQUEST→CHALLENGE→AUTH→JOINED
          ├─ generation 守卫 + 指数退避重连 + alarms 保活 / 定时 PING
          ├─ PING/PONG 时钟偏移估算（低 RTT 过滤 + 中位数）
          └─ 标签页消息路由（仅绑定 tab 可上行动作）
              └─ ISOLATED Content Script（content_isolated.js）
                  ├─ 播放器发现：递归开放 Shadow DOM + 适配器打分 + 手动选主记忆
                  ├─ 本地事件 → LOCAL_ACTION / BUFFER_STATE（回声标志抑制）
                  ├─ 远端 ROOM_STATE → 三档漂移纠偏 + 领导者豁免
                  ├─ 广告识别 / 缓冲 / 卡住判定
                  ├─ HUD 调度（content_hud.js，开放 Shadow DOM）
                  └─ window.postMessage 桥
                      └─ MAIN World Script（content_main.js）
                          └─ attachShadow hook：closed→open 捕获 + 命令桥

Node.js WebSocket Server（server/src/*）
  ├─ http.js：/healthz /readyz /metrics（Prometheus）
  ├─ server.js：连接级限流 / 帧校验 / 消息分发 / 认证握手
  ├─ auth.js：PBKDF2 派生 / HMAC 证明 / 一次性 nonce / 票据签发与轮换 / 失败锁定
  ├─ roomManager.js：权威房间状态 / 锚点投影 / 缓冲协调 / 同名去重 / GC / watchdog
  ├─ protocol.js：消息校验（与扩展共享 extension/lib/syncmath.js 的范围与算法）
  ├─ rateLimit.js：消息 / 动作 / 连接 / 认证失败多维限流
  ├─ storage/：memory（默认）/ file（防抖快照）/ redis（多实例共享 + 订阅广播）
  ├─ metrics.js / logger.js：指标计数 / 结构化日志
  └─ index.js：装配 + SIGINT/SIGTERM 优雅关闭
```

## 核心设计约束

1. **最小化跨 World 消息**：MAIN 与 ISOLATED 之间只传递可校验的最小消息；闭合 Shadow DOM 通过 `attachShadow` hook 改为 open 后在 ISOLATED 发现，不跨 world 传元素引用。
2. **服务端权威锚点**：房间状态以 `anchorVideoTime + anchorServerTime + rate` 表达；客户端用 `SyncPulseSync.projectTime(state, serverNow)` 估算目标位置，`serverNow = Date.now() + clockOffset`。
3. **共享算法单一来源**：投影 / 时钟估算 / 漂移分级 / URL 规范化都在 `extension/lib/syncmath.js`（UMD），服务端 `require` 同一文件，杜绝两端实现漂移。
4. **SW 可回收**：所有会话状态可从 `chrome.storage.local` 重建；`loadPersisted` 用 `stateDirty` 守卫，避免启动快照覆盖用户刚发起的连接 / 设置（竞态防护）。
5. **重连 generation**：每次连接递增 generation，旧 socket 回调一律忽略；ticket 支持快速重连且每次成功换发。
6. **领导者豁免**：`roomState.lastActorId === 自身 peerId` 时，播放态分支跳过自我纠偏——操作者的画面即参考，避免本地倍速 / 跳转被尚未往返的陈旧房间状态拉回（反馈回路）。暂停 / 缓冲协调分支不受豁免影响，仍跟随全屋。
7. **回声抑制**：远端应用引发的 play/pause/seeked 用一次性 `expect` 标志消费，不上行；`safeRate` 用 `internalRateChange` 短窗防 ratechange 回声；`suppressUntil` 兜底。

## 同步算法（syncmath.js）

- `projectTime`：playing 时 `anchor + max(0, (now - anchorServerTime)/1000) * clampRate(rate)`，否则 `max(0, anchor)`。
- `estimateOffset(samples)`：`rtt = t3 - t0 - (t2 - t1)`，`offset = ((t1 - t0) + (t2 - t3))/2`；按 RTT 升序保留低 75% 取 offset 中位数，`rttMs` 取最小 RTT。
- `classifyDrift(diff, tolerance)`：`|diff| < none` → 忽略；`|diff| >= nudge` → 微调倍速（`rateFactor = 1 + clamp(diff*0.25, ±maxNudge)`）；`|diff| >= seek` → 硬跳转。默认容差 `{none:0.08, nudge:0.35, seek:1.2, maxNudge:0.05}`。
- `isNewerState`：`seq` 单调递增，客户端丢弃不大于本地 seq 的快照。
- `normalizeMediaUrl`：去除追踪参数（spm_id_from / vd_source / t / from 等）+ 适配器额外参数 + hash。

## 认证（v3，详见 PROTOCOL.md）

`HELLO{v:3}` → `HELLO_OK` → `AUTH_REQUEST{roomId}` → `CHALLENGE{nonce,salt,iterations,mode}` → `AUTH{proof[,verifier]|ticket}` → `JOINED{peerId,ticket,roomState}`。

- `key = PBKDF2-SHA256(passcode, salt, iterations, 32B)`；`proof = HMAC-SHA256(key, nonce + "|" + roomId)`（base64url 无填充）。
- `mode:"create"` 首建房间须带 `verifier`(=key)；`mode:"join"` 仅证明。nonce 一次性、60s 过期。
- ticket = `base64url(payload).base64url(HMAC-SHA256(secret, payload))`，payload `{rid,pid,exp}`；重连成功换发，旧票旋转失效。
- 认证失败按 IP 计数，超阈值锁定；`ALLOW_LEGACY_AUTH=1` 才兼容 v2 `JOIN{passcodeHash}`。

## 存储后端

| 后端 | 适用 | 说明 |
| --- | --- | --- |
| `memory` | 单进程 / 开发 | 默认；房间仅在内存，重启即失 |
| `file` | 单进程持久化 | 防抖快照到 `STORAGE_FILE`（默认 data/rooms.json），重启恢复 |
| `redis` | 多实例 | 房间元数据共享 + 订阅广播跨实例转发；需粘性会话或共享连接状态 |

## 模块划分

- `extension/lib/`：syncmath（共享算法）/ config（storage key + sanitize + validate）/ protocol（builders + sanitizers + 错误决策 + WebCrypto 派生）/ backoff（指数退避）。
- `extension/adapters/`：registry（注册 / 路由 / SPA 导航监听）+ 站点适配器（match / playerSelector / isAdPlaying / getMediaUrl / getTitle / onNavigate / scoreVideo）。
- `server/src/`：config / logger / protocol / auth / rateLimit / roomManager / metrics / http / server / index + storage/{memory,file,redis}。
- `tests/e2e/`：run.js（协议套件 + Edge 扩展套件）/ lib/{ws-client,fixture-server} / fixtures/{player.html,player.js}。

## 测试策略

- 服务端：`node:test` 单测 + 真实 `ws` 集成测试（握手 / 认证 / 动作 / 缓冲 / 限流 / 票据 / 优雅关闭）。
- 扩展：`node:test` 单测，含 `deriveKey/computeProof` 与 `node:crypto` 逐字节一致性验证。
- 端到端：协议套件用 ws 客户端直连服务端；扩展套件用 playwright-core 驱动两个 Edge 实例加载扩展、加入同一房间、验证真实同步行为。
- `scripts/check.js`：全仓 `node --check` + manifest 引用存在性 + 共享算法导出完整性。
