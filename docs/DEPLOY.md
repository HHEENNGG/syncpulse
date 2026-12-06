# SyncPulse 服务端生产部署指南

本文档覆盖把 SyncPulse 房间服务部署到公网 / 内网生产环境的要点：WSS 终止、存储后端、多实例、Docker、环境变量全表与运维端点。

> 核心原则：**浏览器扩展在 HTTPS 页面下只能连 `wss://`**。生产环境必须在可信反向代理上终止 TLS，再以明文 WS 转发到后端；绝不把明文 `ws://` 直接暴露到公网。

## 1. 前置要求

- Node.js 20+（Docker 镜像用 22-alpine）。
- 一个可信反向代理（Nginx / Caddy / Traefik 等）用于 TLS 终止与 WebSocket 升级。
- 可选：Redis 6+（多实例共享房间状态时）。
- 安装依赖：`cd server && npm install --omit=dev`（`ws` 为必需依赖，`ioredis` 为可选依赖，仅 Redis 后端需要）。

## 2. 启动

```bash
cd server
npm start                 # node server.js → src/index.js
# 或开发热重载
npm run dev               # node --watch src/index.js
```

所有配置经环境变量注入，`loadConfig()` 在启动时全量校验，非法值立即 `ConfigError` 退出（不会等到首个连接才报错）。

## 3. 环境变量全表

默认值见 `server/src/config.js` 的 `DEFAULTS`，与 `docs/PROTOCOL.md §6` 一致。

### 网络与容量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8090` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；仅本机调试可设 `127.0.0.1` |
| `MAX_CONNECTIONS` | `2000` | 全局并发连接上限 |
| `MAX_ROOMS` | `1000` | 全局房间数上限 |
| `MAX_PEERS` | `20` | 单房间成员上限 |
| `MAX_MESSAGE_BYTES` | `16384` | 单帧最大字节数，超限 `PAYLOAD_TOO_LARGE` 并关闭 |
| `TRUST_PROXY` | `0` | 设为 `1` 时从 `X-Forwarded-For` 取客户端 IP（仅在可信反代后开启） |

### 限流与认证

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RATE_LIMIT_PER_10S` | `60` | 单连接每 10s 消息总数上限 |
| `ACTION_RATE_PER_10S` | `20` | 单连接每 10s ACTION 数上限 |
| `CONN_RATE_PER_MIN` | `30` | 单 IP 每分钟新建连接上限 |
| `AUTH_FAIL_LIMIT` | `10` | 单 IP 认证失败次数阈值，超限锁定 |
| `AUTH_FAIL_WINDOW_MS` | `300000` | 认证失败计数窗口（5min） |
| `KDF_ITERATIONS` | `210000` | PBKDF2 迭代次数（范围 100000–2000000） |
| `CHALLENGE_TTL_MS` | `60000` | 一次性 nonce 有效期 |
| `TICKET_TTL_MS` | `900000` | 会话票据有效期（15min） |
| `TICKET_SECRET` | 空→随机 | 票据 HMAC 密钥；**多实例必须显式设为同一固定值**，否则跨实例票据互不认。建议 `openssl rand -hex 32` |
| `ALLOW_LEGACY_AUTH` | `0` | 设 `1` 兼容 v2 `JOIN{passcodeHash}`（不建议生产开启） |

### 房间生命周期

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ROOM_TTL_MS` | `300000` | 空房间回收延时（5min） |
| `BUFFER_MAX_HOLD_MS` | `20000` | 缓冲暂停最长保持，超时标记 `stalled` 并放行房间 |
| `RESUME_DELAY_MS` | `200` | 缓冲恢复后协调续播延时 |

### 存储

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `STORAGE` | `memory` | `memory` / `file` / `redis` |
| `STORAGE_FILE` | `data/rooms.json` | file 后端快照路径（相对进程 cwd） |
| `STORAGE_DEBOUNCE_MS` | `500` | file 后端防抖写盘间隔 |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis 连接串 |
| `REDIS_PREFIX` | `syncpulse` | Redis key 前缀 |
| `REDIS_PASSWORD` | 空 | Redis 密码（也可写在 REDIS_URL 中） |

### 日志

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `silent` |
| `LOG_FORMAT` | `json` | `json` / `pretty`（**仅这两个合法**，其它值启动即 ConfigError） |

## 4. 存储后端选择

- **memory**（默认）：房间仅在内存，进程重启即失。适合单进程、可接受重启丢房的场景。
- **file**：防抖快照到 `STORAGE_FILE`，重启恢复房间元数据。适合单进程持久化。注意把快照路径挂到持久卷。
- **redis**：房间元数据存 Redis，并通过订阅 / 发布跨实例转发广播。适合多实例水平扩展。

