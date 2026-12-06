'use strict';

// Aggregate test entry.
//
// `npm test` runs `node --test test/`. On Node >= 22 a positional directory is
// resolved as a module path instead of being scanned, so this file is what
// actually gets executed; it loads every sibling `*.test.js` module into a
// single process. Running the runner with an explicit glob over the test
// directory loads exactly the same files.

const fs = require('node:fs');
const path = require('node:path');

const directory = __dirname;
const files = fs
  .readdirSync(directory)
  .filter((entry) => entry.endsWith('.test.js'))
  .sort();

if (files.length === 0) {
  throw new Error('no test files found next to test/index.js');
}

for (const file of files) {
  require(path.join(directory, file));
}
