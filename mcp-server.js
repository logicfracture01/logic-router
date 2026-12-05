#!/usr/bin/env node
'use strict';
// MCP stdio server: exposes the router as MCP tools so agents can route
// completions, inspect health, list models and read spend without shelling out.
// Protocol: newline-delimited JSON-RPC 2.0 over stdin/stdout.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const URL_BASE = (process.env.LOGIC_ROUTER_URL || 'http://127.0.0.1:20129').replace(/\/+$/, '');
const PROTOCOL = '2024-11-05';

function token() {
  if (process.env.LOGIC_ROUTER_KEY) return process.env.LOGIC_ROUTER_KEY;
  for (const file of [process.env.STATE_FILE, path.join(process.cwd(), 'state.json'), path.join(__dirname, 'state.json')].filter(Boolean)) {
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
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${data && data.error ? (typeof data.error === 'object' ? data.error.message : data.error) : text.slice(0, 200)}`);
  return data;
}

const TOOLS = [
  {
    name: 'route_completion',
    description: 'Send a chat completion through Logic Router (auto routing, failover, caching).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Single user message (alternative to messages).' },
        messages: { type: 'array', description: 'OpenAI-style messages array.', items: { type: 'object' } },
        model: { type: 'string', description: 'Model or alias, default auto.' },
        system: { type: 'string', description: 'Optional system instruction.' },
      },
    },
  },
  {
    name: 'list_models',
    description: 'List models and aliases this router can serve.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'check_provider_health',
    description: 'Provider/key health: breaker state, cooldowns, failures and remaining quota.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_spend_report',
    description: 'Today\'s usage and estimated paid spend per user.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function runTool(name, args = {}) {
  if (name === 'route_completion') {
    const messages = Array.isArray(args.messages) && args.messages.length
      ? args.messages
      : [{ role: 'user', content: String(args.prompt || '') }];
    if (args.system) messages.unshift({ role: 'system', content: String(args.system) });
    const data = await call('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: args.model || 'auto', messages }) });
    const text = data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : JSON.stringify(data);
    return { content: [{ type: 'text', text: String(text) }] };
  }
  if (name === 'list_models') {
    const data = await call('/v1/models');
    return { content: [{ type: 'text', text: (data.data || []).map((m) => m.id + (m.enabled === false ? ' (disabled)' : '')).join('\n') || 'no models' }] };
  }
  if (name === 'check_provider_health') {
    const st = await call('/api/status');
    const lines = (st.keys || []).map((k) => `${k.provider}/${k.id}  breaker=${k.breaker}  cooling=${Math.ceil((k.cooling || 0) / 1000)}s  fails=${k.fails}  rpm=${k.rpm}/${k.rpmLimit || '∞'}  rpd=${k.rpd}/${k.rpdLimit || '∞'}  latency=${k.latency || 0}ms`);
    return { content: [{ type: 'text', text: lines.join('\n') || 'no keys configured' }] };
  }
  if (name === 'get_spend_report') {
    const usage = await call('/api/usage');
    const t = usage.totals || {};
    let bill = null;
    try { bill = await call('/api/billing'); } catch {}
    const text = `requests=${t.requests || 0} ok=${t.ok || 0} fail=${t.fail || 0} tokensIn=${t.tokensIn || 0} tokensOut=${t.tokensOut || 0} estSaved=$${(t.estSaved || 0).toFixed(4)}` + (bill ? ` paidEst=$${bill.total.estCost.toFixed(4)}` : '');
    return { content: [{ type: 'text', text }] };
  }
  throw new Error('unknown tool: ' + name);
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(msg) {
  if (!msg || msg.jsonrpc !== '2.0') return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'logic-router', version: '1.0.0' } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try { return { jsonrpc: '2.0', id, result: await runTool(name, args) }; }
    catch (e) { return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e.message }], isError: true } }; }
  }
  if (method && method.startsWith('notifications/')) return null;
  if (isNotification) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } };
}

function run() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
      const out = await handle(msg);
      if (out) send(out);
    });
  });
  rl.on('close', () => { chain.then(() => process.exit(0)); });
}

module.exports = { run, handle, TOOLS };
if (require.main === module) run();
