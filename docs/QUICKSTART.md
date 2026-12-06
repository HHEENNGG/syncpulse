# SyncPulse 同频 · 快速上手

5 分钟从零到「和朋友同步看片」。适用版本 **1.0.0**。

> 只需要本机体验：照「一、二、三」做即可。
> 要给朋友远程用：看完「四、公网部署」再分享。

---

## 准备

- **Node.js 20+**（开发验证于 v24）。检查：`node -v`。
- **Chrome 或 Edge** 浏览器。
- Windows PowerShell 若提示 `npm` 被执行策略拦截，改用 `npm.cmd`（如 `npm.cmd install`）。

---

## 一、启动服务端

```bash
cd server
npm install        # 首次安装依赖（ws；可选 ioredis）
npm start          # 默认 ws://0.0.0.0:8090，内存房间
```

看到监听日志即成功。验证：浏览器或命令行访问 <http://127.0.0.1:8090/healthz> 应返回正常。

- 换端口：`PORT=9000 npm start`（Windows PowerShell：`$env:PORT=9000; npm start`）。
- 默认端口用 **8090** 而非 8080，是为了避开 Steam 等程序对 `127.0.0.1:8080` 的抢占。

> 本机/可信内网可直接用明文 `ws://`。**公网必须 `wss://`**，见第四节。

---

## 二、安装扩展

**方式 A：从源码加载（开发）**
1. 打开 `edge://extensions`（或 `chrome://extensions`）。
2. 开启「开发人员模式」。
3. 点「加载解压缩的扩展」→ 选择项目的 `extension/` 文件夹。

**方式 B：从发行包加载**
1. 解压 `SyncPulse-extension-v1.0.0.zip` 到任意文件夹。
2. 同上，「加载解压缩的扩展」→ 选解压出的文件夹（含 `manifest.json` 的那层）。

安装后工具栏出现 SyncPulse 图标。

---

## 三、一起看

1. **打开视频页**：在浏览器打开任意受支持的视频（YouTube / Bilibili / 优酷 / 爱奇艺 / 腾讯视频 / Vimeo，或任意含 `<video>` 的网页）。
2. **点扩展图标**，在弹窗填写：
   - 服务器地址：`ws://127.0.0.1:8090`（本机默认）
   - 房间号：自定义（3–40 位字母/数字/`_`/`-`），或点「随机」
   - 密码：房间口令（可留空＝无密码房间）
   - 昵称：你的显示名
3. 点「**加入**」。扩展自动发现页面主播放器并绑定当前标签页。
4. **分享房间**：点「复制邀请」把文本发给朋友（含房间号与服务器，**不含密码**——密码请另行单独告知）。
5. 朋友各自打开**同一视频**、加入**同一房间号 + 密码**，即可同步：任何人播放/暂停/跳转/倍速，其他人亚秒级跟随；有人缓冲全屋暂停等待。

### 弹窗能做什么
- 查看成员、RTT、播放状态；复制邀请；退出房间。
- 「打开播放页」直达房间视频。
- 「播放器」下拉手动选主播放器（页面有多个视频时）。
- 「从剪贴板识别加入」：复制邀请文本后一键解析加入。
- 底部「日志」面板查看连接/错误/重连记录，便于排查。

### 选项页（右键图标 → 选项）
HUD 开关与位置、同步行为、纠偏容差、导出配置。

---

## 四、公网部署（给朋友远程用）

明文 `ws://` 不能暴露到公网。要点：

1. **反向代理终结 TLS**：用 Nginx / Caddy 把 `wss://你的域名` 转发到服务端 `127.0.0.1:8090`，并转发 `Upgrade` / `Connection` 头。
2. **固定票据密钥**：设 `TICKET_SECRET=<32字节hex>`（`openssl rand -hex 32`），否则重启后所有重连票据失效。
3. **持久化**（可选）：`STORAGE=file`（单进程快照）或 `STORAGE=redis`（多副本共享，需配粘性会话）。
4. 扩展弹窗服务器地址改填 `wss://你的域名`。

**Docker 一键起**（构建上下文＝服务端部署包根目录）：
```bash
docker build -f server/Dockerfile -t syncpulse-server .
docker run -d -p 8090:8090 -v syncpulse-data:/data \
  -e TICKET_SECRET=<32字节hex> syncpulse-server
```

完整环境变量、反代配置示例、Redis 多实例见 [DEPLOY.md](DEPLOY.md) 与 `server/README.md`。

---

## 五、连不上？按序排查

| 现象 | 处理 |
| --- | --- |
| 弹窗「连接失败」 | ① 服务端是否已启动？② 弹窗地址端口与服务端一致？③ 端口被占用？`Get-NetTCPConnection -State Listen -LocalPort 8090`（Win）/ `lsof -i:8090`（mac/Linux），必要时换端口 |
| 改端口后仍连旧地址 | 扩展管理页**重新加载扩展**，并把弹窗地址更新为新端口（旧配置可能存于浏览器 storage） |
| 提示需要 `wss://` | HTTPS 页面访问远程服务必须用 `wss://`；本机 `ws://127.0.0.1` 不受限 |
| 加入报 AUTH_FAILED | 房间密码不对；或邀请里密码是「请单独告知」占位——需手动输入真实密码 |
| 页面「无视频」 | 用弹窗「播放器」下拉手动选定正确的标签页/播放器 |
| 画面不同步 | 看 HUD 偏差值；选项页可调纠偏容差；确认两端是同一视频 |

---

## 六、验证安装（可选，开发者）

```bash
# 项目根目录
npm run check        # 全仓语法 + manifest 引用校验
npm test             # 203 项单测（服务端 156 + 扩展 47）
npm run test:e2e     # 34 项端到端（需本地 Edge；E2E_HEADED=1 可看界面）
```

---

## 延伸阅读

- [README.md](../README.md)：项目总览与功能一览
- [PROTOCOL.md](PROTOCOL.md)：v3 线上协议
- [INTERNAL_API.md](INTERNAL_API.md)：扩展内部契约
- [ARCHITECTURE.md](ARCHITECTURE.md)：架构与设计约束
- [DEPLOY.md](DEPLOY.md)：生产部署详解
