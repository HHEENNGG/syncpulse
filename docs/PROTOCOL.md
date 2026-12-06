# SyncPulse 协议规范 v3

本文档是**服务端与扩展端的唯一契约**。任何实现都必须严格遵守这里的字段名、类型、取值范围和时序语义。
旧版（v2）协议把 `sha256(passcode)` 直接当作凭证发送，v3 废弃该做法；服务端可通过 `ALLOW_LEGACY_AUTH=1` 临时兼容 v2 客户端（默认关闭）。

## 1. 传输层

- WebSocket（RFC 6455），文本帧，UTF-8 JSON，每帧一个 JSON 对象。
- 单帧上限 `MAX_MESSAGE_BYTES`（默认 16384 字节）。超限 → `ERROR{code:"PAYLOAD_TOO_LARGE"}` 并关闭（1009）。
- 生产部署必须使用 `wss://`（TLS 由可信反向代理终止）。明文 `ws://` 仅限本机/可信内网。
- 服务端与客户端都必须忽略无法解析、类型不符或未知 `type` 的消息（服务端对结构性错误返回 `ERROR`；客户端静默丢弃）。

## 2. 消息信封

所有消息都是 JSON 对象，必须包含字符串字段 `type`。协议版本通过 `HELLO` 协商。

### 2.1 客户端 → 服务端

| type | 阶段 | 说明 |
| --- | --- | --- |
| `HELLO` | 连接后首帧 | 协商版本与客户端标识 |
| `AUTH_REQUEST` | 未认证 | 申请挑战（nonce/salt/迭代次数） |
| `AUTH` | 未认证 | 提交认证凭据（proof / verifier / ticket） |
| `PING` | 任意 | 时钟采样 |
| `ACTION` | 已入会 | 播放控制动作 |
| `BUFFER_STATE` | 已入会 | 本地缓冲/广告状态上报 |
| `LEAVE` | 已入会 | 主动退房 |

### 2.2 服务端 → 客户端

| type | 说明 |
| --- | --- |
| `HELLO_OK` | 版本协商成功，携带 `serverTime` |
| `CHALLENGE` | 认证挑战 |
| `JOINED` | 入会成功，携带 `peerId`、`ticket`、当前 `roomState` |
| `ROOM_STATE` | 房间状态广播（全量快照） |
| `PONG` | 时钟采样应答 |
| `LEFT` | 退房确认 |
| `ERROR` | 错误，`code` 机器可读，`fatal` 决定是否已关闭连接 |

## 3. 连接与认证时序

```text
client                                   server
  |--- HELLO {v:3, client, name} ---------->|
  |<-- HELLO_OK {protocolVersion, serverTime, maxPeers, maxMessageBytes} --|
  |                                        |
  |--- AUTH_REQUEST {roomId} ------------->|   (或直接 AUTH {ticket})
  |<-- CHALLENGE {roomId, nonce, salt, iterations, kdf, mode} --|
  |                                        |
  |  本地计算 key = PBKDF2-SHA256(passcode, salt, iterations, 32B)
  |  proof = HMAC-SHA256(key, nonce || "|" || roomId)
  |                                        |
  |--- AUTH {roomId, name, nonce, proof, verifier?} -->|
  |<-- JOINED {peerId, ticket, roomState, serverTime} --|
  |                                        |
  |--- PING / ACTION / BUFFER_STATE ------>|
  |<-- PONG / ROOM_STATE ------------------|
```

### 3.1 `HELLO`

```json
{ "type": "HELLO", "v": 3, "client": "syncpulse-ext/2.2.0", "name": "小明" }
```

- `v`：客户端支持的最高协议版本（整数）。服务端不支持时返回 `ERROR{code:"UNSUPPORTED_VERSION", supported:[3]}` 并关闭（1002）。
- `client`：`<产品>/<版本>`，最长 64 字符，仅用于日志。
- `name`：期望昵称，最长 24 字符，可省略（默认 `成员`）。最终昵称以 `JOINED.roomState.peers` 为准，服务端会做去重（同名追加 `#2`、`#3`）。

### 3.2 `HELLO_OK`

