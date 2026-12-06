# SyncPulse 同频 1.0 — 多人同步观影

SyncPulse 让身处不同地方的人**同步观看同一部视频**：任何人播放、暂停、跳转或调整倍速，房间内其他成员的画面会在亚秒级内跟随；有人缓冲时全屋暂停等待，恢复后协调续播。

项目由两部分组成：

- **浏览器扩展**（Chrome / Edge，Manifest V3）：发现页面播放器、执行同步、渲染房间 HUD、提供连接弹窗与选项页。
- **Node.js WebSocket 房间服务**：权威房间状态、挑战‑响应认证、时钟锚点投影、缓冲协调、限流与回收、健康检查与指标。

> **当前版本 1.0.0 · 功能完整、测试全绿**：服务端 156 项 + 扩展 47 项 = **203 项单测**、**34 项端到端**（协议 17 + 真实 Edge 双实例扩展 17）全部通过，全仓语法检查 0 问题。
> 想最快跑起来 → [docs/QUICKSTART.md](docs/QUICKSTART.md)；生产部署 → [docs/DEPLOY.md](docs/DEPLOY.md)（务必配置 WSS）。

## 本版亮点

- **剪贴板一键加入**：复制邀请文本（含房间号/服务器）后，弹窗「从剪贴板识别加入」自动解析并加入；也支持裸房间号、ws 地址、视频链接。邀请的生成与解析集中在 `lib/invite.js`，格式永不漂移。
- **运行日志面板**：弹窗底部实时显示后台日志（连接/加入/错误/重连/开片/绑定），可清空，便于排查。
- **一键开片**：房间面板「打开播放页」直达房间视频。
- **HUD 智能隐藏**：未加入房间时悬浮层自动隐藏，不干扰正常浏览。
- 邀请文本出于安全**不含真实口令**；识别到加密房间会提示先单独获取密码，而非盲目连接报错。

## 功能一览

| 能力 | 说明 |
| --- | --- |
| 同步播放 | 播放 / 暂停 / 跳转 / 倍速实时广播，服务端时间锚点投影，客户端三档纠偏（忽略 / 微调倍速 / 硬跳转） |
| 缓冲协调 | 任一成员缓冲 → 全屋暂停；恢复后带 `resumeAt` 协调续播；缓冲超时标记 `stalled` 并放行房间 |
| 抗重放认证 | PBKDF2‑SHA256 派生密钥 + HMAC 挑战证明 + 一次性 nonce + 可轮换会话票据（ticket），详见 [docs/PROTOCOL.md](docs/PROTOCOL.md) |
| 站点适配器 | YouTube、Bilibili、优酷、爱奇艺、腾讯视频、Vimeo 专用适配 + 通用兜底；SPA 导航监听、广告识别、主播放器打分 |
| 多视频选主 | 自动按可见面积打分选主播放器，弹窗可手动指定副播放器并按站点记忆 |
| 房间 HUD | 开放 Shadow DOM 悬浮层，显示连接状态 / 房间号 / 成员数 / 播放态 / 偏差 / 缓冲卡住 / 最近操作者；未加入房间时自动隐藏 |
| 居中操作提示 | 他人播放 / 暂停 / 跳转 / 倍速时，画面中央浮现「操作者 + 动作」浮层（2.6s 自动淡出，可在选项关闭） |
| 新成员自动开片 | 有新成员加入时后台新标签页打开房间视频；自己加入已有房间且停留在 newtab 等内部页时，前台开片并自动绑定（不覆盖你主动选择的视频页） |
| 标签页选择器 | 弹窗「播放器」区下拉列出所有网页标签页，可直接选定要同步的页 |
| 一键开片 / 剪贴板加入 | 房间面板「打开播放页」直达房间视频；连接区「从剪贴板识别加入」自动解析邀请并加入 |
| 运行日志面板 | 弹窗底部实时后台日志，可清空 |
| 稳定自动跳转 | 房间 URL 与当前页不一致时自动跳转；sessionStorage 去重 + 冷却 + 页面加载宽限，杜绝 SPA 跳转循环 |
| 领导者豁免 | 最近操作者不追逐自己的回声，避免本地倍速 / 跳转被陈旧房间状态拉回 |
| 断线重连 | 指数退避 + generation 防旧回调 + ticket 快速重连；Service Worker 回收后从 storage 重建 |
| 存储后端 | 内存（默认）/ 文件快照 / Redis（多实例共享），见 [docs/DEPLOY.md](docs/DEPLOY.md) |
| 运维 | 结构化日志、Prometheus `/metrics`、`/healthz` `/readyz`、优雅关闭、全量环境变量启动校验 |

## 目录结构

```text
syncpulse/
├─ extension/                 MV3 扩展
│  ├─ manifest.json
│  ├─ background.js           经典 Service Worker：连接生命周期 / 认证 / 重连 / 消息路由 / 日志缓冲
│  ├─ content_main.js         MAIN World：闭合 Shadow DOM 桥接
│  ├─ content_isolated.js     ISOLATED World：播放器发现 / 同步执行 / 缓冲 / HUD 调度
│  ├─ content_hud.js          房间 HUD（开放 Shadow DOM）
│  ├─ lib/                    syncmath（共享算法）/ config / protocol / backoff / invite（UMD，可 Node require）
│  ├─ adapters/               registry + youtube / bilibili / youku / iqiyi / tencent / vimeo
│  ├─ popup/                  连接弹窗（状态 / 成员 / 播放器列表 / 快捷设置 / 日志）
│  ├─ options/                选项页（HUD / 同步行为 / 容差 / 导出）
│  └─ test/                   扩展单测（node:test）
├─ server/                    Node.js WebSocket 房间服务
│  ├─ server.js               入口 shim → src/index.js
│  ├─ src/                    config / logger / protocol / auth / rateLimit / roomManager
│  │  ├─ storage/             memory / file / redis
│  │  └─ metrics / http / server / index
│  ├─ test/                   服务端单测 + 真实 ws 集成测试
│  ├─ Dockerfile / .env.example / README.md
├─ tests/e2e/                 端到端：协议套件 + Edge 双实例扩展套件
├─ scripts/check.js           全仓语法检查 + manifest 引用校验 + 共享算法导出校验
├─ docs/                      QUICKSTART / PROTOCOL / INTERNAL_API / ARCHITECTURE / DEPLOY
└─ package.json               根脚本（start / check / test / test:e2e）
```

