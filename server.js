#!/usr/bin/env node
'use strict';
// Logic Router — minimal local LLM router with load control and self-healing.
// Zero npm dependencies. Free-tier providers only. Keys stay on your device.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const STATE_FILE = process.env.STATE_FILE || path.join(ROOT, 'state.json');
const PORT = Number(process.env.PORT || 20129);
const HOST = process.env.HOST || '127.0.0.1';
// Public origin users see (e.g. an HF Space). Falls back to the bind address.
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://${HOST}:${PORT}`).replace(/\/+$/, '');
// Optional durable state for hosts with ephemeral disks (Hugging Face Spaces).
// Set HF_STATE_REPO=owner/private-dataset and HF_TOKEN as Space secrets.
const HF_STATE_REPO = process.env.HF_STATE_REPO || '';
const HF_TOKEN = process.env.HF_TOKEN || '';
const HF_BASE = 'https://huggingface.co';

function intEnv(name, fallback, min, max) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
}
const CFG = {
  maxInflight: intEnv('MAX_INFLIGHT', 64, 4, 512),
  maxQueue: intEnv('MAX_QUEUE', 256, 0, 4096),
  queueTimeout: intEnv('QUEUE_TIMEOUT_MS', 30000, 1000, 300000),
  upstreamTimeout: intEnv('UPSTREAM_TIMEOUT_MS', 120000, 5000, 600000),
  ttftTimeout: intEnv('TTFT_TIMEOUT_MS', 0, 0, 600000),
  streamIdle: intEnv('STREAM_IDLE_MS', 30000, 5000, 300000),
  keyInflight: intEnv('KEY_INFLIGHT', 4, 1, 64),
  retries: intEnv('MAX_RETRIES', 1, 0, 3),
  bodyLimit: intEnv('BODY_LIMIT', 2 * 1024 * 1024, 16384, 32 * 1024 * 1024),
  breakerThreshold: intEnv('BREAKER_THRESHOLD', 3, 1, 20),
  breakerBase: intEnv('BREAKER_BASE_MS', 15000, 1000, 3600000),
  breakerMax: intEnv('BREAKER_MAX_MS', 1800000, 10000, 86400000),
  healthInterval: intEnv('HEALTH_INTERVAL_MS', 10000, 1000, 300000),
};
const jitter = (ms) => Math.floor(Math.random() * ms);

// ---------------------------------------------------------------------------
// Response cache, in-flight coalescing, usage accounting, runtime config
// ---------------------------------------------------------------------------
let CACHE_ENABLED = process.env.CACHE !== '0';
let CACHE_TTL = intEnv('CACHE_TTL_MS', 600000, 1000, 86400000);
let CACHE_MAX = intEnv('CACHE_MAX', 500, 1, 20000);
let CACHE_ENTRY_MAX = intEnv('CACHE_ENTRY_MAX', 524288, 1024, 8388608);
// Hugging Face CPU Basic preset: 2 vCPU / 16 GB. Favour concurrency and a deep
// queue; upstream latency, not local CPU, is the limiter for chat proxies.
if (process.env.HF_SPACE_ID) {
  if (!process.env.MAX_INFLIGHT) CFG.maxInflight = 256;
  if (!process.env.MAX_QUEUE) CFG.maxQueue = 1024;
  if (!process.env.KEY_INFLIGHT) CFG.keyInflight = 16;
  if (!process.env.CACHE_MAX) CACHE_MAX = 2000;
}
const ACCESS_LOG = process.env.ACCESS_LOG || ''; // optional JSONL access log

const cache = new Map();          // key -> entry (insertion order = LRU)
const inflightByKey = new Map();  // key -> shared promise for identical calls
const cacheStats = { hits: 0, misses: 0, coalesced: 0, stale: 0, stored: 0, evicted: 0, expired: 0, bytes: 0, savedTokens: 0 };

const USAGE_RATES = { // approximate list-price USD per 1M tokens, for "value saved" estimates only
  groq: { in: 0.5, out: 0.8 }, gemini: { in: 0.3, out: 1.2 }, openrouter: { in: 0.4, out: 1.5 },
  tokenharbor: { in: 0.3, out: 1.2 }, opentyphoon: { in: 0.2, out: 0.6 }, requesty: { in: 0.3, out: 1 },
  meganova: { in: 0.3, out: 1 }, kilo: { in: 0.3, out: 1 }, freeinference: { in: 0.3, out: 1 },
  radeon: { in: 0.3, out: 1 }, nextrouter: { in: 0.3, out: 1 }, custom: { in: 0, out: 0 },
};
const PAID_RATE_IN = Number(process.env.PAID_RATE_IN || 2);   // USD per 1M input tokens (estimate only)
const PAID_RATE_OUT = Number(process.env.PAID_RATE_OUT || 8);  // USD per 1M output tokens (estimate only)
function freshUsage() { return { days: {}, providers: {}, users: {} }; }
function freshUserUsage() { return { days: {}, providers: {}, paid: { requests: 0, tokensIn: 0, tokensOut: 0, estCost: 0 } }; }
const today = () => new Date().toISOString().slice(0, 10);
function usageBucket(store) {
  const d = today();
  return store.days[d] || (store.days[d] = { requests: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, estSaved: 0, cached: 0 });
}
function userUsage(id) {
  if (!state.usage) state.usage = freshUsage();
  if (!state.usage.users) state.usage.users = {};
  return state.usage.users[id] || (state.usage.users[id] = freshUserUsage());
}
function bumpUsage(store, provider, ok, tin, tout, saved) {
  const d = usageBucket(store);
  d.requests++; if (ok) d.ok++; else d.fail++;
  d.tokensIn += tin; d.tokensOut += tout; d.estSaved += saved;
  const pp = store.providers[provider] || (store.providers[provider] = { requests: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, estSaved: 0 });
  pp.requests++; if (ok) pp.ok++; else pp.fail++;
  pp.tokensIn += tin; pp.tokensOut += tout; pp.estSaved += saved;
  const keys = Object.keys(store.days).sort();
  while (keys.length > 30) delete store.days[keys.shift()];
}
function recordUsage(actorId, provider, ok, usage, paid, task) {
  if (!state.usage) state.usage = freshUsage();
  const tin = Math.max(0, Number(usage && usage.prompt_tokens) || 0);
  const tout = Math.max(0, Number(usage && usage.completion_tokens) || 0);
  const rate = USAGE_RATES[provider] || USAGE_RATES.custom;
  const saved = (tin * rate.in + tout * rate.out) / 1e6;
  bumpUsage(state.usage, provider, ok, tin, tout, saved);
  const uu = userUsage(actorId);
  bumpUsage(uu, provider, ok, tin, tout, saved);
  if (task) {
    for (const store of [state.usage, uu]) {
      const d = usageBucket(store);
      if (!d.tasks) d.tasks = {};
      d.tasks[task] = (d.tasks[task] || 0) + 1;
    }
  }
  if (paid) {
    const cost = (tin * PAID_RATE_IN + tout * PAID_RATE_OUT) / 1e6;
    uu.paid.requests++; uu.paid.tokensIn += tin; uu.paid.tokensOut += tout;
    uu.paid.estCost += cost;
    usageBucket(state.usage).paidCost = (usageBucket(state.usage).paidCost || 0) + cost;
    usageBucket(uu).paidCost = (usageBucket(uu).paidCost || 0) + cost;
    maybeSpendAlert();
  }
}
function recordError(provider, status) {
  if (!state.usage) state.usage = freshUsage();
  const d = usageBucket(state.usage);
  if (!d.errors) d.errors = {};
  const bucket = d.errors[provider] || (d.errors[provider] = {});
  const kind = status === 'timeout' ? 'timeout' : String(Math.floor(Number(status) / 100) * 100 || status || 'unknown');
  bucket[kind] = (bucket[kind] || 0) + 1;
}
let spendAlerts = { day: null, seen: {} };
function maybeSpendAlert() {
  const cap = RUNTIME.gov.dailySpendCap;
  const url = RUNTIME.gov.spendWebhook;
  if (!url || !cap) return;
  const spent = paidSpendToday();
  const pct = (spent / cap) * 100;
  const day = today();
  if (spendAlerts.day !== day) spendAlerts = { day, seen: {} };
  for (const threshold of [50, 80, 90, 100]) {
    if (pct < threshold || spendAlerts.seen[threshold]) continue;
    spendAlerts.seen[threshold] = true;
    fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'spend-alert', threshold, spent, cap, day, at: new Date().toISOString() }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
}
function paidSpendToday() {
  if (!state.usage || !state.usage.users) return 0;
  const d = today();
  let sum = 0;
  for (const u of Object.values(state.usage.users)) {
    const bucket = u.days && u.days[d];
    if (bucket) sum += bucket.paidCost || 0;
  }
  return Math.round(sum * 1e6) / 1e6;
}
function recordCacheHit(entry, actorId, paid) {
  if (!state.usage) state.usage = freshUsage();
  usageBucket(state.usage).cached++;
  const rate = USAGE_RATES[entry.provider] || USAGE_RATES.custom;
  usageBucket(state.usage).estSaved += ((entry.tokensIn || 0) * rate.in + (entry.tokensOut || 0) * rate.out) / 1e6;
  const uu = userUsage(actorId);
  usageBucket(uu).cached++;
  if (paid) {
    uu.paid.requests++;
    uu.paid.tokensIn += entry.tokensIn || 0; uu.paid.tokensOut += entry.tokensOut || 0;
    uu.paid.estCost += ((entry.tokensIn || 0) * PAID_RATE_IN + (entry.tokensOut || 0) * PAID_RATE_OUT) / 1e6;
  }
}
function cacheKey(model, body, namespace) {
  const material = JSON.stringify({ ns: namespace || 'default', model, messages: body.messages, temperature: body.temperature, top_p: body.top_p, max_tokens: body.max_tokens, tools: body.tools, response_format: body.response_format });
  return crypto.createHash('sha256').update(material).digest('hex');
}
function cacheGet(key, actorId, paid) {
  const e = cache.get(key);
  if (!e) { cacheStats.misses++; return null; }
  if (Date.now() - e.stored > CACHE_TTL) {
    // Keep the entry: a later stale fallback may still serve it when upstreams fail.
    cacheStats.expired++; cacheStats.misses++;
    return null;
  }
  e.hits++;
  cacheStats.hits++;
  cache.delete(key); cache.set(key, e);
  cacheStats.savedTokens += (e.tokensIn || 0) + (e.tokensOut || 0);
  recordCacheHit(e, actorId, paid);
  return e;
}
function cacheGetStale(key) {
  const e = cache.get(key);
  if (!e || Date.now() - e.stored > CACHE_TTL * 3) return null;
  return e;
}
function cacheSet(key, value, meta) {
  if (!CACHE_ENABLED && !meta.force) return;
  const buf = Buffer.from(JSON.stringify(value));
  if (buf.length > CACHE_ENTRY_MAX) return;
  while (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    const old = cache.get(oldest);
    cache.delete(oldest); cacheStats.bytes -= old.size; cacheStats.evicted++;
  }
  cache.set(key, { value, stored: Date.now(), hits: 0, size: buf.length, model: meta.model, provider: meta.provider, namespace: meta.namespace || 'default', tokensIn: meta.tokensIn || 0, tokensOut: meta.tokensOut || 0 });
  cacheStats.bytes += buf.length; cacheStats.stored++;
}
function cacheSnapshot() {
  const entries = [...cache.entries()].slice(0, 25).map(([key, e]) => ({
    key: key.slice(0, 8), model: e.model, provider: e.provider,
    age: Date.now() - e.stored, hits: e.hits, size: e.size, tokensIn: e.tokensIn, tokensOut: e.tokensOut,
  }));
  return {
    enabled: CACHE_ENABLED, ttl: CACHE_TTL, max: CACHE_MAX, entries: cache.size,
    hits: cacheStats.hits, misses: cacheStats.misses, coalesced: cacheStats.coalesced,
    stale: cacheStats.stale, stored: cacheStats.stored, evicted: cacheStats.evicted,
    expired: cacheStats.expired, bytes: cacheStats.bytes, savedTokens: cacheStats.savedTokens,
    hitRate: cacheStats.hits + cacheStats.misses ? Math.round(cacheStats.hits / (cacheStats.hits + cacheStats.misses) * 1000) / 10 : 0,
    entriesPreview: entries,
  };
}
function accessLog(entry) {
  if (!ACCESS_LOG) return;
  try {
    const file = path.isAbsolute(ACCESS_LOG) ? ACCESS_LOG : path.join(ROOT, ACCESS_LOG);
    const line = JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n';
    if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, line);
  } catch {}
}

