#!/usr/bin/env node
/* Repository-wide static checks: JS syntax + manifest reference integrity.
 * Usage: node scripts/check.js
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'icons', 'dist', 'coverage']);
const JS_EXT = new Set(['.js', '.mjs', '.cjs']);

let failures = 0;
let checked = 0;

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (JS_EXT.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function rel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

function syntaxCheck(file) {
  checked += 1;
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    failures += 1;
    console.error(`[check] syntax error: ${rel(file)}`);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    failures += 1;
    console.error(`[check] invalid JSON: ${rel(file)} — ${err.message}`);
    return null;
  }
}

function requireFile(baseDir, ref, why) {
  const full = path.resolve(baseDir, ref);
  if (!fs.existsSync(full)) {
    failures += 1;
    console.error(`[check] missing file referenced by ${why}: ${rel(full)}`);
  }
}

function checkManifest() {
  const manifestPath = path.join(ROOT, 'extension', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    failures += 1;
    console.error('[check] extension/manifest.json not found');
    return;
  }
  const manifest = readJson(manifestPath);
  if (!manifest) return;
  const dir = path.dirname(manifestPath);

  if (manifest.manifest_version !== 3) {
    failures += 1;
    console.error('[check] manifest_version must be 3');
  }
  const refs = [];
  if (manifest.background?.service_worker) refs.push(manifest.background.service_worker);
  if (manifest.action?.default_popup) refs.push(manifest.action.default_popup);
  if (manifest.options_page) refs.push(manifest.options_page);
  if (manifest.options_ui?.page) refs.push(manifest.options_ui.page);
  for (const icon of Object.values(manifest.icons || {})) refs.push(icon);
  for (const icon of Object.values(manifest.action?.default_icon || {})) refs.push(icon);
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) refs.push(js);
    for (const css of cs.css || []) refs.push(css);
  }
  for (const ref of refs) requireFile(dir, ref, 'manifest.json');

  for (const cs of manifest.content_scripts || []) {
    if (!Array.isArray(cs.matches) || cs.matches.length === 0) {
      failures += 1;
      console.error('[check] content_scripts entry without matches');
    }
  }
}

function checkSharedMath() {
  const shared = path.join(ROOT, 'extension', 'lib', 'syncmath.js');
  if (!fs.existsSync(shared)) {
    failures += 1;
    console.error('[check] extension/lib/syncmath.js missing (shared sync math)');
    return;
  }
  const api = require(shared);
  const required = [
    'projectTime',
    'estimateOffset',
    'clampRate',
    'classifyDrift',
    'isNewerState',
    'normalizeMediaUrl',
    'isValidVideoTime'
  ];
  for (const name of required) {
    if (typeof api[name] !== 'function') {
      failures += 1;
      console.error(`[check] SyncPulseSync.${name} is not a function`);
    }
  }
}

function main() {
  const files = walk(ROOT);
  for (const file of files) syntaxCheck(file);
  checkManifest();
  checkSharedMath();

  console.log(`[check] ${checked} JS files checked, ${failures} problem(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