```json
{ "type": "HELLO_OK", "protocolVersion": 3, "serverTime": 1730000000123, "maxPeers": 20, "maxMessageBytes": 16384 }
```

客户端**必须**在 `HELLO_OK` 之后才发送 `AUTH_REQUEST`/`AUTH`。

### 3.3 `AUTH_REQUEST`

```json
{ "type": "AUTH_REQUEST", "roomId": "MOVIE42" }
```

- `roomId`：`/^[A-Za-z0-9_-]{3,40}$/`。非法 → `ERROR{code:"BAD_ROOM_ID"}`（fatal=false，不断连）。
- 服务端对**任何**合法 `roomId` 都返回 `CHALLENGE`；`mode` 字段表明房间是否已存在：
  - `"mode": "join"`：房间已存在，客户端只发 `proof`。
  - `"mode": "create"`：房间不存在，客户端必须额外发 `verifier`（= 上面算出的 `key`，base64url），服务端据此建房。
  - 该设计会泄露房间是否存在，这是有意接受的取舍（便于"创建/加入"同一入口）。

### 3.4 `CHALLENGE`

```json
{ "type": "CHALLENGE", "roomId": "MOVIE42", "nonce": "<base64url 32B>", "salt": "<base64url 16B>", "iterations": 210000, "kdf": "pbkdf2-sha256", "mode": "join" }
```

- `nonce`：服务端随机，每次连接唯一，**一次性使用**，有效期 60 秒（`CHALLENGE_TTL_MS`）。
- `salt`：房间级盐。房间已存在时为固定盐；`mode:"create"` 时为服务端刚生成的随机盐（尚未持久化）。
- `iterations`：PBKDF2 迭代次数，服务端决定（默认 210000，范围 100000–2000000）。
- 无密码房间同样走挑战流程（`passcode` 为空串），保证流程统一。

### 3.5 `AUTH`

三种形态，服务端按字段存在性分派：

```json
// (a) 挑战应答（房间已存在）
{ "type": "AUTH", "roomId": "MOVIE42", "name": "小明", "nonce": "<echo>", "proof": "<base64url HMAC 32B>" }

// (b) 创建房间（mode:"create"）
{ "type": "AUTH", "roomId": "MOVIE42", "name": "小明", "nonce": "<echo>", "proof": "<base64url>", "verifier": "<base64url key 32B>" }

// (c) 断线重连（持有 ticket）
{ "type": "AUTH", "roomId": "MOVIE42", "name": "小明", "ticket": "<opaque base64url>" }
```

- `proof` = `HMAC-SHA256(key, nonce + "|" + roomId)`，base64url（无填充）。
- `verifier` = `key` 本身，base64url（无填充），32 字节。服务端存为房间 verifier，**永不回传**。
- 校验必须使用 `crypto.timingSafeEqual`（长度不等时先返回失败，不抛异常）。
- 认证失败 → `ERROR{code:"AUTH_FAILED", fatal:true}` 并关闭（1008）。同一 IP 连续失败达到 `AUTH_FAIL_LIMIT`（默认 10 次 / 5 分钟）后，该 IP 在窗口内的新连接直接被拒（`ERROR{code:"AUTH_LOCKED"}`）。
- `ticket`：服务端签发，`base64url(payloadJSON) + "." + base64url(HMAC-SHA256(secret, payload))`，payload = `{rid, pid, exp}`。有效期 `TICKET_TTL_MS`（默认 15 分钟）。重连成功后**必须换发新 ticket**。ticket 校验失败 → `ERROR{code:"TICKET_INVALID", fatal:true}`。
- 一个连接只能认证一次；重复 `AUTH` → `ERROR{code:"ALREADY_JOINED", fatal:true}`。

### 3.6 `JOINED`

```json
{ "type": "JOINED", "peerId": "c0ffee...", "ticket": "<opaque>", "serverTime": 1730000000456, "roomState": { /* 见 §4 */ } }
```

客户端收到后进入"已入会"状态，随后可发送 `ACTION` / `BUFFER_STATE` / `PING` / `LEAVE`。

## 4. 房间状态 `roomState`

`ROOM_STATE` 与 `JOINED` 携带同一结构：