// ---------------------------------------------------------------------------
// Provider catalog (standing free tiers only — no one-time credits)
// ---------------------------------------------------------------------------
const PROVIDERS = {
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', rpm: 30, rpd: 1000, models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'llama-3.3-70b-versatile'], keyHint: 'console.groq.com/keys' },
  gemini: { name: 'Google AI Studio', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', rpm: 15, rpd: 1000, models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'], keyHint: 'aistudio.google.com/apikey' },
  openrouter: { name: 'OpenRouter :free', baseUrl: 'https://openrouter.ai/api/v1', rpm: 20, rpd: 50, models: ['openrouter/free', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-31b-it:free', 'inclusionai/ling-3.2-flash:free'], keyHint: 'openrouter.ai/keys' },
  tokenharbor: { name: 'Token Harbor', baseUrl: 'https://tokenharbor.ai/v1', rpm: 60, rph: 1800, models: ['deepseek-v4.1-flash:free', 'mimo-v2.6-flash:free'], keyHint: 'tokenharbor.ai' },
  opentyphoon: { name: 'OpenTyphoon', baseUrl: 'https://api.opentyphoon.ai/v1', rpm: 200, models: ['typhoon-v2.5-30b-a3b-instruct'], keyHint: 'playground.opentyphoon.ai/api-key' },
  requesty: { name: 'Requesty', baseUrl: 'https://router.requesty.ai/v1', rpm: 20, rpd: 200, models: ['google/gemma-4-31b-it', 'mistral/leanstral-1-5', 'novita/ling-3.1-flash'], keyHint: 'requesty.ai' },
  meganova: { name: 'MegaNova AI', baseUrl: 'https://api.meganova.ai/v1', rpm: 60, rpd: 50, models: ['meganova-ai/manta-mini-1.0', 'meganova-ai/manta-flash-1.0'], keyHint: 'meganova.ai' },
  kilo: { name: 'Kilo Gateway', baseUrl: 'https://api.kilo.ai/api/gateway', rph: 200, models: ['kilo-auto/free', 'openrouter/free'], keyHint: 'kilo.ai/gateway' },
  freeinference: { name: 'FreeInference', baseUrl: 'https://freeinference.org/v1', models: ['glm-5.3-flash', 'deepseek-v4-flash', 'minimax-m3', 'qwen3.6-35b'], keyHint: 'freeinference.org' },
  radeon: { name: 'AMD Radeon Cloud', baseUrl: 'https://developer.amd.com.cn/radeon/api/v1', rpm: 30, models: ['DeepSeek-V4.1-Flash', 'GLM-5.3-Flash', 'Qwen3.8-27B'], keyHint: 'developer.amd.com.cn (China site)' },
  nextrouter: { name: 'Next Router', baseUrl: 'https://nextrouter.site/v1', models: ['gpt-4o-mini', 'gpt-4o', 'deepseek-v4-flash', 'qwen3.8-27b'], keyHint: 'nextrouter.site (get a key from the provider)' },
};
const ALIASES = { auto: null, free: 'openrouter/free', fast: 'openai/gpt-oss-120b', smart: 'gemini-3.8-flash', coder: 'mimo-v2.6-flash:free' };

// ---------------------------------------------------------------------------
// State — atomic writes + corruption recovery
// ---------------------------------------------------------------------------
function freshState() {
  return {
    token: process.env.ADMIN_TOKEN || crypto.randomBytes(18).toString('base64url'),
    masterKey: crypto.randomBytes(24).toString('base64url'), users: [], keys: [], log: [], usage: freshUsage(),
    models: {}, routing: { strategy: 'auto', chain: [] }, backups: [], alerts: [], prompts: {},
  };
}
function freshUserCounters() { const n = Date.now(); return { minStamp: Math.floor(n / 60000), min: 0, dayStamp: new Date(n).toISOString().slice(0, 10), day: 0 }; }
function freshCounters() {
  const n = Date.now();
  return { minStamp: Math.floor(n / 60000), min: 0, tokenMin: 0, tokenMinStamp: Math.floor(n / 60000), hourStamp: Math.floor(n / 3600000), hour: 0, dayStamp: new Date(n).toISOString().slice(0, 10), day: 0, tokenDay: 0, tokenDayStamp: new Date(n).toISOString().slice(0, 10) };
}
function freshBreaker() { return { state: 'closed', fails: 0, openUntil: 0, probes: 0 }; }
function normalizeState() {
  if (!state.masterKey) state.masterKey = crypto.randomBytes(24).toString('base64url');
  if (!Array.isArray(state.keys)) state.keys = [];
  if (!Array.isArray(state.users)) state.users = [];
  if (!Array.isArray(state.log)) state.log = [];
  if (!Array.isArray(state.backups)) state.backups = [];
  if (!Array.isArray(state.alerts)) state.alerts = [];
  if (!state.usage || typeof state.usage !== 'object') state.usage = freshUsage();
  if (!state.usage.days) state.usage.days = {};
  if (!state.usage.providers) state.usage.providers = {};
  if (!state.usage.users) state.usage.users = {};
  if (!state.models || typeof state.models !== 'object') state.models = {};
  if (!state.prompts || typeof state.prompts !== 'object') state.prompts = {};
  if (!state.routing || typeof state.routing !== 'object') state.routing = { strategy: 'auto', chain: [] };
  if (!Array.isArray(state.routing.chain)) state.routing.chain = [];
  for (const u of state.users) {
    if (!u.counters) u.counters = freshUserCounters();
    if (u.rpmLimit == null) u.rpmLimit = 60;
    if (u.rpdLimit == null) u.rpdLimit = 2000;
    if (u.enabled == null) u.enabled = true;
  }
  for (const k of state.keys) {
    if (!k.requests) k.requests = freshCounters();
    const defaults = freshCounters();
    for (const field of Object.keys(defaults)) if (k.requests[field] === undefined) k.requests[field] = defaults[field];
    if (!k.cb) k.cb = freshBreaker();
    if (k.cooldownUntil == null) k.cooldownUntil = 0;
    if (k.fails == null) k.fails = 0;
    if (k.enabled == null) k.enabled = true;
    if (!k.ownerId) k.ownerId = 'admin';
    if (!k.tier) k.tier = 'free';
    if (k.backup == null) k.backup = false;
    if (k.latency == null) k.latency = 0;
    k.inflight = 0;
  }
}

let state = freshState();
try {
  if (fs.existsSync(STATE_FILE)) {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const saved = JSON.parse(raw);
    state = { ...freshState(), ...saved };
  }
} catch (e) {
  console.error('[logic-router] state corrupted, starting fresh:', e.message);
  try { fs.renameSync(STATE_FILE, STATE_FILE + '.corrupt-' + Date.now()); } catch {}
  state = freshState();
}
normalizeState();
// A host-provided token (e.g. Hugging Face Space secret) always wins, so a
// restart or a fresh container never locks the owner out.
if (process.env.ADMIN_TOKEN) state.token = process.env.ADMIN_TOKEN;
if (process.env.MASTER_API_KEY) state.masterKey = process.env.MASTER_API_KEY;

// ---------------------------------------------------------------------------
// Declarative runtime config (router.config.json), hot reload, governance
// ---------------------------------------------------------------------------
const runtimeCfg = require('./lib/runtime-config');
const promptTools = require('./lib/prompt-tools');
const anthropic = require('./lib/anthropic');
const guardrails = require('./lib/guardrails');
const otel = require('./lib/otel');
const { createDLQ } = require('./lib/dlq');
const CONFIG_FILE = process.env.ROUTER_CONFIG || path.join(ROOT, 'router.config.json');
const DLQ = createDLQ(process.env.DLQ_DIR || path.join(path.dirname(STATE_FILE), 'dlq'));
const METRICS_PUBLIC = process.env.METRICS_PUBLIC === '1';
const RUNTIME = {
  config: runtimeCfg.defaults(), file: CONFIG_FILE, exists: false, errors: [], warnings: [], loadedAt: null,
  canary: {}, caps: {}, gov: { freeOnly: false, offline: false, dailySpendCap: 0, loopGuard: true, spendWebhook: '' },
  privacy: { redact: false, localOnlyProviders: [] }, redaction: { patterns: [] },
  jsonPolyfill: [], context: { maxTokens: 0, keepRecent: 6 },
  security: { toolFirewall: { enabled: false, mode: 'flag', patterns: [] }, outputGuardrails: { enabled: false, patterns: [], maxChars: 0, requireJson: false }, promptInjection: { enabled: false } },
  otel: { endpoint: '', serviceName: 'logic-router' },
  pricing: { file: '', url: '' },
};
let PRICING = null;
function applyPricing(cfg) {
  try {
    const file = cfg.file ? (path.isAbsolute(cfg.file) ? cfg.file : path.join(ROOT, cfg.file)) : path.join(ROOT, 'providers.pricing.json');
    if (!fs.existsSync(file)) return;
    const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, rate] of Object.entries(reg.providers || {})) {
      if (rate && typeof rate.in === 'number') USAGE_RATES[id] = { in: rate.in, out: typeof rate.out === 'number' ? rate.out : rate.in };
    }
    PRICING = { ...reg, file, syncedAt: new Date().toISOString() };
  } catch (e) { slog('pricing-load-failed', e.message); }
}
function syncPricing(cfg) {
  if (!cfg.url) return;
  fetch(cfg.url, { signal: AbortSignal.timeout(5000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((reg) => {
      if (!reg || !reg.providers) return;
      for (const [id, rate] of Object.entries(reg.providers)) {
        if (rate && typeof rate.in === 'number') USAGE_RATES[id] = { in: rate.in, out: typeof rate.out === 'number' ? rate.out : rate.in };
      }
      PRICING = { ...(PRICING || {}), ...reg, syncedAt: new Date().toISOString() };
      slog('pricing-synced', Object.keys(reg.providers).length + ' providers from ' + cfg.url);
    })
    .catch((e) => slog('pricing-sync-failed', e.message));
}
function applyRuntimeConfig(loaded, opts = {}) {
  RUNTIME.config = loaded.config; RUNTIME.exists = loaded.exists;
  RUNTIME.errors = loaded.errors; RUNTIME.warnings = loaded.warnings;
  RUNTIME.loadedAt = new Date().toISOString();
  const c = loaded.config;
  for (const [k, v] of Object.entries(c.limits)) if (Object.prototype.hasOwnProperty.call(CFG, k)) CFG[k] = v;
  if (c.cache.enabled != null) CACHE_ENABLED = c.cache.enabled;
  if (c.cache.ttl != null) CACHE_TTL = c.cache.ttl;
  if (c.cache.max != null) CACHE_MAX = c.cache.max;
  for (const [k, v] of Object.entries(c.aliases)) { if (v === null) delete ALIASES[k]; else ALIASES[k] = v; }
  RUNTIME.canary = c.canary;
  RUNTIME.caps = c.capabilities;
  RUNTIME.gov = c.governance;
  RUNTIME.privacy = c.privacy;
  RUNTIME.redaction = c.redaction;
  RUNTIME.jsonPolyfill = c.jsonMode.polyfillProviders;
  RUNTIME.context = c.context;
  RUNTIME.security = c.security;
  RUNTIME.otel = c.otel;
  RUNTIME.pricing = c.pricing;
  otel.configure(c.otel);
  applyPricing(c.pricing);
  if (c.routing.strategy) state.routing.strategy = c.routing.strategy;
  if (Array.isArray(c.routing.chain) && c.routing.chain.length) state.routing.chain = c.routing.chain;
  if (opts.persist) persistNow();
  return RUNTIME;
}
applyRuntimeConfig(runtimeCfg.load(CONFIG_FILE));

let saveTimer = null;
function persistNow() {
  clearTimeout(saveTimer);
  try {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { console.error('[logic-router] state save failed:', e.message); }
  queueRemoteSave();
}
// ---------------------------------------------------------------------------
// Durable state on Hugging Face (ephemeral /data on free Spaces)
// ---------------------------------------------------------------------------
let remoteLoaded = false, remoteTimer = null, remoteSaving = false, remoteDirty = false;
let remoteBackoff = 5000, remoteLastHash = '';
let remoteStateHadMasterKey = true;
function hashState() {
  // Only durable configuration counts. Live counters (usage, request counts,
  // latency, inflight) change every second and must not create commits.
  const durable = {
    token: state.token,
    masterKey: state.masterKey,
    adminPass: state.adminPass || null,
    users: state.users.map((u) => ({ id: u.id, name: u.name, token: u.token, rpmLimit: u.rpmLimit, rpdLimit: u.rpdLimit, enabled: u.enabled, created: u.created, passSalt: u.passSalt || null, passHash: u.passHash || null })),
    keys: state.keys.map((k) => ({ id: k.id, ownerId: k.ownerId, tier: k.tier, provider: k.provider, key: k.key, label: k.label, baseUrl: k.baseUrl, models: k.models, enabled: k.enabled, backup: k.backup })),
    models: state.models,
    routing: state.routing,
    prompts: state.prompts || {},
  };
  return crypto.createHash('sha256').update(JSON.stringify(durable)).digest('hex');
}
function queueRemoteSave() {
  if (!HF_STATE_REPO || !HF_TOKEN || !remoteLoaded) return;
  remoteDirty = true;
  if (remoteTimer || remoteSaving) return;
  remoteTimer = setTimeout(() => { remoteTimer = null; uploadRemoteState(); }, remoteBackoff);
  if (remoteTimer.unref) remoteTimer.unref();
}
async function uploadRemoteState() {
  if (!remoteDirty || remoteSaving) return;
  remoteDirty = false;
  const body = JSON.stringify(state);
  const hash = hashState();
  // Nothing changed since the last successful upload: skip the network round trip.
  if (hash === remoteLastHash) return;
  remoteSaving = true;
  try {
    const payload = Buffer.from(body).toString('base64');
    const res = await fetch(`${HF_BASE}/api/datasets/${HF_STATE_REPO}/commit/main`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${HF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: 'logic-router state sync', files: [{ path: 'state.json', content: payload, encoding: 'base64' }] }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    remoteLastHash = hash;
    remoteBackoff = 5000;
    console.log('[logic-router] state synced to', HF_STATE_REPO);
  } catch (e) {
    remoteDirty = true;
    remoteBackoff = Math.min(remoteBackoff * 2, 120000);
    console.error('[logic-router] remote state save failed:', e.message, '- retry in', remoteBackoff, 'ms');
  } finally {
    remoteSaving = false;
    if (remoteDirty) queueRemoteSave();
  }
}
async function restoreRemoteState() {
  if (!HF_STATE_REPO || !HF_TOKEN) return;
  let ok = false;
  try {
    const res = await fetch(`${HF_BASE}/datasets/${HF_STATE_REPO}/resolve/main/state.json?download=true&t=${Date.now()}`, { headers: { Authorization: `Bearer ${HF_TOKEN}` }, cache: 'no-store' });
    if (res.ok) {
      const saved = await res.json();
      if (saved && typeof saved === 'object' && Array.isArray(saved.keys)) {
        remoteStateHadMasterKey = !!saved.masterKey;
        state = { ...freshState(), ...saved };
        normalizeState();
        remoteLastHash = hashState();
        console.log('[logic-router] restored state from', HF_STATE_REPO);
      }
      ok = true;
    } else if (res.status === 404) {
      ok = true; // first run: nothing stored yet
    } else {
      console.error('[logic-router] remote state load HTTP', res.status);
    }
  } catch (e) {
    console.error('[logic-router] remote state load failed:', e.message);
  }
  remoteLoaded = ok;
}
function persist() { clearTimeout(saveTimer); saveTimer = setTimeout(persistNow, 200); }
// Hot paths only mutate in-memory counters; a single background flush writes state.
// This avoids a timer allocation and JSON serialization on every request.
setInterval(persistNow, 1000).unref();
function addLog(entry) { state.log.unshift({ t: new Date().toISOString(), ...entry }); if (state.log.length > 80) state.log.length = 80; }
function addAlert(type, message, ownerId) {
  state.alerts.unshift({ id: crypto.randomUUID().slice(0, 8), type, message: String(message).slice(0, 160), ownerId: ownerId || 'admin', t: new Date().toISOString() });
  if (state.alerts.length > 50) state.alerts.length = 50;
}

// ---------------------------------------------------------------------------
// Backups: rotating on-disk snapshots (manual + every 10 minutes)
// ---------------------------------------------------------------------------
const BACKUP_DIR = path.join(path.dirname(STATE_FILE), 'backups');
try { fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 }); } catch {}
function createBackup(reason) {
  const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const file = path.join(BACKUP_DIR, id + '.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ ...state, backups: [] }, null, 2), { mode: 0o600 });
    state.backups.unshift({ id, file, t: new Date().toISOString(), reason: String(reason || 'manual').slice(0, 40), size: fs.statSync(file).size });
    while (state.backups.length > 10) {
      const old = state.backups.pop();
      try { fs.unlinkSync(old.file); } catch {}
    }
    persist();
    return id;
  } catch (e) { console.error('[logic-router] backup failed:', e.message); return null; }
}
function restoreBackup(id) {
  const b = state.backups.find((x) => x.id === id);
  if (!b) return false;
  try {
    const restored = JSON.parse(fs.readFileSync(b.file, 'utf8'));
    const token = state.token, backups = state.backups;
    state = { ...freshState(), ...restored, token, backups };
    normalizeState();
    persistNow();
    return true;
  } catch (e) { console.error('[logic-router] restore failed:', e.message); return false; }
}
setInterval(() => createBackup('auto'), 10 * 60 * 1000).unref();

const sysLog = [];
function slog(kind, msg) {
  sysLog.unshift({ t: new Date().toISOString(), kind, msg: String(msg) });
  if (sysLog.length > 120) sysLog.length = 120;
  console.log('[logic-router] ' + kind + ': ' + msg);
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------
const metrics = { started: Date.now(), requests: 0, ok: 0, failed: 0, failovers: 0, shed: 0, queueTimeouts: 0, upstreamTimeouts: 0, retries: 0, latencies: [], providers: {} };
function recordLatency(ms) { metrics.latencies.push(ms); if (metrics.latencies.length > 2000) metrics.latencies.shift(); }
function providerStat(name) { return metrics.providers[name] || (metrics.providers[name] = { ok: 0, fail: 0 }); }
function percentile(p) {
  if (!metrics.latencies.length) return 0;
  const a = [...metrics.latencies].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}
function he(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function prometheusText() {
  const out = [];
  const family = (name, help, type, rows) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const r of rows) {
      const labels = r.labels ? '{' + Object.entries(r.labels).map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',') + '}' : '';
      out.push(name + labels + ' ' + (Number(r.value) || 0));
    }
  };
  family('logic_router_requests_total', 'Requests handled', 'counter', [{ value: metrics.requests }]);
  family('logic_router_requests_ok_total', 'Successful requests', 'counter', [{ value: metrics.ok }]);
  family('logic_router_requests_failed_total', 'Failed requests', 'counter', [{ value: metrics.failed }]);
  family('logic_router_failovers_total', 'Provider failovers', 'counter', [{ value: metrics.failovers }]);
  family('logic_router_retries_total', 'Upstream retries', 'counter', [{ value: metrics.retries }]);
  family('logic_router_upstream_timeouts_total', 'Upstream timeouts', 'counter', [{ value: metrics.upstreamTimeouts }]);
  family('logic_router_queue_timeouts_total', 'Queue timeouts', 'counter', [{ value: metrics.queueTimeouts }]);
  family('logic_router_shed_total', 'Requests shed under load', 'counter', [{ value: metrics.shed }]);
  family('logic_router_inflight', 'In-flight upstream calls', 'gauge', [{ value: inflight }]);
  family('logic_router_queue_depth', 'Queued requests', 'gauge', [{ value: waiters.length }]);
  family('logic_router_concurrency_limit', 'Effective concurrency limit', 'gauge', [{ value: effectiveLimit() }]);
  family('logic_router_latency_ms', 'Request latency percentiles', 'gauge', [
    { labels: { quantile: '0.5' }, value: percentile(0.5) },
    { labels: { quantile: '0.95' }, value: percentile(0.95) },
    { labels: { quantile: '0.99' }, value: percentile(0.99) },
  ]);
  family('logic_router_cache_hits_total', 'Cache hits', 'counter', [{ value: cacheStats.hits }]);
  family('logic_router_cache_misses_total', 'Cache misses', 'counter', [{ value: cacheStats.misses }]);
  family('logic_router_cache_entries', 'Entries in the response cache', 'gauge', [{ value: cache.size }]);
  family('logic_router_provider_ok_total', 'Upstream successes by provider', 'counter', Object.entries(metrics.providers).map(([n, s]) => ({ labels: { provider: n }, value: s.ok })));
  family('logic_router_provider_fail_total', 'Upstream failures by provider', 'counter', Object.entries(metrics.providers).map(([n, s]) => ({ labels: { provider: n }, value: s.fail })));
  family('logic_router_keys', 'Configured upstream keys', 'gauge', [
    { labels: { state: 'total' }, value: state.keys.length },
    { labels: { state: 'healthy' }, value: state.keys.filter((k) => k.enabled !== false && k.cb && k.cb.state === 'closed').length },
    { labels: { state: 'open' }, value: state.keys.filter((k) => k.cb && k.cb.state === 'open').length },
  ]);
  family('logic_router_spend_usd_today', 'Estimated paid spend today (USD)', 'gauge', [{ value: paidSpendToday() }]);
  family('logic_router_uptime_seconds', 'Process uptime', 'gauge', [{ value: Math.floor(process.uptime()) }]);
  family('logic_router_heap_used_bytes', 'Node heap used', 'gauge', [{ value: process.memoryUsage().heapUsed }]);
  return out.join('\n') + '\n';
}
function statusHtml(auth) {
  const keys = state.keys || [];
  const healthy = keys.filter((k) => k.enabled !== false && k.cb && k.cb.state === 'closed').length;
  const open = keys.filter((k) => k.cb && k.cb.state === 'open').length;
  const providers = Object.entries(metrics.providers).sort((a, b) => (b[1].ok + b[1].fail) - (a[1].ok + a[1].fail));
  const hit = cacheStats.hits + cacheStats.misses ? Math.round(cacheStats.hits / (cacheStats.hits + cacheStats.misses) * 1000) / 10 : 0;
  const day = (state.usage && state.usage.days && state.usage.days[today()]) || {};
  const rows = providers.map(([n, s]) => `<tr><td>${he(n)}</td><td class="${s.fail ? 'warn' : 'ok'}">${s.ok} ok / ${s.fail} fail</td></tr>`).join('') || '<tr><td colspan="2" class="muted">no upstream calls yet</td></tr>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="15"><title>Logic Router status</title>
<style>body{background:#09090b;color:#fafafa;font:14px/1.5 system-ui,sans-serif;margin:0;padding:24px;max-width:760px;margin:auto}h1{font-size:18px;display:flex;gap:10px;align-items:center}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#71717a;margin-top:28px}.pill{font-size:11px;padding:2px 8px;border-radius:999px}.ok{color:#34d399}.warn{color:#fbbf24}.muted{color:#71717a}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px}.card{border:1px solid rgba(255,255,255,.08);background:#0f0f12;border-radius:10px;padding:12px}.card b{display:block;font-size:20px}.card span{font-size:11px;color:#71717a}table{width:100%;border-collapse:collapse}td{padding:6px 8px;border-bottom:1px solid rgba(255,255,255,.06);font-size:13px}</style></head><body>
<h1>logic-router <span class="pill ${open ? 'warn' : 'ok'}">${open ? 'degraded' : 'healthy'}</span></h1>
<div class="grid">
<div class="card"><b>${metrics.requests}</b><span>requests</span></div>
<div class="card"><b>${metrics.ok}</b><span>ok</span></div>
<div class="card"><b>${metrics.failed}</b><span>failed</span></div>
<div class="card"><b>${inflight}</b><span>in flight</span></div>
<div class="card"><b>${healthy} / ${keys.length}</b><span>healthy keys</span></div>
<div class="card"><b>${hit}%</b><span>cache hit rate</span></div>
<div class="card"><b>${day.requests || 0}</b><span>requests today</span></div>
<div class="card"><b>${Math.round(process.uptime())}s</b><span>uptime</span></div>
</div>
<h2>Providers</h2><table>${rows}</table>
${auth ? `<h2>Spend</h2><p>Estimated paid spend today: $${paidSpendToday().toFixed(4)}</p>` : '<p class="muted">Spend is hidden on the public status page. Send a bearer token to see it.</p>'}
<p class="muted">updated ${new Date().toISOString()} · auto-refresh every 15s</p>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Bounded concurrency queue with adaptive limit and load shedding
// ---------------------------------------------------------------------------
let inflight = 0;
let dynamicLimit = CFG.maxInflight;
const waiters = [];
const effectiveLimit = () => Math.min(CFG.maxInflight, dynamicLimit);

function pump() {
  while (inflight < effectiveLimit() && waiters.length) {
    const w = waiters.shift();
    clearTimeout(w.timer);
    inflight++;
    let released = false;
    w.resolve(() => {
      if (released) return;
      released = true;
      inflight--;
      pump();
    });
  }
}
function acquireSlot(priority = 0) {
  if (inflight < effectiveLimit()) {
    inflight++;
    let released = false;
    return Promise.resolve(() => { if (released) return; released = true; inflight--; pump(); });
  }
  if (waiters.length >= CFG.maxQueue) {
    metrics.shed++;
    const e = new Error('server overloaded'); e.code = 'OVERLOAD'; return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    const w = {
      resolve,
      reject,
      priority,
      timer: setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        metrics.queueTimeouts++;
        reject(Object.assign(new Error('request waited too long'), { code: 'QUEUE_TIMEOUT' }));
      }, CFG.queueTimeout),
    };
    // Interactive requests jump ahead of batch work, FIFO within a lane.
    let idx = waiters.length;
    while (idx > 0 && (waiters[idx - 1].priority || 0) < priority) idx--;
    waiters.splice(idx, 0, w);
  });
}
function adapt(success) {
  if (success) dynamicLimit = Math.min(CFG.maxInflight, dynamicLimit + 1);
  else dynamicLimit = Math.max(Math.max(4, Math.ceil(CFG.maxInflight * 0.25)), Math.floor(dynamicLimit * 0.8));
}

// ---------------------------------------------------------------------------
// Key health: rolling counters, concurrency cap, circuit breaker
// ---------------------------------------------------------------------------
function resolveProvider(k) {
  if (PROVIDERS[k.provider]) return PROVIDERS[k.provider];
  if (k.provider === 'custom') {
    const raw = String(k.baseUrl || k.label || '').trim();
    if (!raw) return null;
    const base = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
    const models = Array.isArray(k.models) && k.models.length ? k.models : [];
    return { name: 'Custom', baseUrl: base.replace(/\/+$/, ''), models };
  }
  return null;
}

function keyUsable(k, p, now, possible) {
  if (!k.enabled || !k.key) return false;
  if (!possible && k.inflight >= CFG.keyInflight) return false;
  const cb = k.cb || (k.cb = freshBreaker());
  if (cb.state === 'open') {
    if (now < cb.openUntil) return false;
    if (!possible) { cb.state = 'half'; cb.probes = 0; }
  } else if (!possible && cb.state === 'half' && cb.probes >= 1) return false;
  if (k.cooldownUntil > now) return false;
  const r = k.requests;
  const minStamp = Math.floor(now / 60000), hourStamp = Math.floor(now / 3600000), dayStamp = new Date(now).toISOString().slice(0, 10);
  if (r.minStamp !== minStamp) { r.minStamp = minStamp; r.min = 0; }
  if (r.hourStamp !== hourStamp) { r.hourStamp = hourStamp; r.hour = 0; }
  if (r.dayStamp !== dayStamp) { r.dayStamp = dayStamp; r.day = 0; }
  if (r.tokenMinStamp !== minStamp) { r.tokenMinStamp = minStamp; r.tokenMin = 0; }
  if (r.tokenDayStamp !== dayStamp) { r.tokenDayStamp = dayStamp; r.tokenDay = 0; }
  const rpm = k.rpmLimit || p.rpm || Infinity;
  const rph = k.rphLimit || p.rph || (p.rpm ? p.rpm * 60 : Infinity);
  const rpd = k.rpdLimit || p.rpd || Infinity;
  const tpm = k.tpmLimit || p.tpm || Infinity;
  if (r.min >= rpm) return false;
  if (r.hour >= rph) return false;
  if (r.day >= rpd) return false;
  if (r.tokenMin >= tpm) return false;
  return true;
}

function breakerFailure(k, delayMs) {
  const cb = k.cb;
  cb.fails++;
  const open = cb.state === 'half' || cb.fails >= CFG.breakerThreshold;
  if (open) {
    cb.state = 'open';
    const exp = CFG.breakerBase * Math.pow(2, Math.min(cb.fails - 1, 6));
    cb.openUntil = Date.now() + Math.max(delayMs || 0, Math.min(exp, CFG.breakerMax)) + jitter(1000);
    k.cooldownUntil = cb.openUntil;
  }
  k.fails++;
  k.lastError = new Date().toISOString();
}
function breakerSuccess(k) {
  k.cb.state = 'closed'; k.cb.fails = 0; k.cb.openUntil = 0; k.cb.probes = 0;
  k.cooldownUntil = 0; k.fails = 0;
}
function parseRetryAfter(res) {
  const h = res.headers.get('retry-after');
  if (!h) return 30000;
  const n = Number(h);
  return Number.isFinite(n) ? n * 1000 : Math.max(0, Date.parse(h) - Date.now()) || 30000;
}

// Local, zero-call task classifier. Scores are relative preferences, not facts.
const CAPS = {
  groq: { code: 0.8, reason: 0.6, vision: 0.2, cheap: 0.7, general: 0.8, speed: 1 },
  gemini: { code: 0.85, reason: 0.95, vision: 0.9, cheap: 0.6, general: 0.9, speed: 0.6 },
  openrouter: { code: 0.7, reason: 0.75, vision: 0.7, cheap: 0.6, general: 0.75, speed: 0.5 },
  tokenharbor: { code: 0.75, reason: 0.8, vision: 0.3, cheap: 0.7, general: 0.75, speed: 0.7 },
  opentyphoon: { code: 0.5, reason: 0.5, vision: 0.2, cheap: 0.8, general: 0.6, speed: 0.8 },
  requesty: { code: 0.7, reason: 0.7, vision: 0.5, cheap: 0.7, general: 0.7, speed: 0.6 },
  meganova: { code: 0.65, reason: 0.6, vision: 0.3, cheap: 0.7, general: 0.7, speed: 0.7 },
  kilo: { code: 0.7, reason: 0.7, vision: 0.6, cheap: 0.7, general: 0.7, speed: 0.6 },
  freeinference: { code: 0.9, reason: 0.9, vision: 0.3, cheap: 0.6, general: 0.8, speed: 0.6 },
  radeon: { code: 0.85, reason: 0.8, vision: 0.5, cheap: 0.6, general: 0.8, speed: 0.7 },
  nextrouter: { code: 0.6, reason: 0.6, vision: 0.5, cheap: 0.7, general: 0.6, speed: 0.7 },
  custom: { code: 0.5, reason: 0.5, vision: 0.5, cheap: 0.5, general: 0.5, speed: 0.7 },
};
function taskOf(messages) {
  const text = (messages || []).map((m) => {
    if (Array.isArray(m.content)) return m.content.map((p) => p && p.type === 'text' ? (p.text || '') : '[image]').join(' ');
    return typeof m.content === 'string' ? m.content : '';
  }).join(' ').toLowerCase();
  if (/\[image\]|image_url|data:image|ocr|screenshot|vision/.test(text)) return 'vision';
  if (/```|\b(code|bug|function|refactor|compile|regex|python|javascript|typescript|typescript|git|stack trace|unit test|debug)\b/.test(text)) return 'code';
  if (/\b(why|prove|reason|analyze|trade-?off|architecture|deep|step by step|derive|compare|evaluate)\b/.test(text)) return 'reason';
  if (/\b(summarize|translate|rewrite|extract|list|short|brief| classify|tweet)\b/.test(text)) return 'cheap';
  return 'general';
}
function taskScore(c, task) {
  const caps = CAPS[c.key.provider] || CAPS.custom;
  let s = (caps[task] || 0.5) * 2 + (caps.general || 0.5) * 0.3;
  if (c.key.cb && c.key.cb.state === 'half') s -= 0.4;
  s -= Math.min(0.4, c.key.fails * 0.1);
  s -= Math.min(0.3, (c.key.requests.day / Math.max(1, c.provider.rpd || 1000)) * 0.3);
  return s;
}
let rrCounter = 0;
function routingScore(c, model, task) {
  const cfg = state.models[model] || {};
  let s = 0;
  if (task && model === 'auto') s += taskScore(c, task) * 2;
  const strategy = state.routing.strategy;
  if (strategy === 'latency') s -= Math.min(5, (c.key.latency || 1000) / 300);
  else if (strategy === 'health') s += 4 - Math.min(4, c.key.fails * 0.5) - (c.key.cb.state === 'open' ? 8 : 0);
  else if (strategy === 'round-robin') s += ((rrCounter + c.key.id.charCodeAt(0)) % 7) / 7;
  const chain = state.routing.chain;
  if (chain.includes(c.key.provider)) s += (chain.length - chain.indexOf(c.key.provider)) * 0.8;
  const pref = cfg.preferred || [];
  if (pref.includes(c.key.provider)) s += 3;
  if (cfg.capabilities && task && !cfg.capabilities.includes(task)) s -= 2;
  return s;
}
function candidatesFor(model, task, opts = {}) {
  const alias = ALIASES[model];
  // "paid" is a tier selector, not a model id: never filter keys by it.
  const target = model === 'paid' ? null : (alias === undefined ? model : alias);
  const cfg = state.models[target] || state.models[model];
  if (cfg && cfg.enabled === false) return [];
  const tier = model === 'paid' ? 'paid' : 'free';
  const now = Date.now();
  const caps = Array.isArray(opts.caps) ? opts.caps : [];
  const localOnly = !!opts.localOnly || RUNTIME.gov.offline;
  const localProviders = RUNTIME.privacy.localOnlyProviders || [];
  const primary = [], backups = [];
  for (const k of state.keys) {
    if (k.tier !== tier) continue;
    const p = resolveProvider(k);
    if (!p || !keyUsable(k, p, now)) continue;
    if (target && p.models.length && !p.models.includes(target)) continue;
    if (cfg && cfg.preferred && cfg.preferred.length && !cfg.preferred.includes(k.provider)) continue;
    if (localOnly && !localProviders.includes(k.provider)) continue;
    if (caps.length) {
      const ok = caps.every((cap) => {
        const supported = RUNTIME.caps[cap];
        if (!Array.isArray(supported)) return true; // no declaration: do not block
        return supported.includes(k.provider) || supported.includes('*');
      });
      if (!ok) continue;
    }
    if (k.cb && k.cb.state === 'half') k.cb.probes++;
    const c = { key: k, provider: p, model: target || p.models[0] || 'gpt-4o-mini' };
    (k.backup ? backups : primary).push(c);
  }
  rrCounter++;
  const out = primary.length ? primary : backups; // backup pool only when primaries are exhausted
  out.sort((a, b) => {
    const d = routingScore(b, model, task) - routingScore(a, model, task);
    if (Math.abs(d) > 0.01) return d;
    const sa = a.key.cb.state === 'half' ? -1 : 0, sb = b.key.cb.state === 'half' ? -1 : 0;
    if (sa !== sb) return sa - sb;
    if (a.key.fails !== b.key.fails) return a.key.fails - b.key.fails;
    const pa = a.provider.rpd ? 1 - a.key.requests.day / a.provider.rpd : 1;
    const pb = b.provider.rpd ? 1 - b.key.requests.day / b.provider.rpd : 1;
    return pb - pa;
  });
  // Weighted canary / A-B split: the weighted provider is moved to the front
  // for this request, the rest keep their score order as fallbacks.
  const splits = RUNTIME.canary[model];
  if (splits && splits.length > 1 && out.length > 1) {
    const total = splits.reduce((a, s) => a + s.weight, 0);
    let r = Math.random() * total, chosen = splits[0].provider;
    for (const s of splits) { r -= s.weight; if (r <= 0) { chosen = s.provider; break; } }
    out.sort((a, b) => (b.key.provider === chosen) - (a.key.provider === chosen));
  }
  return out;
}

async function waitForCandidate(model, task, timeout, opts = {}) {
  const alias = ALIASES[model];
  const target = model === 'paid' ? null : (alias === undefined ? model : alias);
  const tier = model === 'paid' ? 'paid' : 'free';
  const deadline = Date.now() + Math.min(timeout, 10000);
  const caps = Array.isArray(opts.caps) ? opts.caps : [];
  const localOnly = !!opts.localOnly || RUNTIME.gov.offline;
  const localProviders = RUNTIME.privacy.localOnlyProviders || [];
  for (;;) {
    const ready = candidatesFor(model, task, opts);
    if (ready.length) return ready;
    const now = Date.now();
    const possible = state.keys.some((k) => {
      if (k.tier !== tier) return false;
      const p = resolveProvider(k);
      if (!p || !keyUsable(k, p, now, true)) return false;
      if (localOnly && !localProviders.includes(k.provider)) return false;
      if (caps.length && !caps.every((cap) => {
        const supported = RUNTIME.caps[cap];
        return !Array.isArray(supported) || supported.includes(k.provider) || supported.includes('*');
      })) return false;
      return !target || !p.models.length || p.models.includes(target);
    });
    if (!possible || now >= deadline) return [];
    await sleep(50 + jitter(50));
  }
}

async function callUpstream(c, body, stream) {
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + c.key.key };
  if (c.provider.baseUrl.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = PUBLIC_URL;
    headers['X-Title'] = 'Logic Router';
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CFG.upstreamTimeout);
  let ttftTimer = null, ttftHit = false;
  if (CFG.ttftTimeout) ttftTimer = setTimeout(() => { ttftHit = true; controller.abort(); }, CFG.ttftTimeout);
  try {
    const res = await fetch(c.provider.baseUrl + '/chat/completions', {
      method: 'POST', headers, signal: controller.signal,
      body: JSON.stringify({ ...body, model: c.model, ...(stream ? { stream: true } : {}) }),
    });
    if (ttftTimer) clearTimeout(ttftTimer);
    return { res, controller, clear: () => clearTimeout(timer) };
  } catch (e) {
    clearTimeout(timer);
    if (ttftTimer) clearTimeout(ttftTimer);
    if (ttftHit && e && typeof e === 'object') e.ttft = true;
    throw e;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function json(res, code, data) {
  const buf = Buffer.from(JSON.stringify(data));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' });
  res.end(buf);
}
function text(res, code, body, type) {
  const buf = Buffer.from(body);
  res.writeHead(code, { 'content-type': type || 'text/plain; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' });
  res.end(buf);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, tooLarge = false; const chunks = [];
    req.on('data', (c) => {
      if (tooLarge) return; // keep draining so we can answer 413 cleanly
      size += c.length;
      if (size > limit) {
        tooLarge = true;
        reject(Object.assign(new Error('body too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (e) => { if (!tooLarge) reject(e); });
  });
}
function tokenOf(req) {
  const a = req.headers.authorization;
  if (a) return a.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-api-key'] || '').trim();
}
function authOf(req) {
  const t = tokenOf(req);
  if (!t) return null;
  if (t.startsWith('sess.')) {
    const p = verifySession(t);
    if (!p) return null;
    if (p.admin) return { admin: true, id: 'admin', user: null, session: true };
    const u = state.users.find((x) => x.id === p.sub && x.enabled !== false);
    return u ? { admin: false, id: u.id, user: u, session: true } : null;
  }
  if (t === state.token) return { admin: true, id: 'admin', user: null };
  if (t === state.masterKey) return { admin: true, id: 'admin', user: null, master: true };
  const u = state.users.find((x) => x.token === t && x.enabled !== false);
  return u ? { admin: false, id: u.id, user: u } : null;
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, salt, hash) {
  try {
    const got = crypto.scryptSync(String(password), salt, 32);
    const want = Buffer.from(String(hash), 'hex');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
}
function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', state.token).update(body).digest('base64url');
  return 'sess.' + body + '.' + sig;
}
function verifySession(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== 'sess') return null;
  const body = parts[1], sig = parts[2];
  const want = crypto.createHmac('sha256', state.token).update(body).digest('base64url');
  try {
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p && p.exp > Date.now() ? p : null;
  } catch { return null; }
}
const loginAttempts = new Map();
function loginLimited(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.reset) { loginAttempts.set(ip, { count: 1, reset: now + 300000 }); return false; }
  rec.count++;
  return rec.count > 10;
}
function quotaCheck(auth) {
  if (auth.admin) return null;
  const u = auth.user, r = u.counters;
  const now = Date.now();
  const minStamp = Math.floor(now / 60000), dayStamp = new Date(now).toISOString().slice(0, 10);
  if (r.minStamp !== minStamp) { r.minStamp = minStamp; r.min = 0; }
  if (r.dayStamp !== dayStamp) { r.dayStamp = dayStamp; r.day = 0; }
  const rpm = Math.max(1, Number(u.rpmLimit) || 60), rpd = Math.max(1, Number(u.rpdLimit) || 2000);
  if (r.min >= rpm) return { retry: 60, type: 'user_rpm_exceeded' };
  if (r.day >= rpd) return { retry: Math.max(60, 86400 - Math.floor((now % 86400000) / 1000)), type: 'user_rpd_exceeded' };
  r.min++; r.day++;
  if (r.day === Math.floor(rpd * 0.8)) addAlert('quota-warning', 'User ' + (u.name || u.id) + ' reached 80% of daily request quota', u.id);
  return null;
}
function keyView(k, admin) {
  return {
    id: k.id, ownerId: k.ownerId || 'admin', tier: k.tier || 'free', provider: k.provider,
    label: k.label || '', enabled: k.enabled,
    baseUrl: k.provider === 'custom' ? (k.baseUrl || k.label || null) : null,
    models: k.provider === 'custom' ? (k.models || []) : null,
    masked: String(k.key).slice(0, 4) + '…' + String(k.key).slice(-4),
    rpm: k.requests.min, rpd: k.requests.day, rpmLimit: k.rpmLimit || null, rpdLimit: k.rpdLimit || null,
    tpm: k.requests.tokenMin, tpmLimit: k.tpmLimit || null, fails: k.fails,
    cooling: Math.max(0, Math.max(k.cooldownUntil, k.cb ? k.cb.openUntil : 0) - Date.now()),
    breaker: k.cb ? k.cb.state : 'closed', backup: !!k.backup, latency: k.latency || 0, lastError: k.lastError || null,
  };
}
function userView(u, includeToken) {
  const out = { id: u.id, name: u.name, rpmLimit: u.rpmLimit, rpdLimit: u.rpdLimit, enabled: u.enabled !== false, created: u.created, usedMin: u.counters.min || 0, usedDay: u.counters.day || 0, keys: state.keys.filter((k) => k.ownerId === u.id).length, password: !!u.passHash };
  if (includeToken) out.token = u.token;
  return out;
}
const UI_FILE = path.join(ROOT, 'public', 'index.html');
// Read static assets once at startup; never touch the disk on the hot path.
let UI_HTML = Buffer.from('UI file missing');
let MANIFEST = Buffer.from('not found');
let LOGO = Buffer.from('not found');
try { UI_HTML = fs.readFileSync(UI_FILE); } catch {}
try { MANIFEST = fs.readFileSync(path.join(ROOT, 'public', 'manifest.webmanifest')); } catch {}
try { LOGO = fs.readFileSync(path.join(ROOT, 'public', 'logo.svg')); } catch {}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const startedAt = Date.now();
let ridCounter = 0;
const server = http.createServer(async (req, res) => {
  // CORS: the UI may be served from a different origin (GitHub Pages / custom domain).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Request-Id');
  res.setHeader('Access-Control-Expose-Headers', 'x-request-id, x-logic-router-task, x-logic-router-provider');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    res.writeHead(204); return res.end();
  }
  // Fast liveness path: no URL parse, no auth, no JSON helper, no disk or memory sampling.
  if (req.url === '/health' && req.method === 'GET') {
    const body = Buffer.from('{"ok":true,"pid":' + process.pid + ',"inflight":' + inflight + ',"queue":' + waiters.length + ',"limit":' + effectiveLimit() + ',"cache":' + cache.size + '}');
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' });
    return res.end(body);
  }
  const url = new URL(req.url, 'http://' + HOST);
  const p = url.pathname;
  const rid = String(req.headers['x-request-id'] || '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64) || (Date.now().toString(36) + '-' + (ridCounter++).toString(36));
  res.setHeader('x-request-id', rid);
  try {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': UI_HTML.length, 'cache-control': 'public, max-age=60' });
      return res.end(UI_HTML);
    }
    if (p === '/manifest.webmanifest') {
      res.writeHead(200, { 'content-type': 'application/manifest+json', 'content-length': MANIFEST.length, 'cache-control': 'public, max-age=3600' });
      return res.end(MANIFEST);
    }
    if (p === '/logo.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'content-length': LOGO.length, 'cache-control': 'public, max-age=86400' });
      return res.end(LOGO);
    }
    if (p === '/metrics' && req.method === 'GET') {
      if (!METRICS_PUBLIC) {
        const a = authOf(req);
        if (!a || !a.admin) return json(res, 401, { error: 'unauthorized' });
      }
      return text(res, 200, prometheusText(), 'text/plain; version=0.0.4; charset=utf-8');
    }
    if (p === '/status' && req.method === 'GET') {
      return text(res, 200, statusHtml(authOf(req)), 'text/html; charset=utf-8');
    }

    if (p === '/api/auth/login' && req.method === 'POST') {
      const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
      if (loginLimited(ip)) return json(res, 429, { error: 'too many attempts, try again in a few minutes' });
      let b; try { b = JSON.parse(await readBody(req, 4096)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
      const username = String(b.username || '').trim().slice(0, 80);
      const password = String(b.password || '');
      if (!username || !password) return json(res, 400, { error: 'username and password required' });
      let identity = null;
      if (username.toLowerCase() === 'admin') {
        if (process.env.ADMIN_PASSWORD) {
          const a = Buffer.from(password), c = Buffer.from(process.env.ADMIN_PASSWORD);
          if (a.length === c.length && crypto.timingSafeEqual(a, c)) identity = { admin: true, id: 'admin', name: 'admin' };
        } else if (state.adminPass && verifyPassword(password, state.adminPass.salt, state.adminPass.hash)) {
          identity = { admin: true, id: 'admin', name: 'admin' };
        }
      } else {
        const u = state.users.find((x) => x.name.toLowerCase() === username.toLowerCase() && x.enabled !== false);
        if (u && u.passHash && verifyPassword(password, u.passSalt, u.passHash)) identity = { admin: false, id: u.id, name: u.name };
      }
      if (!identity) {
        addLog({ kind: 'login-failed', name: username, ownerId: username });
        return json(res, 401, { error: 'invalid username or password' });
      }
      loginAttempts.delete(ip);
      const token = signSession({ sub: identity.id, admin: identity.admin, name: identity.name, exp: Date.now() + 12 * 3600 * 1000 });
      addLog({ kind: 'login', name: identity.name, ownerId: identity.id });
      return json(res, 200, { ok: true, token, identity: { id: identity.id, admin: identity.admin, name: identity.name } });
    }

    if (p.startsWith('/api/')) {
      const auth = authOf(req);
      if (!auth) return json(res, 401, { error: 'unauthorized' });
      const mine = (k) => auth.admin || k.ownerId === auth.id;
      if (p === '/api/status' && req.method === 'GET') {
        return json(res, 200, {
          endpoint: `${PUBLIC_URL}/v1`,
          identity: { id: auth.id, admin: auth.admin, name: auth.admin ? 'admin' : auth.user.name },
          apiToken: auth.admin ? state.token : auth.user.token,
          passwordLogin: auth.admin ? !!(process.env.ADMIN_PASSWORD || state.adminPass) : undefined,
          quota: auth.admin ? null : { rpmLimit: auth.user.rpmLimit, rpdLimit: auth.user.rpdLimit, usedMin: auth.user.counters.min, usedDay: auth.user.counters.day },
          keys: state.keys.filter(mine).map((k) => keyView(k, auth.admin)),
          users: auth.admin ? state.users.map((u) => userView(u, true)) : undefined,
          log: state.log.filter((l) => auth.admin || (!!l.ownerId && l.ownerId === auth.id)).slice(0, 40),
          system: auth.admin ? sysLog.slice(0, 30) : undefined,
          routing: auth.admin ? state.routing : undefined,
          backups: auth.admin ? state.backups.map((b) => ({ id: b.id, t: b.t, reason: b.reason })) : undefined,
          modelRules: Object.keys(state.models).length,
          alerts: auth.admin ? state.alerts.slice(0, 20) : state.alerts.filter((a) => a.ownerId === auth.id).slice(0, 20),
          load: { inflight, queue: waiters.length, limit: effectiveLimit(), shed: metrics.shed, queueTimeouts: metrics.queueTimeouts },
          catalog: Object.fromEntries(Object.entries(PROVIDERS).map(([id, v]) => [id, { name: v.name, rpm: v.rpm || null, rpd: v.rpd || null, models: v.models, keyHint: v.keyHint }])),
          runtime: auth.admin ? {
            configFile: CONFIG_FILE, exists: RUNTIME.exists, errors: RUNTIME.errors, warnings: RUNTIME.warnings,
            loadedAt: RUNTIME.loadedAt, governance: RUNTIME.gov, canary: RUNTIME.canary,
            capabilities: RUNTIME.caps, privacy: RUNTIME.privacy, context: RUNTIME.context,
            security: RUNTIME.security, otel: { enabled: otel.enabled(), endpoint: RUNTIME.otel.endpoint || '' },
            pricing: PRICING ? { version: PRICING.version, updated: PRICING.updated, providers: Object.keys(PRICING.providers || {}).length } : null,
            spendToday: paidSpendToday(), dlq: DLQ.list(1).length, prompts: Object.keys(state.prompts || {}).length,
          } : undefined,
        });
      }
      if (p === '/api/master-key' && req.method === 'GET') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return json(res, 200, { key: state.masterKey, envLocked: !!process.env.MASTER_API_KEY });
      }
      if (p === '/api/master-key/rotate' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        if (process.env.MASTER_API_KEY) return json(res, 400, { error: 'master key is managed by the MASTER_API_KEY environment variable' });
        state.masterKey = crypto.randomBytes(24).toString('base64url');
        persistNow();
        addLog({ kind: 'master-key-rotated', name: 'admin', id: 'admin' });
        return json(res, 200, { ok: true, key: state.masterKey, envLocked: !!process.env.MASTER_API_KEY });
      }
      if (p === '/api/admin/password' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        if (process.env.ADMIN_PASSWORD) return json(res, 400, { error: 'password is managed by the ADMIN_PASSWORD environment variable' });
        let b; try { b = JSON.parse(await readBody(req, 4096)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        const pw = String(b.password || '');
        if (pw.length < 8) return json(res, 400, { error: 'password must be at least 8 characters' });
        state.adminPass = hashPassword(pw);
        persistNow();
        addLog({ kind: 'admin-password-set', name: 'admin', id: 'admin' });
        return json(res, 200, { ok: true });
      }
      if (p === '/api/admin/password' && req.method === 'DELETE') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        state.adminPass = null;
        persistNow();
        addLog({ kind: 'admin-password-cleared', name: 'admin', id: 'admin' });
        return json(res, 200, { ok: true });
      }
      if (p === '/api/metrics' && req.method === 'GET') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return json(res, 200, {
          uptime: Math.floor((Date.now() - metrics.started) / 1000),
          requests: metrics.requests, ok: metrics.ok, failed: metrics.failed, shed: metrics.shed,
          queueTimeouts: metrics.queueTimeouts, upstreamTimeouts: metrics.upstreamTimeouts,
          retries: metrics.retries, failovers: metrics.failovers, inflight, queue: waiters.length, limit: effectiveLimit(),
          latency: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
          providers: metrics.providers, cache: cacheSnapshot(), usageToday: state.usage.days[today()] || null,
          system: sysLog.slice(0, 30),
        });
      }
      if (p === '/api/explain' && (req.method === 'GET' || req.method === 'POST')) {
        let model = 'auto', messages = [], caps = [];
        if (req.method === 'POST') {
          let b; try { b = JSON.parse(await readBody(req, 65536)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
          model = typeof b.model === 'string' ? b.model : 'auto';
          messages = Array.isArray(b.messages) ? b.messages : (b.q ? [{ role: 'user', content: String(b.q) }] : []);
          caps = Array.isArray(b.capabilities) ? b.capabilities.map(String).slice(0, 8) : [];
        } else {
          model = url.searchParams.get('model') || 'auto';
          const q = url.searchParams.get('q');
          if (q) messages = [{ role: 'user', content: q }];
          caps = String(url.searchParams.get('capabilities') || '').split(',').filter(Boolean).slice(0, 8);
        }
        const task = model === 'auto' ? taskOf(messages) : null;
        const candidates = candidatesFor(model, task, { caps });
        const rows = candidates.slice(0, 12).map((c) => ({
          provider: c.provider.name, providerId: c.key.provider, key: c.key.id, model: c.model,
          score: Math.round(routingScore(c, model, task) * 100) / 100,
          latency: c.key.latency || 0, fails: c.key.fails || 0, breaker: c.key.cb ? c.key.cb.state : 'closed',
          tier: c.key.tier, backup: !!c.key.backup,
          remainingRpd: c.provider.rpd ? Math.max(0, c.provider.rpd - c.key.requests.day) : null,
        }));
        return json(res, 200, {
          dryRun: true, model, task, messages: messages.length,
          strategy: state.routing.strategy, chain: state.routing.chain,
          canary: RUNTIME.canary[model] || null, requiredCapabilities: caps,
          candidates: rows, chosen: rows[0] || null, note: 'no upstream request was made',
        });
      }
      if (p === '/api/dlq' && req.method === 'GET') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return json(res, 200, { file: DLQ.file, entries: DLQ.list(Number(url.searchParams.get('limit')) || 50) });
      }
      if (p === '/api/errors' && req.method === 'GET') {
        const days = Object.entries(state.usage.days || {}).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 7);
        const byProvider = {};
        for (const [, d] of days) {
          for (const [prov, kinds] of Object.entries(d.errors || {})) {
            const bucket = byProvider[prov] || (byProvider[prov] = {});
            for (const [kind, n] of Object.entries(kinds)) bucket[kind] = (bucket[kind] || 0) + n;
          }
        }
        return json(res, 200, {
          window: '7d',
          days: days.map(([day, d]) => ({ day, requests: d.requests || 0, fail: d.fail || 0, errors: d.errors || {}, tasks: d.tasks || {} })),
          byProvider,
        });
      }
      if (p === '/api/prompts' && req.method === 'GET') {
        return json(res, 200, { prompts: state.prompts || {} });
      }
      if (p === '/api/prompts' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        let b; try { b = JSON.parse(await readBody(req, 65536)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        const name = String(b.name || '').replace(/^@/, '').trim().slice(0, 60);
        const template = String(b.template || '').slice(0, 20000);
        if (!/^[\w.-]+$/.test(name)) return json(res, 400, { error: 'name must be letters, numbers, dot, dash or underscore' });
        if (!template.trim()) return json(res, 400, { error: 'template required' });
        if (!state.prompts) state.prompts = {};
        if (!state.prompts[name] && Object.keys(state.prompts).length >= 200) return json(res, 400, { error: 'prompt limit reached' });
        state.prompts[name] = { template, updated: new Date().toISOString() };
        persistNow();
        return json(res, 200, { ok: true, name, prompt: state.prompts[name] });
      }
      const pm = p.match(/^\/api\/prompts\/([\w.-]+)$/);
      if (pm) {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        const entry = state.prompts && state.prompts[pm[1]];
        if (req.method === 'GET') return entry ? json(res, 200, { name: pm[1], ...entry }) : json(res, 404, { error: 'not found' });
        if (req.method === 'DELETE') {
          if (!entry) return json(res, 404, { error: 'not found' });
          delete state.prompts[pm[1]]; persistNow();
          return json(res, 200, { ok: true });
        }
      }
      if (p === '/api/pricing' && req.method === 'GET') {
        return json(res, 200, { registry: PRICING, effective: USAGE_RATES, paid: { in: PAID_RATE_IN, out: PAID_RATE_OUT } });
      }
      const dm = p.match(/^\/api\/dlq\/([a-z0-9-]+)$/);
      if (dm) {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        if (req.method === 'GET') { const e = DLQ.get(dm[1]); return e ? json(res, 200, e) : json(res, 404, { error: 'not found' }); }
        if (req.method === 'DELETE') return DLQ.remove(dm[1]) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'not found' });
      }
      if (p === '/api/config/file' && req.method === 'GET') {
        return json(res, 200, { file: CONFIG_FILE, exists: RUNTIME.exists, errors: RUNTIME.errors, warnings: RUNTIME.warnings, loadedAt: RUNTIME.loadedAt, config: RUNTIME.config });
      }
      if (p === '/api/config/file' && req.method === 'PATCH') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        let b; try { b = JSON.parse(await readBody(req, 65536)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'object required' });
        const merged = { ...RUNTIME.config };
        for (const [k, v] of Object.entries(b)) merged[k] = (v && typeof v === 'object' && !Array.isArray(v)) ? { ...(merged[k] || {}), ...v } : v;
        try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), { mode: 0o600 }); }
        catch (e) { return json(res, 500, { error: 'cannot write config: ' + e.message }); }
        const loaded = runtimeCfg.load(CONFIG_FILE);
        applyRuntimeConfig(loaded);
        slog('config-updated', Object.keys(b).join(','));
        return json(res, 200, { ok: true, errors: loaded.errors, warnings: loaded.warnings, config: loaded.config });
      }
      if (p === '/api/cache' && req.method === 'GET') return json(res, 200, cacheSnapshot());
      if (p === '/api/cache/clear' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        let ns = url.searchParams.get('namespace') || '';
        if (!ns) {
          try { const raw = await readBody(req, 4096); if (raw) ns = String(JSON.parse(raw).namespace || ''); } catch {}
        }
        ns = ns.slice(0, 60).replace(/[^A-Za-z0-9._-]/g, '');
        if (ns) {
          let n = 0;
          for (const [key, entry] of cache) {
            if ((entry.namespace || 'default') === ns) { cache.delete(key); cacheStats.bytes -= entry.size; n++; }
          }
          slog('cache-cleared', 'namespace ' + ns + ' (' + n + ' entries)');
          return json(res, 200, { ok: true, namespace: ns, entries: n });
        }
        cache.clear(); cacheStats.bytes = 0; cacheStats.stored = 0; cacheStats.hits = 0; cacheStats.misses = 0; cacheStats.savedTokens = 0;
        slog('cache-cleared', 'manual');
        return json(res, 200, { ok: true, namespace: null, entries: 'all' });
      }
      if (p === '/api/usage' && req.method === 'GET') {
        const store = auth.admin ? state.usage : userUsage(auth.id);
        const days = Object.entries(store.days).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 30).map(([day, v]) => ({ day, ...v }));
        const totals = days.reduce((a, d) => { for (const k of ['requests', 'ok', 'fail', 'tokensIn', 'tokensOut', 'estSaved', 'cached']) a[k] += d[k] || 0; return a; }, { requests: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, estSaved: 0, cached: 0 });
        return json(res, 200, {
          scope: auth.id, days, providers: store.providers, totals,
          quota: auth.admin ? null : { rpmLimit: auth.user.rpmLimit, rpdLimit: auth.user.rpdLimit, usedMin: auth.user.counters.min, usedDay: auth.user.counters.day },
          users: auth.admin ? state.users.map((u) => ({ id: u.id, name: u.name, paid: userUsage(u.id).paid, usedDay: u.counters.day })) : undefined,
          note: 'estSaved uses approximate list-price rates, not billed amounts.',
        });
      }
      if (p === '/api/billing' && req.method === 'GET') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return json(res, 200, {
          rates: { in: PAID_RATE_IN, out: PAID_RATE_OUT, unit: 'USD per 1M tokens (estimate)' },
          users: state.users.map((u) => ({ id: u.id, name: u.name, ...userUsage(u.id).paid })),
          invalidPaidKeys: state.keys.filter((k) => k.tier === 'paid' && k.expired).map((k) => ({ id: k.id, provider: k.provider, ownerId: k.ownerId })),
          total: state.users.reduce((a, u) => { const p = userUsage(u.id).paid; a.requests += p.requests; a.tokensIn += p.tokensIn; a.tokensOut += p.tokensOut; a.estCost += p.estCost; return a; }, { requests: 0, tokensIn: 0, tokensOut: 0, estCost: 0 }),
        });
      }
      if (p === '/api/config' && req.method === 'GET') {
        return json(res, 200, { cacheEnabled: CACHE_ENABLED, cacheTtl: CACHE_TTL, cacheMax: CACHE_MAX, maxInflight: CFG.maxInflight, maxQueue: CFG.maxQueue, keyInflight: CFG.keyInflight, retries: CFG.retries, breakerThreshold: CFG.breakerThreshold, upstreamTimeout: CFG.upstreamTimeout });
      }
      if (p === '/api/config' && req.method === 'PATCH') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        let b;
        try { b = JSON.parse(await readBody(req, 65536)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'object required' });
        const num = (v, fallback, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback; };
        if (typeof b.cacheEnabled === 'boolean') CACHE_ENABLED = b.cacheEnabled;
        if (b.cacheTtl != null) CACHE_TTL = num(b.cacheTtl, CACHE_TTL, 1000, 86400000);
        if (b.cacheMax != null) CACHE_MAX = num(b.cacheMax, CACHE_MAX, 1, 20000);
        if (b.maxInflight != null) CFG.maxInflight = num(b.maxInflight, CFG.maxInflight, 4, 512);
        if (b.keyInflight != null) CFG.keyInflight = num(b.keyInflight, CFG.keyInflight, 1, 64);
        if (b.retries != null) CFG.retries = num(b.retries, CFG.retries, 0, 3);
        if (b.breakerThreshold != null) CFG.breakerThreshold = num(b.breakerThreshold, CFG.breakerThreshold, 1, 20);
        dynamicLimit = Math.min(dynamicLimit, CFG.maxInflight);
        slog('config-updated', JSON.stringify(b));
        return json(res, 200, { ok: true });
      }
      if (p === '/api/alerts' && req.method === 'GET') {
        return json(res, 200, { alerts: auth.admin ? state.alerts : state.alerts.filter((a) => a.ownerId === auth.id || a.ownerId === 'admin') });
      }
      if (p === '/api/routing' && req.method === 'GET') return json(res, 200, state.routing);
      if (p === '/api/routing' && req.method === 'PATCH') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        const b = JSON.parse(await readBody(req, 65536));
        if (['auto', 'health', 'latency', 'round-robin'].includes(b.strategy)) state.routing.strategy = b.strategy;
        if (Array.isArray(b.chain)) state.routing.chain = b.chain.filter((x) => typeof x === 'string').slice(0, 40);
        persistNow(); return json(res, 200, state.routing);
      }
      if (p === '/api/models' && req.method === 'GET') return json(res, 200, { models: state.models, aliases: ALIASES });
      if (p === '/api/models' && req.method === 'PATCH') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        const b = JSON.parse(await readBody(req, 65536));
        if (!b || typeof b.model !== 'string') return json(res, 400, { error: 'model required' });
        const id = b.model.slice(0, 120);
        const cfg = state.models[id] || { enabled: true, weight: 1, preferred: [], capabilities: [] };
        if (typeof b.enabled === 'boolean') cfg.enabled = b.enabled;
        if (Array.isArray(b.preferred)) cfg.preferred = b.preferred.filter((x) => typeof x === 'string').slice(0, 20);
        if (Array.isArray(b.capabilities)) cfg.capabilities = b.capabilities.filter((x) => typeof x === 'string').slice(0, 20);
        if (b.weight != null) cfg.weight = Math.max(0, Math.min(100, Number(b.weight) || 1));
        state.models[id] = cfg; persistNow(); return json(res, 200, { ok: true, model: id, config: cfg });
      }
      if (p === '/api/backup' && req.method === 'GET') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return json(res, 200, { backups: state.backups.map((b) => ({ id: b.id, t: b.t, reason: b.reason, size: b.size })) });
      }
      if (p === '/api/backup' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        const id = createBackup('manual');
        return id ? json(res, 200, { ok: true, id }) : json(res, 500, { error: 'backup failed' });
      }
      const bm = p.match(/^\/api\/backup\/([a-z0-9-]+)\/restore$/);
      if (bm && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return restoreBackup(bm[1]) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'backup not found' });
      }
      if (p === '/api/users' && req.method === 'GET') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        return json(res, 200, { users: state.users.map((u) => userView(u, true)) });
      }
      if (p === '/api/users' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        let b; try { b = JSON.parse(await readBody(req, 65536)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        const name = String(b.name || '').trim().slice(0, 40);
        if (!name) return json(res, 400, { error: 'name required' });
        if (state.users.length >= 200) return json(res, 400, { error: 'user limit reached' });
        const num = (v, f, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : f; };
        const u = { id: crypto.randomUUID().slice(0, 8), name, token: crypto.randomBytes(18).toString('base64url'), rpmLimit: num(b.rpmLimit, 60, 1, 10000), rpdLimit: num(b.rpdLimit, 2000, 1, 1000000), enabled: true, created: new Date().toISOString(), counters: freshUserCounters() };
        const pw = String(b.password || '');
        if (pw) {
          if (pw.length < 8) return json(res, 400, { error: 'password must be at least 8 characters' });
          const ph = hashPassword(pw.slice(0, 128)); u.passSalt = ph.salt; u.passHash = ph.hash;
        }
        state.users.push(u); persistNow(); addLog({ kind: 'user-added', name: u.name, id: u.id });
        return json(res, 200, { ok: true, user: userView(u, true) });
      }
      const um = p.match(/^\/api\/users\/([a-z0-9-]+)(\/token)?$/);
      if (um) {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        const u = state.users.find((x) => x.id === um[1]);
        if (!u) return json(res, 404, { error: 'not found' });
        if (req.method === 'DELETE') {
          state.users = state.users.filter((x) => x !== u);
          state.keys = state.keys.filter((k) => k.ownerId !== u.id);
          delete state.usage.users[u.id];
          persistNow(); return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && um[2]) {
          u.token = crypto.randomBytes(18).toString('base64url');
          persistNow(); return json(res, 200, { ok: true, token: u.token });
        }
        if (req.method === 'PATCH') {
          const b = JSON.parse(await readBody(req, 65536));
          const num = (v, f, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : f; };
          if (b.rpmLimit != null) u.rpmLimit = num(b.rpmLimit, u.rpmLimit, 1, 10000);
          if (b.rpdLimit != null) u.rpdLimit = num(b.rpdLimit, u.rpdLimit, 1, 1000000);
          if (typeof b.enabled === 'boolean') u.enabled = b.enabled;
          if (b.name) u.name = String(b.name).trim().slice(0, 40) || u.name;
          persistNow(); return json(res, 200, { ok: true, user: userView(u, true) });
        }
      }
      const upm = p.match(/^\/api\/users\/([a-z0-9-]+)\/password$/);
      if (upm) {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        const u = state.users.find((x) => x.id === upm[1]);
        if (!u) return json(res, 404, { error: 'not found' });
        if (req.method === 'POST') {
          let b; try { b = JSON.parse(await readBody(req, 4096)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
          const pw = String(b.password || '');
          if (pw.length < 8) return json(res, 400, { error: 'password must be at least 8 characters' });
          const ph = hashPassword(pw.slice(0, 128)); u.passSalt = ph.salt; u.passHash = ph.hash;
          persistNow(); addLog({ kind: 'user-password-set', name: u.name, id: u.id });
          return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          u.passSalt = undefined; u.passHash = undefined; persistNow();
          return json(res, 200, { ok: true });
        }
      }
      if (p === '/api/keys' && req.method === 'POST') {
        let b; try { b = JSON.parse(await readBody(req, 65536)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        if (!b || typeof b !== 'object') return json(res, 400, { error: 'object required' });
        const provider = String(b.provider || '');
        if (!PROVIDERS[provider] && provider !== 'custom') return json(res, 400, { error: 'unknown provider' });
        if (!b.key || typeof b.key !== 'string' || b.key.length > 4096) return json(res, 400, { error: 'valid key required' });
        if (state.keys.length >= 1000) return json(res, 400, { error: 'key limit reached' });
        const tier = auth.admin && b.tier === 'paid' ? 'paid' : 'free';
        const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined; };
        let label = String(b.label || '').trim().slice(0, 120);
        let baseUrl, models;
        if (provider === 'custom') {
          const raw = String(b.baseUrl || b.label || '').trim();
          if (!raw) return json(res, 400, { error: 'base URL required for custom provider' });
          const normalized = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
          let u; try { u = new URL(normalized); } catch { return json(res, 400, { error: 'invalid base URL' }); }
          if (u.protocol !== 'http:' && u.protocol !== 'https:') return json(res, 400, { error: 'base URL must be http(s)' });
          baseUrl = u.toString().replace(/\/+$/, '');
          const model = String(b.model || b.customModel || '').trim().slice(0, 120);
          models = model ? [model] : [];
          if (!label) label = (u.host + u.pathname).replace(/\/+$/, '');
        }
        const k = {
          id: crypto.randomUUID().slice(0, 8), ownerId: auth.admin ? (b.ownerId || 'admin') : auth.id, tier, provider,
          key: b.key.trim(), label, baseUrl, models, enabled: true,
          backup: auth.admin && b.backup === true, latency: 0, cooldownUntil: 0, fails: 0,
          rpmLimit: auth.admin ? num(b.rpmLimit) : undefined, rphLimit: auth.admin ? num(b.rphLimit) : undefined,
          rpdLimit: auth.admin ? num(b.rpdLimit) : undefined, tpmLimit: auth.admin ? num(b.tpmLimit) : undefined,
          requests: freshCounters(), cb: freshBreaker(), lastError: null, inflight: 0,
        };
        state.keys.push(k); persistNow(); addLog({ kind: 'key-added', provider: k.provider, id: k.id, ownerId: k.ownerId });
        return json(res, 200, { ok: true, id: k.id });
      }
      const km = p.match(/^\/api\/keys\/([a-z0-9-]+)$/);
      if (km) {
        const k = state.keys.find((x) => x.id === km[1]);
        if (!k || !mine(k)) return json(res, 404, { error: 'not found' });
        if (req.method === 'DELETE') { state.keys = state.keys.filter((x) => x !== k); persistNow(); return json(res, 200, { ok: true }); }
        if (req.method === 'PATCH') {
          const b = JSON.parse(await readBody(req, 65536));
          if (typeof b.enabled === 'boolean') k.enabled = b.enabled;
          if (typeof b.backup === 'boolean' && auth.admin) k.backup = b.backup;
          if (auth.admin && k.provider === 'custom') {
            if (typeof b.baseUrl === 'string' && b.baseUrl.trim()) {
              const raw = b.baseUrl.trim();
              const normalized = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
              try { const u = new URL(normalized); k.baseUrl = u.toString().replace(/\/+$/, ''); } catch { return json(res, 400, { error: 'invalid base URL' }); }
            }
            if (typeof b.model === 'string') k.models = b.model.trim() ? [b.model.trim().slice(0, 120)] : [];
          }
          if (auth.admin) {
            for (const field of ['rpmLimit', 'rphLimit', 'rpdLimit', 'tpmLimit']) {
              if (b[field] != null) k[field] = Math.max(1, Math.floor(Number(b[field]) || 1));
              if (b[field] === null) delete k[field];
            }
          }
          if (b.cooldownUntil === 0) { k.cooldownUntil = 0; k.cb = freshBreaker(); }
          persistNow(); return json(res, 200, { ok: true });
        }
      }
      if (p === '/api/token' && req.method === 'POST') {
        if (!auth.admin) return json(res, 403, { error: 'admin only' });
        state.token = crypto.randomBytes(18).toString('base64url');
        persistNow(); return json(res, 200, { ok: true, token: state.token });
      }
      return json(res, 404, { error: 'not found' });
    }

    if (p.startsWith('/v1/')) {
      const auth = authOf(req);
      if (!auth) return json(res, 401, { error: { message: 'unauthorized', type: 'auth_error' } });
      if (p === '/v1/models' && req.method === 'GET') {
        const ids = auth.admin ? new Set(['auto', 'paid']) : new Set(['auto', 'paid']);
        if (auth.admin) {
          for (const k of state.keys) { const pr = resolveProvider(k); if (pr) pr.models.forEach((m) => ids.add(m)); }
          Object.keys(ALIASES).forEach((id) => ids.add(id));
        }
        return json(res, 200, {
          object: 'list',
          data: [...ids].map((id) => {
            const cfg = state.models[id] || {};
            return {
              id, object: 'model', owned_by: 'logic-router',
              enabled: cfg.enabled !== false,
              capabilities: cfg.capabilities || undefined,
              preferred: cfg.preferred || undefined,
              description: id === 'paid' ? 'owner-paid route, usage logged' : id === 'auto' ? 'smart free pool' : undefined,
            };
          }),
        });
      }

      if (p === '/v1/embeddings' && req.method === 'POST') {
        let body;
        try { body = JSON.parse(await readBody(req, CFG.bodyLimit)); }
        catch (e) { return json(res, e.code === 'TOO_LARGE' ? 413 : 400, { error: { message: 'invalid JSON' } }); }
        if (!body || body.input == null) return json(res, 400, { error: { message: 'input is required' } });
        const requested = typeof body.model === 'string' ? body.model : 'auto';
        if (!auth.admin && requested !== 'auto') return json(res, 403, { error: { message: 'only auto is available for embeddings', type: 'model_forbidden' } });
        const q = quotaCheck(auth);
        if (q) { res.setHeader('Retry-After', String(q.retry)); return json(res, 429, { error: { message: 'quota exceeded', type: q.type } }); }
        const candidates = await waitForCandidate(requested, 'general', CFG.queueTimeout, {});
        if (!candidates.length) return json(res, 503, { error: { message: 'no available provider/key for embeddings', type: 'no_provider' } });
        const errors = [];
        for (const c of candidates.slice(0, 5)) {
          c.key.inflight++;
          try {
            const r = await fetch(c.provider.baseUrl + '/embeddings', {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.key.key },
              body: JSON.stringify({ model: requested === 'auto' ? c.model : requested, input: body.input, ...(body.encoding_format ? { encoding_format: body.encoding_format } : {}), ...(body.dimensions ? { dimensions: body.dimensions } : {}) }),
              signal: AbortSignal.timeout(CFG.upstreamTimeout),
            });
            if (!r.ok) {
              errors.push(c.provider.name + ' HTTP ' + r.status + ': ' + (await r.text().catch(() => '')).slice(0, 120));
              breakerFailure(c.key, r.status === 429 || r.status >= 500 ? parseRetryAfter(r) : 5000);
              continue;
            }
            const out = await r.json();
            breakerSuccess(c.key);
            res.setHeader('X-Logic-Provider', c.provider.name);
            return json(res, 200, out);
          } catch (e) {
            errors.push(c.provider.name + ': ' + e.message);
            breakerFailure(c.key, 3000);
          } finally { c.key.inflight--; }
        }
        return json(res, 502, { error: { message: 'all providers failed for embeddings', type: 'upstream_error', details: errors } });
      }

      if (p === '/v1/chat/completions' && req.method === 'POST') {
        let body;
        try { body = JSON.parse(await readBody(req, CFG.bodyLimit)); }
        catch (e) { return json(res, e.code === 'TOO_LARGE' ? 413 : 400, { error: { message: e.code === 'TOO_LARGE' ? 'request body too large' : 'invalid JSON' } }); }
        if (!body || !Array.isArray(body.messages)) return json(res, 400, { error: { message: 'messages must be an array' } });

        const tplName = String(body.template || '').replace(/^@/, '').trim();
        if (tplName) {
          const tpl = state.prompts && state.prompts[tplName];
          if (!tpl) return json(res, 400, { error: { message: 'unknown prompt template @' + tplName } });
          const vars = body.template_vars && typeof body.template_vars === 'object' ? body.template_vars : {};
          const rendered = String(tpl.template).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : '{{' + k + '}}'));
          body.messages.unshift({ role: 'system', content: rendered });
        }
        delete body.template; delete body.template_vars;
        const priority = /^(interactive|high)$/i.test(String(req.headers['x-logic-priority'] || '')) ? 1 : 0;

        const requested = typeof body.model === 'string' ? body.model : 'auto';
        if (!auth.admin && requested !== 'auto' && requested !== 'paid') {
          return json(res, 403, { error: { message: 'only auto and paid models are available', type: 'model_forbidden' } });
        }
        const q = quotaCheck(auth);
        if (q) {
          res.setHeader('Retry-After', String(q.retry));
          return json(res, 429, { error: { message: 'quota exceeded', type: q.type } });
        }
        let paid = requested === 'paid';
        const localOnly = body.privacy === 'local-only' || String(req.headers['x-logic-privacy'] || '').toLowerCase() === 'local-only';
        const caps = [...new Set([
          ...String(req.headers['x-logic-capabilities'] || '').split(','),
          ...(Array.isArray(body.capabilities) ? body.capabilities : []),
        ].map((x) => String(x).trim()).filter(Boolean))].slice(0, 8);
        delete body.privacy; delete body.capabilities;
        if (RUNTIME.gov.freeOnly && paid) {
          return json(res, 403, { error: { message: 'free-only mode is on: paid routes are blocked', type: 'free_only' } });
        }
        if (localOnly && !(RUNTIME.privacy.localOnlyProviders || []).length) {
          return json(res, 503, { error: { message: 'local-only request, but no local provider is configured', type: 'no_local_provider' } });
        }
        if (paid && RUNTIME.gov.dailySpendCap > 0) {
          const spent = paidSpendToday();
          if (spent >= RUNTIME.gov.dailySpendCap) {
            return json(res, 402, { error: { message: 'daily spend cap reached', type: 'budget_exhausted', spent, cap: RUNTIME.gov.dailySpendCap } });
          }
          if (spent >= RUNTIME.gov.dailySpendCap * 0.9) { paid = false; res.setHeader('x-logic-router-budget', 'downgraded'); }
        }
        if (RUNTIME.gov.loopGuard) {
          const loop = promptTools.detectLoop(body.messages);
          if (loop.looped) {
            return json(res, 409, { error: { message: `agent loop detected (${loop.repeats} repeated ${loop.role} turns): break the cycle or set governance.loopGuard=false`, type: 'agent_loop' } });
          }
        }
        if (RUNTIME.security.promptInjection.enabled) {
          const suspicious = body.messages
            .filter((m) => m.role === 'tool')
            .map((m) => guardrails.scanInjection(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')))
            .filter((r) => r.suspicious);
          if (suspicious.length) res.setHeader('x-logic-injection-warning', String(suspicious.length));
        }
        if (RUNTIME.context.maxTokens) {
          const trimmed = promptTools.trimMessages(body.messages, RUNTIME.context.maxTokens, RUNTIME.context.keepRecent);
          if (trimmed.trimmed) { body.messages = trimmed.messages; res.setHeader('x-logic-router-trimmed', String(trimmed.trimmed)); }
        }
        res.setHeader('x-logic-est-tokens', String(promptTools.estimateTokens(body.messages, body.tools)));
        const task = requested === 'auto' ? taskOf(body.messages) : null;
        res.setHeader('x-logic-router-task', task || 'exact');
        const wantStream = !!body.stream;
        const noCache = body.cache === false || (body.cache_control && body.cache_control.type === 'no-cache');
        delete body.cache; delete body.cache_control;
        const namespace = String(req.headers['x-logic-namespace'] || body.namespace || 'default').slice(0, 60).replace(/[^A-Za-z0-9._-]/g, '') || 'default';
        delete body.namespace;
        const idemKey = String(req.headers['idempotency-key'] || '').slice(0, 120);
        const ckey = idemKey && !wantStream ? 'idem:' + idemKey : cacheKey(requested, body, namespace);
        const cacheable = (CACHE_ENABLED || (idemKey && !wantStream)) && !wantStream && !noCache;

        if (cacheable) {
          const hit = cacheGet(ckey, auth.id, paid);
          if (hit) {
            metrics.requests++; metrics.ok++; recordLatency(0);
            res.setHeader('x-logic-router-cache', 'HIT');
            res.setHeader('X-Logic-Cache', 'HIT');
            res.setHeader('X-Logic-Provider', hit.provider || 'cache');
            otel.exportSpan(otel.makeSpan({ model: requested, provider: hit.provider || 'cache', task, status: 200 }));
            accessLog({ rid, ownerId: auth.id, status: 200, cache: 'HIT', model: requested });
            return json(res, 200, hit.value);
          }
          const pending = inflightByKey.get(ckey);
          if (pending) {
            const shared = await pending.promise;
            if (shared) {
              metrics.requests++; metrics.ok++; cacheStats.coalesced++;
              res.setHeader('x-logic-router-cache', 'COALESCED');
              res.setHeader('X-Logic-Cache', 'COALESCED');
              accessLog({ rid, ownerId: auth.id, status: 200, cache: 'COALESCED', model: requested });
              return json(res, 200, shared);
            }
          }
        }

        let shared = null;
        if (cacheable) {
          shared = { resolve: null, promise: null };
          shared.promise = new Promise((r) => { shared.resolve = r; });
          inflightByKey.set(ckey, shared);
        }
        let release;
        try { release = await acquireSlot(priority); }
        catch (e) {
          if (shared) { inflightByKey.delete(ckey); shared.resolve(null); }
          const overloaded = e.code === 'OVERLOAD' || e.code === 'QUEUE_TIMEOUT';
          res.setHeader('Retry-After', e.code === 'OVERLOAD' ? '2' : '1');
          return json(res, 503, { error: { message: e.message, type: e.code === 'OVERLOAD' ? 'overloaded' : 'queue_timeout' } });
        }
        const t0 = Date.now();
        metrics.requests++;
        const span = (status, provider, tin, tout) => otel.exportSpan(otel.makeSpan({ model: requested, provider, task, status, tokensIn: tin, tokensOut: tout, startMs: t0 }));
        const payload = { ...body };
        delete payload.model; delete payload._droidrush; delete payload._keyId;
        if (RUNTIME.privacy.redact && !localOnly) {
          const red = promptTools.redactMessages(payload.messages, RUNTIME.redaction.patterns);
          payload.messages = red.messages;
          if (Object.keys(red.summary).length) res.setHeader('x-logic-router-redacted', Object.keys(red.summary).join(','));
        }
        const jsonMode = !!(body.response_format && body.response_format.type === 'json_object');
        const errors = [];
        try {
          const candidates = await waitForCandidate(requested, task, CFG.queueTimeout, { caps, localOnly });
          if (!candidates.length) {
            if (cacheable) {
              const stale = cacheGetStale(ckey);
              if (stale) {
                cacheStats.stale++;
                res.setHeader('x-logic-router-cache', 'STALE');
                res.setHeader('X-Logic-Cache', 'STALE');
                accessLog({ rid, ownerId: auth.id, status: 200, cache: 'STALE', model: requested });
                if (shared) shared.resolve(stale.value);
                return json(res, 200, stale.value);
              }
            }
            return json(res, 503, { error: { message: paid ? 'no paid route configured. Ask the admin to add a paid key.' : 'no available free provider/key. Add a key or wait for cooldown.', type: paid ? 'no_paid_route' : 'no_provider' } });
          }
          for (const c of candidates) {
            for (let attempt = 0; attempt <= CFG.retries; attempt++) {
              c.key.inflight++;
              const callStart = Date.now();
              let call;
              const polyfillJson = jsonMode && !wantStream && RUNTIME.jsonPolyfill.includes(c.key.provider);
              const callPayload = polyfillJson ? { ...payload, messages: promptTools.withJsonInstruction(payload.messages) } : payload;
              try { call = await callUpstream(c, callPayload, wantStream); }
              catch (e) {
                c.key.inflight--;
                const timeout = e.name === 'AbortError';
                if (timeout) metrics.upstreamTimeouts++;
                metrics.failovers++;
                breakerFailure(c.key, timeout ? 10000 : 3000);
                providerStat(c.provider.name).fail++;
                recordUsage(auth.id, c.provider.name, false, null, paid, task);
                recordError(c.provider.name, timeout ? 'timeout' : 'network');
                errors.push(c.provider.name + ': ' + (timeout ? 'upstream timeout' : e.message));
                if (!timeout && attempt < CFG.retries) { metrics.retries++; await sleep(150 + jitter(300)); continue; }
                break;
              }
              try {
                const up = call.res;
                if (!up.ok) {
                  const detail = await up.text().catch(() => '');
                  const status = up.status;
                  const retryable = status === 429 || status >= 500;
                  const delay = parseRetryAfter(up);
                  breakerFailure(c.key, retryable ? delay : 5000);
                  if (c.key.tier === 'paid' && (status === 401 || status === 403)) {
                    c.key.expired = true;
                    addAlert('paid-key-invalid', 'Paid key ' + c.key.provider + ' rejected with HTTP ' + status, auth.id);
                  }
                  metrics.failovers++;
                  providerStat(c.provider.name).fail++;
                  recordUsage(auth.id, c.provider.name, false, null, paid, task);
                  recordError(c.provider.name, status);
                  errors.push(`${c.provider.name} HTTP ${status}: ${detail.slice(0, 160)}`);
                  addLog({ kind: 'fail', provider: c.provider.name, model: c.model, status, rid, ownerId: auth.id, task });
                  if (retryable && status >= 500 && attempt < CFG.retries) { metrics.retries++; await sleep(200 + jitter(400)); continue; }
                  break;
                }
                c.key.requests.min++; c.key.requests.hour++; c.key.requests.day++;
                const callMs = Date.now() - callStart;
                c.key.latency = c.key.latency ? Math.round(c.key.latency * 0.8 + callMs * 0.2) : callMs;
                breakerSuccess(c.key);
                if (c.key.tier === 'paid') c.key.expired = false;
                providerStat(c.provider.name).ok++;
                addLog({ kind: 'ok', provider: c.provider.name, model: c.model, stream: wantStream, rid, ownerId: auth.id, task });

                if (wantStream) {
                  call.clear();
                  const reader = up.body.getReader();
                  let first;
                  // Read the first chunk before committing headers: a stream
                  // that dies immediately can still fail over to the next key.
                  try { first = await reader.read(); }
                  catch (e) {
                    reader.releaseLock();
                    metrics.upstreamTimeouts++;
                    metrics.failovers++;
                    breakerFailure(c.key, 5000);
                    providerStat(c.provider.name).fail++;
                    errors.push(c.provider.name + ': stream failed before first chunk');
                    continue;
                  }
                  res.setHeader('X-Logic-Cache', 'MISS');
                  res.setHeader('X-Logic-Provider', c.provider.name);
                  res.writeHead(200, { 'content-type': up.headers.get('content-type') || 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-logic-router-provider': c.provider.name });
                  let idle = setTimeout(() => { call.controller.abort(); slog('stream-idle', c.provider.name + ' stalled'); }, CFG.streamIdle);
                  const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => call.controller.abort(), CFG.streamIdle); };
                  let streamChars = 0;
                  const inputChars = (payload.messages || []).reduce((a, m) => a + String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')).length, 0);
                  // Track the tail so a missing terminal [DONE] can be appended.
                  let tail = Buffer.alloc(0);
                  const push = (value) => {
                    streamChars += value.length;
                    tail = Buffer.concat([tail, Buffer.from(value)]);
                    if (tail.length > 512) tail = tail.subarray(tail.length - 512);
                    res.write(Buffer.from(value));
                  };
                  let interrupted = null;
                  try {
                    if (!first.done && first.value) { resetIdle(); push(first.value); }
                    for (;;) {
                      const { done, value } = await reader.read();
                      if (done) break;
                      resetIdle();
                      push(value);
                    }
                  } catch (e) { interrupted = e; }
                  finally {
                    clearTimeout(idle); reader.releaseLock();
                    if (!tail.includes(Buffer.from('[DONE]')) && !res.writableEnded) res.write('data: [DONE]\n\n');
                    res.end();
                  }
                  if (interrupted) {
                    metrics.upstreamTimeouts++;
                    DLQ.write({ ownerId: auth.id, model: requested, task, status: 502, error: 'stream interrupted after partial output', body: { model: requested, messages: payload.messages, stream: true } });
                  }
                  const estimated = { prompt_tokens: Math.ceil(inputChars / 4), completion_tokens: Math.ceil(streamChars / 4) };
                  c.key.requests.tokenMin += estimated.prompt_tokens + estimated.completion_tokens;
                  c.key.requests.tokenDay += estimated.prompt_tokens + estimated.completion_tokens;
                  recordUsage(auth.id, c.provider.name, true, estimated, paid, task);
                  accessLog({ rid, ownerId: auth.id, status: 200, provider: c.provider.name, model: c.model, stream: true, interrupted: !!interrupted, tokensIn: estimated.prompt_tokens, tokensOut: estimated.completion_tokens, estimated: true, ms: Date.now() - t0 });
                  span(interrupted ? 502 : 200, c.provider.name, estimated.prompt_tokens, estimated.completion_tokens);
                  metrics.ok++; adapt(true);
                  return;
                }
                let result = await up.json();
                if (polyfillJson) {
                  const content = result && result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content;
                  if (promptTools.parseJsonLoose(content) === null) {
                    const repair = { ...payload, messages: [...payload.messages, { role: 'assistant', content: String(content || '') }, { role: 'user', content: 'That was not valid JSON. Reply with only one valid JSON object, no markdown fences.' }] };
                    try {
                      const second = await callUpstream(c, repair, false);
                      if (second.res.ok) result = await second.res.json();
                      second.clear();
                    } catch (e) { /* keep the first result */ }
                  }
                }
                const tin = Math.max(0, Number(result.usage && result.usage.prompt_tokens) || 0);
                const tout = Math.max(0, Number(result.usage && result.usage.completion_tokens) || 0);
                // Guardrails inspect what the agent is about to receive.
                const msg = result.choices && result.choices[0] && result.choices[0].message;
                const fw = guardrails.inspectToolCalls(msg, RUNTIME.security.toolFirewall);
                const og = guardrails.inspectOutput(msg && msg.content, RUNTIME.security.outputGuardrails);
                if (fw.blocked.length || !og.ok) {
                  const reason = fw.blocked.length
                    ? 'tool call blocked: ' + fw.blocked.map((x) => x.name + ' (' + x.reason + ')').join(', ')
                    : og.reason;
                  addAlert('guardrail', reason, auth.id);
                  DLQ.write({ ownerId: auth.id, model: requested, task, status: 422, error: reason, body: { model: requested, messages: payload.messages } });
                  metrics.failed++;
                  return json(res, 422, { error: { message: reason, type: 'guardrail_blocked', toolCalls: fw.blocked } });
                }
                if (fw.flagged.length) res.setHeader('x-logic-tool-warning', fw.flagged.map((x) => x.name).join(','));
                c.key.requests.tokenMin += tin + tout;
                c.key.requests.tokenDay += tin + tout;
                if (!result.usage) result.usage = {};
                result.usage.provider = c.provider.name;
                cacheSet(ckey, result, { model: c.model, provider: c.provider.name, tokensIn: tin, tokensOut: tout, namespace, force: !!idemKey });
                recordUsage(auth.id, c.provider.name, true, result.usage, paid, task);
                accessLog({ rid, ownerId: auth.id, status: 200, provider: c.provider.name, model: c.model, ms: Date.now() - t0, tokensIn: tin, tokensOut: tout });
                if (shared) shared.resolve(result);
                res.setHeader('X-Logic-Cache', 'MISS');
                res.setHeader('X-Logic-Provider', c.provider.name);
                span(200, c.provider.name, tin, tout);
                metrics.ok++; adapt(true);
                return json(res, 200, result);
              } finally {
                c.key.inflight--;
                call.clear();
              }
            }
          }
          if (cacheable) {
            const stale = cacheGetStale(ckey);
            if (stale) {
              cacheStats.stale++;
              res.setHeader('x-logic-router-cache', 'STALE');
              res.setHeader('X-Logic-Cache', 'STALE');
              if (shared) shared.resolve(stale.value);
              return json(res, 200, stale.value);
            }
          }
          if (shared) shared.resolve(null);
          metrics.failed++; adapt(false);
          span(502, 'none', 0, 0);
          DLQ.write({
            ownerId: auth.id, model: requested, task, status: 502,
            error: errors.join('; ').slice(0, 500), attempts: errors.length,
            body: { model: requested, messages: payload.messages, stream: wantStream },
          });
          accessLog({ rid, ownerId: auth.id, status: 502, errors: errors.length, ms: Date.now() - t0 });
          return json(res, 502, { error: { message: 'all providers failed', type: 'upstream_error', details: errors } });
        } finally {
          if (shared && inflightByKey.get(ckey) === shared) { inflightByKey.delete(ckey); shared.resolve(null); }
          recordLatency(Date.now() - t0);
          release();
        }
      }

      if (p === '/v1/messages' && req.method === 'POST') {
        let body;
        try { body = JSON.parse(await readBody(req, CFG.bodyLimit)); }
        catch (e) { return json(res, e.code === 'TOO_LARGE' ? 413 : 400, { error: { message: 'invalid JSON' } }); }
        if (!body || !Array.isArray(body.messages)) return json(res, 400, { error: { message: 'messages must be an array' } });
        const known = new Set(['auto', 'paid', ...Object.keys(ALIASES), ...Object.keys(state.models)]);
        for (const k of state.keys) for (const m of k.models || []) known.add(m);
        const openai = anthropic.toOpenAI(body, { knownModels: known });
        const selfUrl = `http://${HOST}:${server.address().port}/v1/chat/completions`;
        const headers = { 'content-type': 'application/json' };
        if (req.headers.authorization) headers.authorization = req.headers.authorization;
        else if (req.headers['x-api-key']) headers.authorization = 'Bearer ' + req.headers['x-api-key'];
        let upstream;
        try { upstream = await fetch(selfUrl, { method: 'POST', headers, body: JSON.stringify(openai) }); }
        catch (e) { return json(res, 502, { error: { message: 'internal proxy failed: ' + e.message } }); }
        if (!upstream.ok) {
          const detail = await upstream.text().catch(() => '');
          return text(res, upstream.status, detail, upstream.headers.get('content-type') || 'application/json');
        }
        if (!body.stream) {
          const result = await upstream.json();
          return json(res, 200, anthropic.fromOpenAI(result, body.model));
        }
        const tr = anthropic.streamTranslator(body.model);
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-logic-router-provider': upstream.headers.get('x-logic-router-provider') || 'logic-router' });
        res.write(tr.start());
        const reader = upstream.body.getReader(), dec = new TextDecoder();
        let buf = '';
        try {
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
              try { const s = tr.chunk(JSON.parse(payload)); if (s) res.write(s); } catch {}
            }
          }
        } finally {
          reader.releaseLock();
          res.write(tr.finish());
          res.end();
        }
        return;
      }
      return json(res, 404, { error: { message: 'not found' } });
    }
    return text(res, 404, 'Logic Router: not found');
  } catch (e) {
    slog('request-error', e && e.message ? e.message : String(e));
    if (!res.headersSent) json(res, 500, { error: { message: e.message || 'internal error' } });
    else res.end();
  }
});

