#!/usr/bin/env node
'use strict';
// logic-router CLI: ask, explain, batch, init, doctor, report, serve/start/stop/
// status, completions and the MCP stdio server. Zero dependencies.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const dns = require('node:dns').promises;
const { spawn } = require('node:child_process');

const ROOT = __dirname;
const URL_BASE = (process.env.LOGIC_ROUTER_URL || 'http://127.0.0.1:20129').replace(/\/+$/, '');
const PID_FILE = process.env.LOGIC_ROUTER_PID || path.join(process.cwd(), '.logic-router.pid');
const LOG_FILE = process.env.LOGIC_ROUTER_LOG || path.join(process.cwd(), 'logic-router.log');

function token() {
  if (process.env.LOGIC_ROUTER_KEY) return process.env.LOGIC_ROUTER_KEY;
  const candidates = [process.env.STATE_FILE, path.join(process.cwd(), 'state.json'), path.join(ROOT, 'state.json')].filter(Boolean);
  for (const file of candidates) {
    try { const st = JSON.parse(fs.readFileSync(file, 'utf8')); if (st.token) return st.token; } catch {}
  }
  return '';
}

async function call(p, opts = {}) {
  const key = token();
  const res = await fetch(URL_BASE + p, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}), ...(opts.headers || {}) },
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = data && data.error ? (typeof data.error === 'object' ? data.error.message : data.error) : text;
    throw new Error(`HTTP ${res.status}: ${msg}`);
  }
  return { data, res };
}

function errMsg(e) {
  if (e && (e.cause && e.cause.code === 'ECONNREFUSED' || /fetch failed/.test(e.message))) return `cannot reach the router at ${URL_BASE}. Start it with: logic-router serve`;
  return e && e.message ? e.message : String(e);
}

function readStdin() { return new Promise((resolve) => { let s = ''; process.stdin.on('data', (d) => { s += d; }); process.stdin.on('end', () => resolve(s)); }); }

// ---------------------------------------------------------------- ask -------
async function cmdAsk(args) {
  const prompt = args.join(' ').trim() || (await readStdin()).trim();
  if (!prompt) { console.error('usage: logic-router ask "your prompt"   (or pipe text on stdin)'); process.exit(2); }
  const model = process.env.LOGIC_ROUTER_MODEL || 'auto';
  const key = token();
  const res = await fetch(URL_BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: true }),
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`HTTP ${res.status}: ${t.slice(0, 300)}`); }
  const provider = res.headers.get('x-logic-router-provider');
  if (provider && process.stderr.isTTY) process.stderr.write(`[${provider}]\n`);
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
        if (delta) process.stdout.write(delta);
      } catch {}
    }
  }
  process.stdout.write('\n');
}

// ------------------------------------------------------------- explain ------
async function cmdExplain(args) {
  const q = args.join(' ').trim();
  const model = process.env.LOGIC_ROUTER_MODEL || 'auto';
  const { data } = await call('/api/explain?model=' + encodeURIComponent(model) + '&q=' + encodeURIComponent(q));
  console.log(`model: ${data.model}   task: ${data.task || 'exact'}   strategy: ${data.strategy}`);
  if (data.canary) console.log(`canary: ${data.canary.map((c) => c.provider + ' ' + c.weight + '%').join(', ')}`);
  if (data.requiredCapabilities && data.requiredCapabilities.length) console.log(`capabilities: ${data.requiredCapabilities.join(', ')}`);
  if (!data.candidates.length) { console.log('no candidate: add a provider key or relax capability filters'); return; }
  data.candidates.forEach((c, i) => {
    console.log(`${String(i + 1).padStart(2)}. ${c.provider.padEnd(20)} model=${c.model}  score=${c.score}  latency=${c.latency}ms  fails=${c.fails}  breaker=${c.breaker}${c.remainingRpd != null ? '  rpd-left=' + c.remainingRpd : ''}`);
  });
  console.log('(dry run: no upstream request was made)');
}