```json
{
  "type": "ROOM_STATE",
  "serverTime": 1730000000789,
  "state": {
    "roomId": "MOVIE42",
    "seq": 42,
    "playing": true,
    "anchorVideoTime": 128.5,
    "anchorServerTime": 1730000000100,
    "rate": 1,
    "url": "https://example.com/watch?v=abc",
    "title": "示例视频",
    "peers": [ { "id": "c0ffee", "name": "小明", "buffering": false, "stalled": false } ],
    "lastActor": "小明 播放",
    "lastActorId": "c0ffee",
    "updatedAt": 1730000000100,
    "resumeAt": 0
  }
}
```

字段语义：

- `seq`：房间内单调递增整数（每次状态变更 +1）。客户端**必须**丢弃 `seq` 不大于本地已应用 `seq` 的快照。
- `playing` / `anchorVideoTime` / `anchorServerTime` / `rate`：播放锚点。任意时刻的房间期望播放位置为
  `projectTime(state, serverNowMs)`（见 `extension/lib/syncmath.js`）：暂停时等于 `anchorVideoTime`；播放时为 `anchorVideoTime + max(0, serverNowMs - anchorServerTime) / 1000 * rate`。
- `url` / `title`：最近一次 `ACTION` 上报的媒体地址与标题（已做规范化：去除 `spm_id_from`、`from_source`、`t`、`utm_source`、`vd_source` 等追踪参数）。空串表示未知。
- `peers`：成员列表（按加入顺序）。`buffering` 表示该成员当前上报缓冲中；`stalled` 表示缓冲超过 `BUFFER_MAX_HOLD_MS`（默认 20000ms）被房间放弃等待。
- `lastActor`：人类可读的最后操作者描述，例如 `"小明 暂停"`、`"小明 1.25x"`、`"小明 跳转"`、`"系统 恢复播放"`。
- `lastActorId`：最后操作者的 `peerId`（系统恢复播放时为空串）。**领导者豁免**：客户端在 `playing=true` 分支若发现 `lastActorId === 自身 peerId`，应跳过自我漂移纠偏——操作者的画面即参考，避免本地倍速 / 跳转被尚未往返的陈旧房间状态拉回。暂停 / 缓冲协调分支不受此豁免影响，仍跟随全屋。
- `resumeAt`：若 > 0，表示服务端计划在该 `serverTime`（毫秒）恢复播放；客户端应按 `resumeAt - serverNow` 延迟执行。缓冲结束恢复播放时使用，用于吸收网络抖动。
- `serverTime`：服务端发出该快照的时刻，客户端可用于校验/修正本地时钟偏移。

`peers` 中的 `id` 是服务端分配的 `peerId`，客户端不得据此推断任何权限（协议无"房主"概念，任何成员都可发起动作）。

## 5. 运行时消息

### 5.1 `PING` / `PONG`

```json
{ "type": "PING", "t0": 1730000000000 }
{ "type": "PONG", "t0": 1730000000000, "t1": 1730000000031, "t2": 1730000000032 }
```

`t0`/`t1`/`t2` 均为客户端/服务端本地毫秒时间戳（`Date.now()`）。客户端记录 `t3 = Date.now()` 后用
`SyncPulseSync.estimateOffset([{t0,t1,t2,t3}])` 得到 `{offsetMs, rttMs}`；`serverNow ≈ Date.now() + offsetMs`。
建议采样间隔 15 秒，保留最近 8 个样本。服务端对 `PING` 的处理优先级最高，不受 `ACTION` 限流影响，但仍计入总速率限制。

### 5.2 `ACTION`

```json
{ "type": "ACTION", "op": "play", "videoTime": 128.5, "rate": 1, "url": "https://…", "title": "…", "clientSeq": 7 }
```