server.requestTimeout = CFG.upstreamTimeout + 10000;
server.headersTimeout = 66000;
server.keepAliveTimeout = 65000;
server.maxRequestsPerSocket = 0;
server.maxConnections = CFG.maxInflight + CFG.maxQueue + 1024;
server.on('connection', (socket) => { socket.setNoDelay(true); });

function listen() {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => { server.removeListener('error', reject); resolve(); });
  });
}
async function boot() {
  await restoreRemoteState();
  normalizeState();
  // Re-apply declarative config after a restored state so routing settings
  // from router.config.json win over a stale dataset.
  applyRuntimeConfig(runtimeCfg.load(CONFIG_FILE));
  syncPricing(RUNTIME.pricing);
  runtimeCfg.watch(CONFIG_FILE, (loaded) => {
    applyRuntimeConfig(loaded);
    slog('config-reloaded', CONFIG_FILE + (loaded.errors.length ? ' errors: ' + loaded.errors.join('; ') : ''));
  });
  // A host-provided token always wins, including after a restored state.
  if (process.env.ADMIN_TOKEN) state.token = process.env.ADMIN_TOKEN;
if (process.env.MASTER_API_KEY) state.masterKey = process.env.MASTER_API_KEY;
  // Older datasets have no master key, so one was generated at boot. Write it
  // once now instead of letting a later restart generate a different key.
  if (!remoteStateHadMasterKey && !process.env.MASTER_API_KEY && HF_STATE_REPO && HF_TOKEN) {
    remoteLastHash = '';
    remoteDirty = true;
    queueRemoteSave();
  }
  await listen();
  const addr = server.address();
  const shownPort = addr && addr.port ? addr.port : PORT;
  console.log(`Logic Router ready → http://${HOST}:${shownPort}`);
  console.log(`UI: ${PUBLIC_URL}/   Health: ${PUBLIC_URL}/health`);
  console.log(`Limits: ${CFG.maxInflight} in flight, ${CFG.maxQueue} queued, ${CFG.keyInflight} per key`);
  if (RUNTIME.exists) console.log(`Config: ${CONFIG_FILE}${RUNTIME.errors.length ? ' (errors: ' + RUNTIME.errors.join('; ') + ')' : ''}`);
  if (!process.env.ADMIN_TOKEN) console.log(`Local token: ${state.token}`);
}
boot().catch((e) => { slog('listen-failed', e.message); process.exit(1); });