// ---------------------------------------------------------------- batch -----
async function cmdBatch(args) {
  const file = args[0];
  if (!file) { console.error('usage: logic-router batch prompts.jsonl [--concurrency 3]'); process.exit(2); }
  const cIdx = args.indexOf('--concurrency');
  const concurrency = cIdx >= 0 ? Math.max(1, Number(args[cIdx + 1]) || 3) : 3;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
  const outFile = file + '.results.jsonl';
  const done = new Set();
  if (fs.existsSync(outFile)) for (const l of fs.readFileSync(outFile, 'utf8').split('\n')) { try { const j = JSON.parse(l); if (j.index != null) done.add(j.index); } catch {} }
  const out = fs.createWriteStream(outFile, { flags: 'a' });
  let next = 0, finished = 0, failed = 0;
  const total = lines.length;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= total) return;
      if (done.has(i)) { finished++; continue; }
      let row;
      try { row = JSON.parse(lines[i]); } catch { row = { prompt: lines[i] }; }
      const messages = row.messages || [{ role: 'user', content: String(row.prompt || row.input || '') }];
      const started = Date.now();
      try {
        const { data } = await call('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: row.model || 'auto', messages }) });
        out.write(JSON.stringify({ index: i, ok: true, ms: Date.now() - started, response: data }) + '\n');
      } catch (e) {
        failed++;
        out.write(JSON.stringify({ index: i, ok: false, ms: Date.now() - started, error: errMsg(e) }) + '\n');
      }
      finished++;
      if (process.stderr.isTTY) process.stderr.write(`\r${finished}/${total} done, ${failed} failed`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  out.end();
  if (process.stderr.isTTY) process.stderr.write('\n');
  console.log(`results: ${outFile} (${finished} processed, ${failed} failed, ${done.size} skipped from a previous run)`);
}

// ----------------------------------------------------------------- init -----
const KNOWN_ENV_KEYS = {
  groq: 'GROQ_API_KEY', gemini: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY',
  tokenharbor: 'TOKEN_HARBOR_API_KEY', opentyphoon: 'OPENTYPHOON_API_KEY',
  requesty: 'REQUESTY_API_KEY', meganova: 'MEGANOVA_API_KEY', kilo: 'KILO_API_KEY',
  freeinference: 'FREEINFERENCE_API_KEY', radeon: 'RADEON_API_KEY', nextrouter: 'NEXTROUTER_API_KEY',
};
async function cmdInit() {
  const file = path.join(process.cwd(), 'router.config.json');
  if (fs.existsSync(file)) { console.error(`${file} already exists; move it away first`); process.exit(1); }
  const detected = Object.entries(KNOWN_ENV_KEYS).filter(([, env]) => process.env[env]).map(([id]) => id);
  const config = {
    governance: { freeOnly: false, offline: false, dailySpendCap: 0, loopGuard: true },
    privacy: { redact: false, localOnlyProviders: [] },
    aliases: {}, capabilities: {},
  };
  if (detected.length) console.log('detected provider env keys: ' + detected.join(', '));
  try {
    const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(800) });
    const tags = await r.json();
    if (tags && Array.isArray(tags.models) && tags.models.length) {
      console.log('detected local Ollama models: ' + tags.models.map((m) => m.name).slice(0, 5).join(', '));
      config.privacy.localOnlyProviders = ['custom'];
      config.capabilities = { vision: ['custom'] };
    }
  } catch {}
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  console.log('wrote ' + file + ' (valid JSON; hot-reloaded by a running router)');
}

