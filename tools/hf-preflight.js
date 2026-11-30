#!/usr/bin/env node
'use strict';
// Check whether the current HF token can create the Logic Router Docker Space.
// Usage: HF_TOKEN=hf_... node tools/hf-preflight.js
const token = process.env.HF_TOKEN;
if (!token) { console.error('HF_TOKEN is not set'); process.exit(1); }

async function get(path) {
  const r = await fetch('https://huggingface.co' + path, { headers: { Authorization: 'Bearer ' + token } });
  let body = {};
  try { body = await r.json(); } catch {}
  return { status: r.status, body };
}
(async () => {
  const who = await get('/api/whoami-v2');
  if (who.status !== 200) {
    console.error(JSON.stringify({ ok: false, reason: 'invalid token', status: who.status }, null, 2));
    process.exit(1);
  }
  const name = who.body.name;
  const space = await get('/api/spaces/' + name + '/logic-router');
  console.log(JSON.stringify({
    ok: true,
    username: name,
    canPay: !!who.body.canPay,
    isPro: !!who.body.isPro,
    orgs: (who.body.organizations || []).map((o) => o.name),
    dockerSpaceEligible: !!who.body.canPay || !!who.body.isPro,
    spaceExists: space.status === 200,
    note: 'Docker Spaces on cpu-basic require PRO/Team/Enterprise. Static Spaces are free for everyone.',
  }, null, 2));
})().catch((e) => { console.error('preflight failed:', e.message); process.exit(1); });
