/* SyncPulse 2.0 server — process entry point.
 *
 * Wires configuration, logging, storage, authentication and the HTTP/WebSocket
 * server together, then installs SIGINT/SIGTERM handlers for a graceful
 * shutdown that notifies every connected client and flushes storage.
 */
'use strict';

const { loadConfig, ConfigError } = require('./config.js');
const { createLogger } = require('./logger.js');
const { createMetrics } = require('./metrics.js');
const { createStorage } = require('./storage/index.js');
const { createServer } = require('./server.js');

const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM'];
const FORCED_EXIT_MS = 10000;

async function main(options = {}) {
  const env = options.env || process.env;
  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`[syncpulse] invalid configuration: ${err.message}\n`);
      process.exitCode = 1;
      throw err;
    }
    throw err;
  }

  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const metrics = createMetrics();
  const storage = createStorage({ config, logger });
  await storage.init();

  if (config.generatedTicketSecret) {
    logger.warn('TICKET_SECRET is not set; a random secret was generated for this process', {
      hint: 'set TICKET_SECRET so reconnect tickets survive a restart'
    });
  }

  const server = createServer({ config, logger, metrics, storage });
  const address = await server.listen();

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown signal received', { signal });
    const forced = setTimeout(() => {
      logger.error('graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, FORCED_EXIT_MS);
    if (typeof forced.unref === 'function') forced.unref();
    try {
      await server.close();
      logger.info('shutdown complete', { signal });
    } catch (err) {
      logger.error('shutdown failed', { error: String((err && err.stack) || err) });
      process.exitCode = 1;
    } finally {
      clearTimeout(forced);
    }
  }

  const handlers = new Map();
  for (const signal of SHUTDOWN_SIGNALS) {
    const handler = () => {
      shutdown(signal).catch(() => {});
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { error: String((err && err.stack) || err) });
    shutdown('uncaughtException').catch(() => {});
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { error: String((reason && reason.stack) || reason) });
  });

  return {
    config,
    logger,
    metrics,
    storage,
    server,
    address,
    shutdown,
    async stop() {
      for (const [signal, handler] of handlers) process.removeListener(signal, handler);
      await shutdown('manual');
    }
  };
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[syncpulse] fatal: ${(err && err.stack) || err}\n`);
    process.exit(1);
  });
}

module.exports = { main };
