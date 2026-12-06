/* SyncPulse 2.0 server — HTTP surface.
 *
 *   GET /healthz  liveness  (always 200 while the process is up)
 *   GET /readyz   readiness (503 while starting up or shutting down)
 *   GET /metrics  Prometheus text exposition
 *
 * The WebSocket upgrade is attached to the same server in server.js.
 */
'use strict';

const http = require('node:http');

const JSON_TYPE = 'application/json; charset=utf-8';
const METRICS_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

function createHttpServer(options) {
  const config = options.config;
  const logger = options.logger || null;
  const metrics = options.metrics;
  const startedAt = Date.now();
  const version = options.version || '1.0.0';
  const isReady = typeof options.isReady === 'function' ? options.isReady : () => true;

  function log(level, message, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  }

  function respond(res, statusCode, contentType, body, method) {
    const payload = method === 'HEAD' ? '' : body;
    res.writeHead(statusCode, {
      'Content-Type': contentType,
      'Content-Length': Buffer.byteLength(method === 'HEAD' ? body : payload),
      'Cache-Control': 'no-store'
    });
    res.end(payload);
  }

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (err) {
      respond(res, 400, JSON_TYPE, JSON.stringify({ error: 'bad request' }), req.method);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      respond(res, 405, JSON_TYPE, JSON.stringify({ error: 'method not allowed' }), req.method);
      return;
    }

    if (pathname === '/healthz') {
      const body = JSON.stringify({
        status: 'ok',
        version,
        protocolVersion: config.protocolVersion,
        uptimeMs: Date.now() - startedAt,
        serverTime: Date.now()
      });
      respond(res, 200, JSON_TYPE, body, req.method);
      return;
    }

    if (pathname === '/readyz') {
      const ready = isReady();
      const body = JSON.stringify({ status: ready ? 'ready' : 'not_ready', serverTime: Date.now() });
      respond(res, ready ? 200 : 503, JSON_TYPE, body, req.method);
      return;
    }

    if (pathname === '/metrics') {
      let body;
      try {
        body = metrics.render();
      } catch (err) {
        log('error', 'metrics render failed', { error: String((err && err.message) || err) });
        respond(res, 500, JSON_TYPE, JSON.stringify({ error: 'metrics unavailable' }), req.method);
        return;
      }
      respond(res, 200, METRICS_TYPE, body, req.method);
      return;
    }

    respond(res, 404, JSON_TYPE, JSON.stringify({ error: 'not found' }), req.method);
  });

  server.on('clientError', (err, socket) => {
    log('debug', 'http client error', { error: String((err && err.message) || err) });
    if (socket && !socket.destroyed) socket.destroy();
  });

  return server;
}

module.exports = { createHttpServer, JSON_TYPE, METRICS_TYPE };