### 多实例注意事项

1. 所有实例设**同一固定 `TICKET_SECRET`**，否则票据跨实例失效。
2. 用 `STORAGE=redis` + 同一 `REDIS_URL` / `REDIS_PREFIX`。
3. 反向代理对 WebSocket 做**粘性会话**（同一房间 / 连接落到同一实例），或依赖 Redis 广播跨实例转发；连接级状态（socket）仍在各自实例。
4. 限流计数默认按实例内存计；多实例下如需全局限流，应在反代层补充。

## 5. WSS 反向代理

### Nginx 示例

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    server_name sync.example.com;

    ssl_certificate     /etc/letsencrypt/live/sync.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/sync.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8090;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;     # 长连接保活
        proxy_send_timeout 3600s;
    }
}
```

后端设 `TRUST_PROXY=1`、`HOST=127.0.0.1`（仅监听本机，由反代转发）。扩展弹窗服务端地址填 `wss://sync.example.com`。

### Caddy 示例（自动 TLS）

```caddyfile
sync.example.com {
    reverse_proxy 127.0.0.1:8090
}
```

Caddy 自动处理 WebSocket 升级与证书续期。

## 6. Docker

`server/Dockerfile` 基于 `node:22-alpine`，`npm ci --omit=dev`，默认 `STORAGE=file STORAGE_FILE=/data/rooms.json`，`VOLUME /data`，`USER node`，`EXPOSE 8090`，`HEALTHCHECK` wget `/healthz`。

> **构建上下文必须是项目根目录**（`syncpulse/`），因为服务端运行时共享 `extension/lib/syncmath.js`（`src/protocol.js`、`src/roomManager.js` 均 `require('../../extension/lib/syncmath.js')`）。镜像会一并打包该共享文件，不在服务端复制副本。根目录 `.dockerignore` 负责排除 `node_modules` 等。

```bash
# 在 syncpulse/ 根目录执行（注意 -f 指向 server/Dockerfile，上下文为 .）
docker build -f server/Dockerfile -t syncpulse-server .
docker run -d --name syncpulse \
  -p 127.0.0.1:8090:8090 \
  -v syncpulse-data:/data \
  -e TICKET_SECRET="$(openssl rand -hex 32)" \
  -e LOG_FORMAT=json \
  syncpulse-server
```

多实例 / Redis：

```bash
docker run -d --name syncpulse \
  -p 127.0.0.1:8090:8090 \
  -e STORAGE=redis \
  -e REDIS_URL=redis://redis-host:6379 \
  -e TICKET_SECRET="<所有实例同一固定值>" \
  -e TRUST_PROXY=1 \
  syncpulse-server
```

## 7. 运维端点

| 端点 | 说明 |
| --- | --- |
| `GET /healthz` | 存活探针；优雅关闭中返回 503 |
| `GET /readyz` | 就绪探针；`storage.health().ok` 为 false 时 503 |
| `GET /metrics` | Prometheus 指标：`syncpulse_rooms` / `peers` / `connections` / `messages_total{direction,type}` / `errors_total{code}` / `auth_attempts_total{outcome}` / `rate_limited_total{scope}` / `actions_total{op}` / `storage_ops_total{op,outcome}` |

HTTP 监听失败仅记日志、不致命（WebSocket 仍可用）。

## 8. 优雅关闭

`SIGINT` / `SIGTERM` 触发：停止接受新连接 → 向各房间广播 `SERVER_SHUTDOWN` → 关闭 socket → flush 存储 → 退出；超过 `FORCED_EXIT_MS`（10s）强制退出。容器编排请给足 `terminationGracePeriodSeconds`（≥15s）。

## 9. 上线检查清单

- [ ] 反代已配置 TLS，扩展用 `wss://` 连接，明文 WS 未暴露公网。
- [ ] `TICKET_SECRET` 已设为固定强随机值（多实例一致）。
- [ ] `TRUST_PROXY=1` 且反代正确传 `X-Forwarded-For`。
- [ ] 存储后端与持久卷 / Redis 已就绪；`/readyz` 返回 200。
- [ ] 限流 / 容量参数按预期负载调整。
- [ ] `LOG_FORMAT=json` 接入日志收集；`/metrics` 接入监控告警。
- [ ] `ALLOW_LEGACY_AUTH=0`（除非确有 v2 客户端兼容需求）。
- [ ] 优雅关闭宽限期 ≥15s。
- [ ] 已用 `npm run test:e2e`（或 `E2E_REQUIRE_BROWSER=1`）验证同步行为。