> 服务端 `src/protocol.js`、`src/roomManager.js` 通过相对路径复用 `extension/lib/syncmath.js`，保证客户端与服务端的投影 / URL 规范化算法**逐字节一致**。独立部署服务端时务必保留该文件（见部署包说明）。

## 快速开始

要求 **Node.js 20+**（开发验证于 v24）。Windows PowerShell 下若 `npm` 被执行策略拦截，请用 `npm.cmd`。完整图文步骤见 [docs/QUICKSTART.md](docs/QUICKSTART.md)。

### 1. 启动服务端

```bash
cd server
npm install
npm start          # 默认 ws://0.0.0.0:8090，内存房间
```

仅用于本机 / 可信内网开发。**公网部署必须经可信反向代理配置 TLS/WSS**，不要把明文 WS 暴露到公网。

> **连接失败排查**：默认端口为 **`8090`**（避开 Steam 等程序常抢占的 `8080`）。若连不上：① 确认服务端已启动且端口与弹窗「服务器地址」一致；② 用 `Get-NetTCPConnection -State Listen -LocalPort 8090`（Windows）或 `lsof -i:8090`（macOS/Linux）查端口占用，必要时 `PORT=9000 npm start` 换端口并同步修改弹窗地址；③ 改过端口后需在扩展管理页**重新加载扩展**并更新弹窗地址。

### 2. 安装扩展

1. 打开 Chrome / Edge 扩展管理页（`chrome://extensions` 或 `edge://extensions`）。
2. 开启「开发者模式」。
3. 「加载已解压的扩展程序」→ 选择 `extension/` 目录（或解压发行包 `SyncPulse-extension-v1.0.0.zip` 后选择解压目录）。
4. 点击工具栏图标，在弹窗填写服务端地址、房间号、密码与昵称，点「加入」。
5. 打开任意受支持的视频页，扩展会自动发现主播放器并绑定当前标签页。

### 3. 一起看

把房间号 + 密码分享给朋友（弹窗「复制邀请」生成文本，**不含真实密码**），各自加入同一房间即可同步。弹窗可查看成员、RTT、播放状态，手动选主播放器，从剪贴板识别加入，或退出房间。

## 测试

```bash
# 根目录
npm run check        # 全仓语法 + manifest 引用 + 共享算法导出校验（55 文件 0 问题）
npm test             # 服务端 156 + 扩展 47 = 203 项单测
npm run test:e2e     # 34 项端到端（协议 17 + Edge 双实例扩展 17）
```

端到端测试会自动启动临时服务端与本地媒体夹具，并用 `playwright-core` 驱动两个 Edge 实例加载扩展、加入同一房间、验证播放 / 暂停 / 跳转 / 倍速跟随、HUD、手动选主与退出。

- 默认无头运行；`E2E_HEADED=1` 可观察浏览器界面。
- 默认 `E2E_CHANNEL=msedge`；可用 `E2E_EXECUTABLE` 指定浏览器可执行文件。
- 浏览器阶段默认「失败则跳过整体」；设 `E2E_REQUIRE_BROWSER=1` 可要求浏览器阶段必须通过。

## 发行包

| 包 | 内容 | 用途 |
| --- | --- | --- |
| `SyncPulse-extension-v1.0.0.zip` | 扩展全部运行文件（manifest 在压缩包根，已排除单测） | 解压后「加载已解压的扩展」 |
| `SyncPulse-server-v1.0.0.zip` | 服务端源码 + 共享 `syncmath.js` + Dockerfile/.env.example/README | 独立部署房间服务 |

## 协议与架构

- [docs/QUICKSTART.md](docs/QUICKSTART.md)：合并快速上手（服务端 + 扩展 + 一起看 + 排错）。
- [docs/PROTOCOL.md](docs/PROTOCOL.md)：v3 线上协议（握手、认证时序、消息表、错误码、限流默认值）。
- [docs/INTERNAL_API.md](docs/INTERNAL_API.md)：扩展内部契约（storage key、popup↔background↔content 消息、适配器接口）。
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：数据流、核心设计约束与模块划分。
- [docs/DEPLOY.md](docs/DEPLOY.md)：生产部署（WSS 反代、存储后端、Redis 多实例、Docker、环境变量全表）。

## 安全说明

- 房间口令经 PBKDF2‑SHA256（默认 210000 次迭代）派生密钥，认证用 HMAC 挑战证明，nonce 一次性、票据可轮换；口令本身不上线，邀请文本也不含口令。
- 服务端对房间号、字段类型 / 范围、消息大小、消息速率、连接速率、认证失败次数、房间 / 成员容量做校验与限流。
- HTTPS 页面访问远程服务时浏览器要求 `wss://`；扩展弹窗会对公网明文 `ws://` 给出提示。
- 本项目是同步观影工具，不绕过任何站点的 DRM / 付费墙；各成员需自行合法访问视频内容。

## 许可证

[MIT](LICENSE) © 2026 HHEENNGG。可自由使用、修改、分发与商用，保留版权与许可声明即可；软件按「现状」提供，不含任何担保。