// Periodic maintenance: reset stale counters, log health, detect event-loop stalls.
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const drift = now - lastTick - CFG.healthInterval;
  lastTick = now;
  if (drift > 2000) slog('event-loop-stall', drift + 'ms behind schedule');
  for (const k of state.keys) {
    if (k.cb && k.cb.state === 'open' && now >= k.cb.openUntil) { k.cb.state = 'half'; k.cb.probes = 0; }
    if (k.cb && k.cb.state === 'half') k.cb.probes = 0;
  }
  if (process.memoryUsage().heapUsed > 512 * 1024 * 1024) slog('memory-high', 'heap above 512 MB');
}, CFG.healthInterval).unref();

// In-process recovery: survive unexpected exceptions without dropping the listener.
let healing = false;
async function selfHeal(reason) {
  if (healing) return;
  healing = true;
  slog('self-heal', reason);
  persistNow();
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((r) => server.close(() => r()));
    await listen();
    slog('self-heal', 'listener restored');
  } catch (e) {
    slog('self-heal-failed', e.message);
    process.exit(1);
  } finally { healing = false; }
}
process.on('uncaughtException', (e) => { slog('uncaught', e.stack || e.message); selfHeal('uncaught exception'); });
process.on('unhandledRejection', (e) => slog('unhandled-rejection', (e && e.message) || String(e)));

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  persistNow();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
