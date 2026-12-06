/* SyncPulse 2.0 server — `npm run check`.
 *
 * Runs `node --check` on every source and test file so a syntax error fails
 * the build even before the test runner starts. Cross-platform by design:
 * no shell globbing is involved.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TARGET_DIRS = ['src', 'test', 'scripts'];
const EXTRA_FILES = ['server.js'];

function collect(dir, out) {
  const absolute = path.join(ROOT, dir);
  if (!fs.existsSync(absolute)) return out;
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collect(relative, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(relative);
    }
  }
  return out;
}

function main() {
  const files = [...EXTRA_FILES];
  for (const dir of TARGET_DIRS) collect(dir, files);
  files.sort();

  if (files.length === 0) {
    process.stderr.write('check: no JavaScript files found\n');
    process.exit(1);
  }

  const failures = [];
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', path.join(ROOT, file)], {
      encoding: 'utf8'
    });
    if (result.status !== 0) {
      failures.push({ file, output: `${result.stdout || ''}${result.stderr || ''}`.trim() });
    }
  }

  for (const failure of failures) {
    process.stderr.write(`\n--- ${failure.file} ---\n${failure.output}\n`);
  }
  process.stdout.write(`check: ${files.length - failures.length}/${files.length} files passed node --check\n`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main();
