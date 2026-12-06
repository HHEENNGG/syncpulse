# SyncPulse 服务端

多人同步观影的房间协调服务（WebSocket，协议 v3）。单进程内存房间为默认形态，可切换文件 / Redis 持久化。

## 快速开始

```bash
cd server
npm install
npm start          # 默认 ws://0.0.0.0:8090，内存房间
```

> 默认端口为 **8090**，避开 Steam 等程序对 `8080` 的常见占用（`127.0.0.1:8080` 被抢占时，发往 loopback 的连接会被截胡，导致扩展"连接失败"）。如需改端口：`PORT=9000 npm start`，并在扩展弹窗把服务器地址改为对应 `ws://127.0.0.1:9000`。

开发模式（文件变更自动重启）：

```bash
npm run dev        # node --watch src/index.js
```

## 测试与检查

```bash
npm test           # node --test test/（单元 + 真实 ws 集成）
npm run check      # 语法检查
```

## 配置

所有配置经环境变量注入，启动时全量校验，非法值立即报错退出。完整变量见 [`.env.example`](.env.example) 与 [`../docs/DEPLOY.md`](../docs/DEPLOY.md)。关键项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `8090` / `0.0.0.0` | 监听地址 |
| `STORAGE` | `memory` | `memory` \| `file` \| `redis` |
| `STORAGE_FILE` | `data/rooms.json` | file 后端落盘路径（相对 cwd） |
| `REDIS_URL` | `redis://127.0.0.1:6379` | redis 后端连接串 |
| `TICKET_SECRET` | 随机 | 票据签名密钥；多实例须固定同一值 |
| `KDF_ITERATIONS` | `210000` | PBKDF2 迭代次数 |
| `TRUST_PROXY` | `0` | 可信反代后设 1，取 X-Forwarded-For |
| `LOG_FORMAT` | `json` | `json` \| `pretty` |

## 存储后端

- **memory**：单进程、重启即失，适合本地开发。
- **file**：防抖落盘 `STORAGE_FILE`，重启可恢复房间，适合单机持久化。
- **redis**：多实例共享房间状态（需 `ioredis`，已列为 optionalDependency）；所有实例必须使用同一 `TICKET_SECRET`，且负载均衡需粘性会话（同一房间的连接落同一实例）。

## 运维端点

| 端点 | 说明 |
| --- | --- |
| `GET /healthz` | 存活探针；优雅关闭中返回 503 |
| `GET /readyz` | 就绪探针；存储不健康时 503 |
| `GET /metrics` | Prometheus 指标（房间 / 成员 / 连接 / 消息 / 错误 / 认证 / 限流） |

## Docker

构建上下文为**项目根目录**（服务端共享 `extension/lib/syncmath.js`）：

```bash
# 在 syncpulse/ 根目录
docker build -f server/Dockerfile -t syncpulse-server .
docker run -d -p 127.0.0.1:8090:8090 -v syncpulse-data:/data \
  -e TICKET_SECRET="$(openssl rand -hex 32)" syncpulse-server
```

详见 [`../docs/DEPLOY.md`](../docs/DEPLOY.md)。

## 安全

- 公网部署务必经可信反代启用 **WSS**（HTTPS 页面下浏览器强制要求安全 WebSocket）。
- 认证为 PBKDF2-SHA256 + HMAC 挑战证明 + 一次性 nonce + 可轮换票据；认证失败按 IP 锁定。
- 生产固定 `TICKET_SECRET`，关闭 `ALLOW_LEGACY_AUTH`，仅在可信代理后开启 `TRUST_PROXY`。
