/* SyncPulse 2.0 server — counters and gauges, rendered as Prometheus text.
 *
 * Everything is exposed under the `syncpulse_` prefix on GET /metrics.
 */
'use strict';

const PREFIX = 'syncpulse_';

const DEFS = Object.freeze({
  connections_total: { type: 'counter', help: 'WebSocket connections accepted.' },
  connections_active: { type: 'gauge', help: 'Currently open WebSocket connections.' },
  peers_active: { type: 'gauge', help: 'Currently joined peers across all rooms.' },
  rooms_active: { type: 'gauge', help: 'Rooms currently known to this instance.' },
  rooms_created_total: { type: 'counter', help: 'Rooms created.' },
  rooms_destroyed_total: { type: 'counter', help: 'Empty rooms destroyed by garbage collection.' },
  messages_total: { type: 'counter', help: 'Client messages received, by type.' },
  errors_total: { type: 'counter', help: 'ERROR frames sent, by code.' },
  auth_success_total: { type: 'counter', help: 'Successful authentications.' },
  auth_failure_total: { type: 'counter', help: 'Failed authentications, by reason.' },
  auth_locked_total: { type: 'counter', help: 'Attempts refused because the address was locked.' },
  tickets_issued_total: { type: 'counter', help: 'Reconnect tickets issued.' },
  tickets_rejected_total: { type: 'counter', help: 'Reconnect tickets rejected, by reason.' },
  rate_limit_hits_total: { type: 'counter', help: 'Rate limit hits, by kind.' },
  actions_total: { type: 'counter', help: 'Accepted ACTION messages, by op.' },
  buffer_events_total: { type: 'counter', help: 'Buffering transitions, by kind.' },
  stalled_total: { type: 'counter', help: 'Members dropped from the buffer wait set.' },
  storage_ops_total: { type: 'counter', help: 'Storage operations, by op.' },
  uptime_seconds: { type: 'gauge', help: 'Process uptime in seconds.' }
});

function labelKey(labels) {
  if (!labels) return '';
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}\u0000${labels[key]}`)
    .join('\u0001');
}

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function createMetrics(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const startedAt = now();
  const counters = new Map(); // name -> Map(labelKey -> {labels, value})
  const gauges = new Map();

  function bucket(store, name) {
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    return map;
  }

  function inc(name, labels, by) {
    const amount = typeof by === 'number' && Number.isFinite(by) ? by : 1;
    const map = bucket(counters, name);
    const key = labelKey(labels);
    const entry = map.get(key);
    if (entry) entry.value += amount;
    else map.set(key, { labels: labels || null, value: amount });
    return true;
  }

  function setGauge(name, value, labels) {
    const map = bucket(gauges, name);
    const key = labelKey(labels);
    const numeric = typeof value === 'number' && Number.isFinite(value) ? value : 0;
    map.set(key, { labels: labels || null, value: numeric });
    return true;
  }

  function addGauge(name, delta, labels) {
    const map = bucket(gauges, name);
    const key = labelKey(labels);
    const entry = map.get(key);
    const next = (entry ? entry.value : 0) + delta;
    map.set(key, { labels: labels || null, value: next });
    return true;
  }

  function get(name, labels) {
    const key = labelKey(labels);
    const counter = counters.get(name);
    if (counter && counter.has(key)) return counter.get(key).value;
    const gauge = gauges.get(name);
    if (gauge && gauge.has(key)) return gauge.get(key).value;
    return 0;
  }

  function snapshot() {
    const out = { counters: {}, gauges: {} };
    for (const [name, map] of counters) {
      out.counters[name] = [...map.values()].map((entry) => ({ labels: entry.labels, value: entry.value }));
    }
    for (const [name, map] of gauges) {
      out.gauges[name] = [...map.values()].map((entry) => ({ labels: entry.labels, value: entry.value }));
    }
    return out;
  }

  function renderSeries(name, type, map) {
    const def = DEFS[name] || { type, help: 'SyncPulse metric.' };
    const lines = [`# HELP ${PREFIX}${name} ${def.help}`, `# TYPE ${PREFIX}${name} ${def.type}`];
    if (map.size === 0) {
      lines.push(`${PREFIX}${name} 0`);
      return lines;
    }
    for (const entry of map.values()) {
      const labels = entry.labels
        ? `{${Object.keys(entry.labels)
            .sort()
            .map((key) => `${key}="${escapeLabel(entry.labels[key])}"`)
            .join(',')}}`
        : '';
      lines.push(`${PREFIX}${name}${labels} ${entry.value}`);
    }
    return lines;
  }

  function render() {
    setGauge('uptime_seconds', Math.max(0, (now() - startedAt) / 1000));
    const lines = [];
    for (const name of Object.keys(DEFS)) {
      if (DEFS[name].type === 'counter') {
        if (counters.has(name)) lines.push(...renderSeries(name, 'counter', counters.get(name)));
      } else if (gauges.has(name)) {
        lines.push(...renderSeries(name, 'gauge', gauges.get(name)));
      }
    }
    for (const [name, map] of counters) {
      if (!DEFS[name]) lines.push(...renderSeries(name, 'counter', map));
    }
    for (const [name, map] of gauges) {
      if (!DEFS[name]) lines.push(...renderSeries(name, 'gauge', map));
    }
    return `${lines.join('\n')}\n`;
  }

  function reset() {
    counters.clear();
    gauges.clear();
  }

  return { inc, setGauge, addGauge, get, snapshot, render, reset, DEFS, PREFIX };
}

module.exports = { createMetrics, PREFIX, DEFS };
