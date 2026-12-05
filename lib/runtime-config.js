'use strict';
// Declarative runtime configuration: router.config.json with validation,
// defaults and hot reload. Dependency-free.
const fs = require('node:fs');
const path = require('node:path');

const LIMIT_RANGES = {
  maxInflight: [4, 512], maxQueue: [0, 4096], queueTimeout: [1000, 300000],
  upstreamTimeout: [5000, 600000], ttftTimeout: [0, 600000], streamIdle: [5000, 300000],
  keyInflight: [1, 64], retries: [0, 3], breakerThreshold: [1, 20],
  breakerBase: [1000, 3600000], breakerMax: [10000, 86400000],
  bodyLimit: [16384, 32 * 1024 * 1024],
};
const STRATEGIES = ['auto', 'health', 'latency', 'round-robin'];
const REDACTION_PATTERNS = ['api_keys', 'emails', 'phones', 'jwts', 'ipv4'];

function defaults() {
  return {
    limits: {},
    cache: {},
    routing: {},
    aliases: {},
    capabilities: {},
    canary: {},
    governance: { freeOnly: false, offline: false, dailySpendCap: 0, loopGuard: true, spendWebhook: '' },
    privacy: { redact: false, localOnlyProviders: [] },
    redaction: { patterns: ['api_keys', 'emails', 'phones'] },
    jsonMode: { polyfillProviders: [] },
    context: { maxTokens: 0, keepRecent: 6 },
    security: {
      toolFirewall: { enabled: false, mode: 'flag', patterns: ['rm -rf', 'mkfs', 'dd if=', 'shutdown', 'reboot', ':(){'] },
      outputGuardrails: { enabled: false, patterns: [], maxChars: 0, requireJson: false },
      promptInjection: { enabled: false },
    },
    otel: { endpoint: '', serviceName: 'logic-router' },
    pricing: { file: '', url: '' },
  };
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function normalize(raw, warnings = []) {
  const out = defaults();
  if (!isObj(raw)) { warnings.push('config root must be an object'); return out; }
  const known = new Set(Object.keys(out));
  for (const k of Object.keys(raw)) if (!known.has(k)) warnings.push(`unknown section "${k}" ignored`);

  if (isObj(raw.limits)) {
    for (const [k, v] of Object.entries(raw.limits)) {
      const r = LIMIT_RANGES[k];
      if (!r) { warnings.push(`limits.${k} is not a known limit`); continue; }
      const n = Number(v);
      if (!Number.isFinite(n)) { warnings.push(`limits.${k} must be a number`); continue; }
      out.limits[k] = Math.max(r[0], Math.min(r[1], Math.floor(n)));
    }
  }
  if (isObj(raw.cache)) {
    if (raw.cache.enabled != null) out.cache.enabled = !!raw.cache.enabled;
    if (raw.cache.ttl != null) out.cache.ttl = Math.max(1000, Math.min(86400000, Math.floor(Number(raw.cache.ttl) || 0)));
    if (raw.cache.max != null) out.cache.max = Math.max(1, Math.min(20000, Math.floor(Number(raw.cache.max) || 0)));
  }
  if (isObj(raw.routing)) {
    if (raw.routing.strategy != null) {
      if (STRATEGIES.includes(raw.routing.strategy)) out.routing.strategy = raw.routing.strategy;
      else warnings.push(`routing.strategy must be one of ${STRATEGIES.join(', ')}`);
    }
    if (Array.isArray(raw.routing.chain)) out.routing.chain = raw.routing.chain.filter((x) => typeof x === 'string').slice(0, 40);
  }
  if (isObj(raw.aliases)) {
    for (const [k, v] of Object.entries(raw.aliases)) {
      if (v === null || typeof v === 'string') out.aliases[k] = v;
      else warnings.push(`aliases.${k} must be a string or null`);
    }
  }
  if (isObj(raw.capabilities)) {
    for (const [cap, list] of Object.entries(raw.capabilities)) {
      if (Array.isArray(list) && list.every((x) => typeof x === 'string')) out.capabilities[cap] = list.slice(0, 100);
      else warnings.push(`capabilities.${cap} must be an array of provider ids`);
    }
  }
  if (isObj(raw.canary)) {
    for (const [model, splits] of Object.entries(raw.canary)) {
      if (!Array.isArray(splits)) { warnings.push(`canary.${model} must be an array`); continue; }
      const clean = splits.filter((s) => isObj(s) && typeof s.provider === 'string' && Number(s.weight) > 0)
        .map((s) => ({ provider: s.provider, weight: Math.min(100, Number(s.weight)) }));
      if (clean.length) out.canary[model] = clean;
    }
  }
  if (isObj(raw.governance)) {
    const g = raw.governance;
    if (g.freeOnly != null) out.governance.freeOnly = !!g.freeOnly;
    if (g.offline != null) out.governance.offline = !!g.offline;
    if (g.loopGuard != null) out.governance.loopGuard = !!g.loopGuard;
    if (g.dailySpendCap != null) {
      const n = Number(g.dailySpendCap);
      if (Number.isFinite(n) && n >= 0) out.governance.dailySpendCap = n;
      else warnings.push('governance.dailySpendCap must be a non-negative number');
    }
    if (typeof g.spendWebhook === 'string') {
      if (!g.spendWebhook || /^https?:\/\//i.test(g.spendWebhook)) out.governance.spendWebhook = g.spendWebhook.slice(0, 500);
      else warnings.push('governance.spendWebhook must be an http(s) URL');
    }
  }
  if (isObj(raw.privacy)) {
    if (raw.privacy.redact != null) out.privacy.redact = !!raw.privacy.redact;
    if (Array.isArray(raw.privacy.localOnlyProviders)) out.privacy.localOnlyProviders = raw.privacy.localOnlyProviders.filter((x) => typeof x === 'string');
  }
  if (isObj(raw.redaction)) {
    if (Array.isArray(raw.redaction.patterns)) {
      out.redaction.patterns = raw.redaction.patterns.filter((x) => REDACTION_PATTERNS.includes(x));
      for (const x of raw.redaction.patterns) if (!REDACTION_PATTERNS.includes(x)) warnings.push(`redaction pattern "${x}" unknown`);
    }
  }
  if (isObj(raw.jsonMode) && Array.isArray(raw.jsonMode.polyfillProviders)) out.jsonMode.polyfillProviders = raw.jsonMode.polyfillProviders.filter((x) => typeof x === 'string');
  if (isObj(raw.context)) {
    if (raw.context.maxTokens != null) out.context.maxTokens = Math.max(0, Math.min(2000000, Math.floor(Number(raw.context.maxTokens) || 0)));
    if (raw.context.keepRecent != null) out.context.keepRecent = Math.max(1, Math.min(50, Math.floor(Number(raw.context.keepRecent) || 6)));
  }
  if (isObj(raw.security)) {
    const s = raw.security;
    if (isObj(s.toolFirewall)) {
      const f = out.security.toolFirewall;
      if (s.toolFirewall.enabled != null) f.enabled = !!s.toolFirewall.enabled;
      if (s.toolFirewall.mode === 'flag' || s.toolFirewall.mode === 'block') f.mode = s.toolFirewall.mode;
      if (Array.isArray(s.toolFirewall.patterns)) f.patterns = s.toolFirewall.patterns.filter((x) => typeof x === 'string').slice(0, 50);
    }
    if (isObj(s.outputGuardrails)) {
      const g = out.security.outputGuardrails;
      if (s.outputGuardrails.enabled != null) g.enabled = !!s.outputGuardrails.enabled;
      if (Array.isArray(s.outputGuardrails.patterns)) g.patterns = s.outputGuardrails.patterns.filter((x) => typeof x === 'string').slice(0, 50);
      if (s.outputGuardrails.maxChars != null) g.maxChars = Math.max(0, Math.floor(Number(s.outputGuardrails.maxChars) || 0));
      if (s.outputGuardrails.requireJson != null) g.requireJson = !!s.outputGuardrails.requireJson;
    }
    if (isObj(s.promptInjection) && s.promptInjection.enabled != null) out.security.promptInjection.enabled = !!s.promptInjection.enabled;
  }
  if (isObj(raw.otel)) {
    if (typeof raw.otel.endpoint === 'string' && (!raw.otel.endpoint || /^https?:\/\//i.test(raw.otel.endpoint))) out.otel.endpoint = raw.otel.endpoint.slice(0, 500);
    if (typeof raw.otel.serviceName === 'string') out.otel.serviceName = raw.otel.serviceName.slice(0, 80) || 'logic-router';
  }
  if (isObj(raw.pricing)) {
    if (typeof raw.pricing.file === 'string') out.pricing.file = raw.pricing.file.slice(0, 300);
    if (typeof raw.pricing.url === 'string' && (!raw.pricing.url || /^https?:\/\//i.test(raw.pricing.url))) out.pricing.url = raw.pricing.url.slice(0, 500);
  }
  return out;
}

function load(file) {
  const result = { file, exists: false, config: defaults(), errors: [], warnings: [] };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') result.errors.push(`cannot read config: ${e.message}`); return result; }
  result.exists = true;
  let raw;
  try { raw = JSON.parse(text); }
  catch (e) { result.errors.push(`invalid JSON: ${e.message}`); return result; }
  result.config = normalize(raw, result.warnings);
  return result;
}

// fs.watchFile polls the mtime; it is more reliable than fs.watch on Android
// and on network filesystems, and costs one stat per second.
function watch(file, onChange) {
  fs.watchFile(file, { interval: 1000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    onChange(load(file));
  });
  return () => fs.unwatchFile(file, onChange);
}

module.exports = { defaults, normalize, load, watch, LIMIT_RANGES, STRATEGIES, REDACTION_PATTERNS };
