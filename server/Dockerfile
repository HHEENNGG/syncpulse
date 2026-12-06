# SyncPulse 服务端镜像
# 构建上下文必须是项目根目录（syncpulse/），因为服务端运行时共享
# extension/lib/syncmath.js（src/protocol.js 与 src/roomManager.js require '../../extension/lib/syncmath.js'）。
#   docker build -f server/Dockerfile -t syncpulse-server .
FROM node:22-alpine

WORKDIR /app

# 先装依赖（利用层缓存）；--omit=dev 仍会安装 optionalDependencies（ioredis，供 STORAGE=redis）
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev

# 服务端源码 + 共享算法（单一事实来源，不在服务端复制副本）
COPY server/server.js ./server/server.js
COPY server/src ./server/src
COPY server/scripts ./server/scripts
COPY extension/lib/syncmath.js ./extension/lib/syncmath.js

WORKDIR /app/server

ENV NODE_ENV=production \
    PORT=8090 \
    HOST=0.0.0.0 \
    STORAGE=file \
    STORAGE_FILE=/data/rooms.json \
    LOG_FORMAT=json

RUN mkdir -p /data && chown -R node:node /data /app
VOLUME /data
USER node

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8090/healthz || exit 1

CMD ["node", "server.js"]
