/* SyncPulse 2.0 server — `npm start` entry point.
 *
 * The implementation lives in src/; this file only boots it so that
 * `node server.js` keeps working for existing deployments and Docker images.
 */
'use strict';

const { main } = require('./src/index.js');

main().catch((err) => {
  process.stderr.write(`[syncpulse] fatal: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
