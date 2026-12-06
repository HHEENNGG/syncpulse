/* SyncPulse 2.0 server — structured logging.
 *
 * Default output is one JSON object per line (LOG_FORMAT=json) so log
 * shippers can parse it; LOG_FORMAT=pretty renders a human readable line for
 * local development. LOG_LEVEL gates everything below it.
 */
'use strict';

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });

function safeValue(value, seen, depth) {
  if (value === null || value === undefined) return value === undefined ? null : null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return value;
  if (type === 'bigint') return value.toString();
  if (type === 'function' || type === 'symbol') return null;
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: value.code || null };
  }
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length}b>`;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => safeValue(item, seen, depth + 1));
  }
  if (type === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const out = {};
    for (const key of Object.keys(value)) {
      const converted = safeValue(value[key], seen, depth + 1);
      if (converted !== null || value[key] === null) out[key] = converted;
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

function sanitize(fields) {
  if (!fields || typeof fields !== 'object') return {};
  const out = {};
  const seen = new WeakSet();
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (value === undefined) continue;
    out[key] = safeValue(value, seen, 0);
  }
  return out;
}

function prettyLine(record) {
  const { ts, level, msg, ...rest } = record;
  const parts = Object.keys(rest).map((key) => {
    const value = rest[key];
    const text = value === null ? 'null' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    return `${key}=${text}`;
  });
  return [ts, level.toUpperCase().padEnd(5), msg, ...parts].join(' ').trimEnd();
}

/**
 * @param {object} [options]
 * @param {string} [options.level]   debug|info|warn|error|silent
 * @param {string} [options.format]  json|pretty
 * @param {{write: Function}} [options.stream]
 * @param {{write: Function}} [options.errorStream]
 * @param {() => number} [options.now]
 * @param {object} [options.base]    fields merged into every record
 */
function createLogger(options = {}) {
  const level = LEVELS[options.level] !== undefined ? options.level : 'info';
  const format = options.format === 'pretty' ? 'pretty' : 'json';
  const stream = options.stream || process.stdout;
  const errorStream = options.errorStream || options.stream || process.stderr;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const base = options.base && typeof options.base === 'object' ? options.base : {};
  const threshold = LEVELS[level];

  function write(levelName, message, fields) {
    if (LEVELS[levelName] < threshold) return;
    const record = Object.assign(
      { ts: new Date(now()).toISOString(), level: levelName, msg: String(message) },
      base,
      sanitize(fields)
    );
    let line;
    try {
      line = format === 'pretty' ? prettyLine(record) : JSON.stringify(record);
    } catch (err) {
      line = JSON.stringify({ ts: record.ts, level: levelName, msg: String(message), logError: String(err && err.message) });
    }
    const target = levelName === 'error' ? errorStream : stream;
    try {
      target.write(`${line}\n`);
    } catch (err) {
      /* never let logging break the server */
    }
  }

  return {
    level,
    format,
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child(extra) {
      return createLogger({
        level,
        format,
        stream,
        errorStream,
        now,
        base: Object.assign({}, base, extra || {})
      });
    }
  };
}

/** A logger that swallows everything — handy in unit tests. */
function createNullLogger() {
  const noop = () => {};
  return { level: 'silent', format: 'json', debug: noop, info: noop, warn: noop, error: noop, child: () => createNullLogger() };
}

module.exports = { LEVELS, createLogger, createNullLogger };