// ---------------------------------------------------------------- doctor ----
async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const stateFile = process.env.STATE_FILE || path.join(process.cwd(), 'state.json');
  try {
    const st = fs.statSync(stateFile);
    add('state file', true, `${stateFile} mode ${(st.mode & 0o777).toString(8)}`);
    add('state permissions', (st.mode & 0o077) === 0, (st.mode & 0o077) === 0 ? 'private' : 'WARNING: readable by other users (chmod 600)');
  } catch { add('state file', false, `not found at ${stateFile} (the router creates it on first run)`); }
  try { fs.accessSync(process.cwd(), fs.constants.W_OK); add('working directory', true, 'writable'); }
  catch { add('working directory', false, 'not writable'); }
  try {
    const r = await fetch(URL_BASE + '/health', { signal: AbortSignal.timeout(1500) });
    const h = await r.json();
    add('router health', r.ok, `${URL_BASE} ok (inflight ${h.inflight}, limit ${h.limit})`);
  } catch { add('router health', false, `cannot reach ${URL_BASE} (start it with: logic-router serve)`); }
  if (token()) {
    try {
      const { data } = await call('/api/status');
      add('auth', true, `signed in as ${data.identity.name} (${data.identity.admin ? 'admin' : 'user'})`);
      add('provider keys', data.keys.length > 0, data.keys.length + ' key(s)');
      const providers = Object.keys(data.catalog || {});
      for (const id of providers.slice(0, 4)) {
        const host = new URL((data.catalog[id].keyHint && /^[a-z0-9.-]+\.[a-z]{2,}/i.test(data.catalog[id].keyHint)) ? 'https://' + data.catalog[id].keyHint.split(' ')[0] : 'https://example.com').hostname;
        if (host === 'example.com') continue;
        try { await dns.lookup(host); add('dns ' + host, true, 'resolves'); } catch { add('dns ' + host, false, 'does not resolve'); }
      }
    } catch (e) { add('auth', false, errMsg(e)); }
  } else add('auth', false, 'no token (set LOGIC_ROUTER_KEY or run from the directory with state.json)');
  for (const c of checks) console.log(`${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}

// ---------------------------------------------------------------- report ----
async function cmdReport(args) {
  const csv = args.includes('--csv');
  const { data: usage } = await call('/api/usage');
  let billing = null;
  try { billing = (await call('/api/billing')).data; } catch {}
  const rows = (usage.days || []).slice().reverse();
  if (csv) {
    console.log('day,requests,ok,fail,tokensIn,tokensOut,cached,estSavedUSD');
    for (const d of rows) console.log([d.day, d.requests, d.ok, d.fail, d.tokensIn, d.tokensOut, d.cached || 0, (d.estSaved || 0).toFixed(6)].join(','));
    return;
  }
  const file = path.join(process.cwd(), `logic-router-report-${new Date().toISOString().slice(0, 10)}.html`);
  const tr = rows.map((d) => `<tr><td>${d.day}</td><td>${d.requests}</td><td>${d.ok}</td><td>${d.fail}</td><td>${d.tokensIn}</td><td>${d.tokensOut}</td><td>${d.cached || 0}</td><td>$${(d.estSaved || 0).toFixed(4)}</td></tr>`).join('');
  const bill = billing ? `<h2>Paid usage (estimate)</h2><p>Requests ${billing.total.requests} · tokens in ${billing.total.tokensIn} · out ${billing.total.tokensOut} · est. $${billing.total.estCost.toFixed(4)}</p>` : '';
  fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>Logic Router report</title><style>body{font:14px system-ui;padding:24px;background:#09090b;color:#fafafa}table{border-collapse:collapse}td,th{padding:6px 10px;border-bottom:1px solid #27272a;text-align:right}td:first-child{text-align:left}</style><h1>Logic Router usage</h1><p>generated ${new Date().toISOString()}</p><table><tr><th>day</th><th>requests</th><th>ok</th><th>fail</th><th>tokens in</th><th>tokens out</th><th>cached</th><th>est saved</th></tr>${tr}</table>${bill}`);
  console.log('wrote ' + file);
}

