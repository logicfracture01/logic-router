#!/usr/bin/env node
'use strict';
// Admin recovery utility. Never prints key values.
// Usage:
//   node tools/recover.js --info
//   node tools/recover.js --token
//   node tools/recover.js --reset-token
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE = process.env.STATE_FILE || path.join(__dirname, '..', 'state.json');
const arg = process.argv[2] || '--info';
let state;
try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
catch (e) { console.error('Cannot read state:', e.message); process.exit(1); }

function write() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
if (arg === '--token') {
  console.log(state.token || '(missing)');
} else if (arg === '--reset-token') {
  state.token = crypto.randomBytes(18).toString('base64url');
  write();
  console.log('New admin token:', state.token);
  console.log('Update your clients and restart the server if it is running.');
} else if (arg === '--info') {
  console.log(JSON.stringify({
    file: FILE,
    adminTokenSet: !!state.token,
    users: (state.users || []).length,
    keys: (state.keys || []).length,
    backups: (state.backups || []).length,
    routing: state.routing || null,
    modelRules: Object.keys(state.models || {}).length,
  }, null, 2));
} else {
  console.error('Unknown option. Use --info, --token or --reset-token.');
  process.exit(1);
}