- `op` ∈ `play` | `pause` | `seek` | `rate`。
- `videoTime`：有限数，`0 ≤ v ≤ 604800`（7 天，秒）。
- `rate`：`op` 为 `rate` 时必填，其余可选；`0.25 ≤ rate ≤ 4`。
- `url`：可选，最长 2048；`title`：可选，最长 200。
- `clientSeq`：客户端自增整数，仅用于日志与排错，服务端原样回显在 `ROOM_STATE.state.lastClientSeq`。
- 服务端处理：
  1. 校验失败 → `ERROR{code:"BAD_ACTION", fatal:false}`，不改状态。
  2. 更新锚点：`anchorVideoTime = videoTime`，`anchorServerTime = now`，`rate`（若提供）。
  3. `play`：若当前有成员缓冲中，则 `playing=false` 并记录 `wasPlayingBeforeBuffer=true`；否则 `playing=true`。
  4. `pause`：`playing=false`，清除 `wasPlayingBeforeBuffer`。
  5. `seek`：保持 `playing` 不变。
  6. `rate`：保持 `playing` 不变，更新 `rate`。
  7. `seq += 1`，`lastActor` 更新，广播 `ROOM_STATE`。
- 限流：`ACTION` 独立限流 `ACTION_RATE_PER_10S`（默认 20）。

### 5.3 `BUFFER_STATE`

```json
{ "type": "BUFFER_STATE", "isBuffering": true, "currentTime": 128.5, "reason": "buffer" }
```

- `isBuffering`：布尔，必填。`currentTime`：有限数，范围同 `videoTime`。
- `reason` ∈ `buffer` | `ad` | `stall`（默认 `buffer`），仅用于日志与 HUD 文案。
- 服务端处理：
  - `isBuffering=true` 且该成员未在缓冲集合：加入集合；若房间正在播放，则 `playing=false`、`anchorVideoTime=currentTime`、`anchorServerTime=now`、`wasPlayingBeforeBuffer=true`、`lastActor="<name> 缓冲中"`。
  - `isBuffering=false` 且该成员在缓冲集合：移除；若集合为空且 `wasPlayingBeforeBuffer`，则 `playing=true`、`anchorServerTime=now`、`resumeAt=now+RESUME_DELAY_MS`（默认 200）、`lastActor="系统 恢复播放"`。
  - 任一成员缓冲持续超过 `BUFFER_MAX_HOLD_MS`：该成员标记 `stalled=true` 并从等待集合中移除，房间按上述规则恢复；`stalled` 成员在下次上报 `isBuffering=false` 或重连后清除标记。
  - 每次变更 `seq += 1` 并广播。

### 5.4 `LEAVE` / `LEFT`

```json
{ "type": "LEAVE" }
{ "type": "LEFT", "reason": "client" }
```

服务端清理成员（含缓冲集合）、广播 `ROOM_STATE`，然后关闭连接（1000）。

### 5.5 `ERROR`

```json
{ "type": "ERROR", "code": "RATE_LIMIT", "message": "rate limit exceeded", "fatal": true }
```

`code` 取值（客户端据此决定提示与是否自动重连）：

| code | fatal | 含义 | 客户端行为 |
| --- | --- | --- | --- |
| `BAD_MESSAGE` | true | JSON 非法 / 不是对象 / 缺 `type` | 断开并重连 |
| `PAYLOAD_TOO_LARGE` | true | 超过 `MAX_MESSAGE_BYTES` | 断开并重连 |
| `RATE_LIMIT` | true | 超过速率限制 | 退避后重连 |
| `UNSUPPORTED_VERSION` | true | 协议版本不匹配 | 停止重连并提示升级 |
| `NOT_JOINED` | true | 未认证就发送运行时消息 | 断开并重连 |
| `ALREADY_JOINED` | true | 重复认证 | 断开并重连 |
| `BAD_ROOM_ID` | false | 房间号格式非法 | 提示用户修改 |
| `ROOM_FULL` | true | 房间人数达 `MAX_PEERS` | 提示并停止重连 |
| `ROOM_CAPACITY` | true | 服务端房间数达 `MAX_ROOMS` | 提示并停止重连 |
| `AUTH_FAILED` | true | proof/verifier 校验失败 | 提示密码错误，停止自动重连 |
| `AUTH_LOCKED` | true | 该 IP 认证失败次数过多 | 提示稍后再试 |
| `TICKET_INVALID` | true | ticket 过期或签名错误 | 回退到挑战流程 |
| `BAD_ACTION` | false | 动作字段非法 | 忽略 |
| `BAD_BUFFER_STATE` | false | 缓冲字段非法 | 忽略 |
| `SERVER_SHUTDOWN` | true | 服务端优雅关闭 | 退避后重连 |
| `INTERNAL` | true | 服务端内部错误 | 退避后重连 |