// ------------------------------------------------------------- service ------
function pid() { try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()) || null; } catch { return null; } }
function alive(p) { if (!p) return false; try { process.kill(p, 0); return true; } catch { return false; } }
async function cmdStart() {
  const p = pid();
  if (alive(p)) { console.log(`already running (pid ${p})`); return; }
  const out = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid));
  console.log(`started pid ${child.pid}, log ${LOG_FILE}`);
}
function cmdStop() {
  const p = pid();
  if (!alive(p)) { console.log('not running'); try { fs.unlinkSync(PID_FILE); } catch {} return; }
  process.kill(p, 'SIGTERM');
  console.log(`stopped pid ${p}`);
  try { fs.unlinkSync(PID_FILE); } catch {}
}
async function cmdStatus() {
  const p = pid();
  const running = alive(p);
  console.log(`process: ${running ? 'running (pid ' + p + ')' : 'stopped'}`);
  try {
    const r = await fetch(URL_BASE + '/health', { signal: AbortSignal.timeout(1500) });
    const h = await r.json();
    console.log(`router:  reachable at ${URL_BASE} (inflight ${h.inflight}, queue ${h.queue}, limit ${h.limit})`);
  } catch { console.log(`router:  not reachable at ${URL_BASE}`); }
}

// ----------------------------------------------------------- completions ----
function cmdCompletions(shell) {
  const cmds = 'serve start stop status ask explain batch init doctor report eval bench completions mcp config';
  if (shell === 'bash') console.log(`_logic_router() { local cur="\${COMP_WORDS[COMP_CWORD]}"; COMPREPLY=( $(compgen -W "${cmds}" -- "$cur") ); }\ncomplete -F _logic_router logic-router`);
  else if (shell === 'zsh') console.log(`#compdef logic-router\n_logic_router() { local -a cmds; cmds=(${cmds}); _describe 'command' cmds; }\ncompdef _logic_router logic-router`);
  else if (shell === 'fish') cmds.split(' ').forEach((c) => console.log(`complete -c logic-router -n '__fish_use_subcommand' -a '${c}'`));
  else if (shell === 'powershell') console.log(`Register-ArgumentCompleter -Native -CommandName logic-router -ScriptBlock { param($wordToComplete) '${cmds.split(' ').join("','")}' | Where-Object { $_ -like "$wordToComplete*" } }`);
  else { console.error('usage: logic-router completions bash|zsh|fish|powershell'); process.exit(2); }
}

