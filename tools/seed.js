#!/usr/bin/env node
'use strict';
// Seed N demo users, each with one key, using the local router API.
// Usage: node tools/seed.js [count] [rpm] [tpm] [baseUrl]
const fs = require('node:fs');
const path = require('node:path');

const COUNT = Math.max(1, Math.min(1000, Number(process.argv[2] || 100)));
const RPM = Math.max(1, Number(process.argv[3] || 2000));
const TPM = Math.max(1, Number(process.argv[4] || 2000000));
const BASE = process.argv[5] || 'https://api.example.com/v1';
const PORT = process.env.PORT || 20129;
const STATE = process.env.STATE_FILE || path.join(__dirname, '..', 'state.json');
const token = JSON.parse(fs.readFileSync(STATE, 'utf8')).token;
const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };

async function post(p, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(p + ' HTTP ' + r.status + ': ' + (j.error || ''));
  return j;
}
(async () => {
  let created = 0;
  for (let i = 1; i <= COUNT; i++) {
    try {
      const u = await post('/api/users', { name: 'user' + i, rpmLimit: RPM, rpdLimit: 1000000 });
      await post('/api/keys', { provider: 'custom', key: 'sk_seed_' + i + '_' + Math.random().toString(36).slice(2, 10), label: BASE, ownerId: u.user.id, rpmLimit: RPM, tpmLimit: TPM });
      created++;
    } catch (e) { console.error('row ' + i + ': ' + e.message); }
  }
  console.log(JSON.stringify({ created, count: COUNT, rpmPerKey: RPM, tpmPerKey: TPM, aggregateRpm: created * RPM, aggregateTpm: created * TPM }, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