`message` 为英文/中文可读说明，最长 200 字符，不保证稳定，**不得**用于程序分支判断。

## 6. 限流与容量（服务端必须实现）

| 项 | 默认值 | 环境变量 |
| --- | --- | --- |
| 单连接总速率 | 60 条 / 10 秒 | `RATE_LIMIT_PER_10S` |
| `ACTION` 速率 | 20 条 / 10 秒 | `ACTION_RATE_PER_10S` |
| 单 IP 新连接 | 30 次 / 分钟 | `CONN_RATE_PER_MIN` |
| 认证失败锁定 | 10 次 / 5 分钟 | `AUTH_FAIL_LIMIT`、`AUTH_FAIL_WINDOW_MS` |
| 单房间人数 | 20 | `MAX_PEERS` |
| 房间总数 | 1000 | `MAX_ROOMS` |
| 全局连接数 | 2000 | `MAX_CONNECTIONS` |
| 空房间回收 | 5 分钟 | `ROOM_TTL_MS` |
| 挑战有效期 | 60 秒 | `CHALLENGE_TTL_MS` |
| ticket 有效期 | 15 分钟 | `TICKET_TTL_MS` |
| 缓冲最长等待 | 20 秒 | `BUFFER_MAX_HOLD_MS` |
| 恢复播放延迟 | 200 毫秒 | `RESUME_DELAY_MS` |

## 7. 共享同步数学模块

`extension/lib/syncmath.js` 是 **UMD 风格**的单一事实来源，扩展端（经典 content script / service worker）与服务端（CommonJS `require`）共用同一份实现。导出对象 `SyncPulseSync`：

```js
SyncPulseSync.projectTime(state, serverNowMs)      // -> 秒
SyncPulseSync.estimateOffset(samples)              // samples:[{t0,t1,t2,t3}] -> {offsetMs, rttMs}
SyncPulseSync.classifyDrift(diffSec, opts?)        // -> {mode:'none'|'nudge'|'seek', rateFactor}
SyncPulseSync.clampRate(rate)                      // -> [0.25, 4] 内
SyncPulseSync.isNewerState(state, lastSeq)         // -> boolean
SyncPulseSync.normalizeMediaUrl(raw, extraParams?) // -> 去掉追踪参数与 hash 的 URL
SyncPulseSync.isValidVideoTime(v)                  // -> boolean（0 ≤ v ≤ 604800）
SyncPulseSync.clampRate(rate)                      // 同上
SyncPulseSync.DEFAULT_TOLERANCE                    // {none:0.08, nudge:0.35, seek:1.2, maxNudge:0.05}
SyncPulseSync.MIN_RATE / MAX_RATE / MAX_VIDEO_TIME / TRACKING_PARAMS
```

服务端与扩展端**必须**复用该模块（服务端 `require('../extension/lib/syncmath.js')`），不得各自重写投影或漂移判定逻辑。

`classifyDrift` 语义（`diffSec = expected - actual`）：
- `|diff| < tolerance.none` → `{mode:'none', rateFactor:1}`
- `tolerance.none ≤ |diff| < tolerance.nudge` → `{mode:'nudge', rateFactor: 1 + clamp(diff*0.25, -maxNudge, maxNudge)}`（追赶时加速、落后时减速）
- `|diff| ≥ tolerance.nudge` → `{mode:'seek', rateFactor:1}`
- `|diff| ≥ tolerance.seek` 时调用方应同时重置 `playbackRate`（`classifyDrift` 通过 `hard:true` 标记）

## 8. 兼容性

- v3 服务端默认拒绝 v2 客户端（`HELLO.v < 3` → `UNSUPPORTED_VERSION`）。
- 设置 `ALLOW_LEGACY_AUTH=1` 时，服务端额外接受 v2 的 `JOIN{roomId, passcodeHash, name}`，其房间 verifier 视为 `sha256(passcode)` 十六进制（仅用于迁移期，**不得**在生产开启）。
- 客户端不得依赖服务端未在本文档列出的字段；未知字段必须被忽略。