// ------------------------------------------------------------------ eval ----
async function cmdEval(args) {
  const file = args[0];
  if (!file) { console.error('usage: logic-router eval suite.json'); process.exit(2); }
  const suite = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cases = Array.isArray(suite) ? suite : suite.cases || [];
  let pass = 0, fail = 0;
  for (const [i, c] of cases.entries()) {
    const name = c.name || 'case ' + i;
    const messages = c.messages || [{ role: 'user', content: String(c.prompt || '') }];
    const started = Date.now();
    try {
      const { data } = await call('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: c.model || 'auto', messages, ...(c.response_format ? { response_format: c.response_format } : {}) }) });
      const text = data.choices && data.choices[0] && data.choices[0].message ? String(data.choices[0].message.content || '') : '';
      const exp = c.expect || {};
      const problems = [];
      if (exp.json) { try { JSON.parse(text); } catch { problems.push('not valid JSON'); } }
      if (exp.regex && !new RegExp(exp.regex).test(text)) problems.push('regex /' + exp.regex + '/ did not match');
      if (exp.contains && !text.includes(exp.contains)) problems.push('missing "' + exp.contains + '"');
      if (exp.notContains && text.includes(exp.notContains)) problems.push('contains forbidden "' + exp.notContains + '"');
      if (exp.equals != null && text.trim() !== String(exp.equals).trim()) problems.push('not equal to expected text');
      if (exp.maxChars && text.length > exp.maxChars) problems.push('over ' + exp.maxChars + ' chars');
      if (problems.length) { fail++; console.log(`✖ ${name}: ${problems.join('; ')}`); }
      else { pass++; console.log(`✓ ${name} (${Date.now() - started}ms)`); }
    } catch (e) { fail++; console.log(`✖ ${name}: ${errMsg(e)}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed of ${cases.length}`);
  if (fail) process.exitCode = 1;
}

// ------------------------------------------------------------------ bench ---
async function cmdBench(args) {
  const models = args[0] ? args[0].split(',') : ['auto'];
  const prompts = ['Reply with exactly: OK', 'Write a haiku about routers.', 'Return {"ok":true} as JSON.'];
  const rows = [];
  for (const model of models) {
    for (const prompt of prompts) {
      const started = Date.now();
      let ttft = 0, chars = 0, provider = '', ok = true;
      try {
        const key = token();
        const res = await fetch(URL_BASE + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: true }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        provider = res.headers.get('x-logic-router-provider') || '';
        const reader = res.body.getReader(), dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!ttft) ttft = Date.now() - started;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try { const j = JSON.parse(payload); const d = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content; if (d) chars += d.length; } catch {}
          }
        }
      } catch { ok = false; }
      rows.push({ model, provider, ttft, ms: Date.now() - started, chars, ok });
    }
  }
  rows.sort((a, b) => (a.ok === b.ok ? a.ttft - b.ttft : a.ok ? -1 : 1));
  console.log('model'.padEnd(22) + 'provider'.padEnd(22) + 'ttft'.padStart(7) + 'total'.padStart(8) + 'chars'.padStart(7));
  for (const r of rows) console.log(String(r.model).padEnd(22) + String(r.provider || (r.ok ? '?' : 'error')).padEnd(22) + String(r.ttft + 'ms').padStart(7) + String(r.ms + 'ms').padStart(8) + String(r.chars).padStart(7));
}

// ------------------------------------------------------------------ main ----
async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    switch (cmd) {
      case 'serve': require('./server.js'); return;
      case 'start': await cmdStart(); return;
      case 'stop': cmdStop(); return;
      case 'status': await cmdStatus(); return;
      case 'ask': await cmdAsk(args); return;
      case 'explain': await cmdExplain(args); return;
      case 'batch': await cmdBatch(args); return;
      case 'init': await cmdInit(); return;
      case 'doctor': await cmdDoctor(); return;
      case 'report': await cmdReport(args); return;
      case 'eval': await cmdEval(args); return;
      case 'bench': await cmdBench(args); return;
      case 'completions': cmdCompletions(args[0]); return;
      case 'mcp': require('./mcp-server.js').run(); return;
      case 'config': { const { data } = await call('/api/config/file'); console.log(JSON.stringify(data, null, 2)); return; }
      case undefined:
      case '-h':
      case '--help':
      case 'help':
        console.log('logic-router CLI — zero dependencies\n');
        console.log(`usage: logic-router <command>\n\n  serve | start | stop | status      run or manage the router\n  ask "prompt"                      ask through the router (stdin supported)\n  explain "prompt"                  show the routing decision without spending tokens\n  batch prompts.jsonl               run a JSONL prompt file with concurrency + resume\n  init                              write a starter router.config.json\n  doctor                            check config, auth, DNS and permissions\n  report [--csv]                    usage/spend report (HTML or CSV)\n  eval suite.json                   run assertion cases (json, regex, contains, maxChars)\n  bench [models]                    TTFT/throughput scoreboard across models\n  config                            print the effective runtime config\n  completions <shell>               bash | zsh | fish | powershell\n  mcp                               MCP stdio server (route_completion, ...)\n\nenv: LOGIC_ROUTER_URL (default ${URL_BASE}), LOGIC_ROUTER_KEY, LOGIC_ROUTER_MODEL`);
        return;
      default:
        console.error(`unknown command: ${cmd}\nrun: logic-router --help`);
        process.exit(2);
    }
  } catch (e) {
    console.error(errMsg(e));
    process.exit(1);
  }
}
main();
