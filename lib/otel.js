'use strict';
// Minimal OpenTelemetry exporter (OTLP/HTTP JSON). No dependencies.
const crypto = require('node:crypto');

let cfg = { endpoint: '', serviceName: 'logic-router' };
function configure(c) { cfg = { ...cfg, ...(c || {}) }; }
function enabled() { return !!cfg.endpoint; }
const hex = (n) => crypto.randomBytes(n).toString('hex');

function makeSpan({ name, model, provider, task, status, tokensIn, tokensOut, startMs, attrs }) {
  const start = startMs || Date.now();
  const attributes = {
    'logic_router.model': model,
    'logic_router.provider': provider,
    'logic_router.task': task,
    'http.status_code': status,
    'logic_router.tokens_in': tokensIn,
    'logic_router.tokens_out': tokensOut,
    ...(attrs || {}),
  };
  return {
    traceId: hex(16), spanId: hex(8), parentSpanId: '',
    name: name || 'chat.completion', kind: 2,
    startTimeUnixNano: String(start * 1e6), endTimeUnixNano: String(Date.now() * 1e6),
    attributes: Object.entries(attributes).filter(([, v]) => v != null).map(([key, value]) => ({
      key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: String(value) },
    })),
    status: { code: status && Number(status) >= 400 ? 2 : 0 },
  };
}

function exportSpan(span) {
  if (!enabled()) return;
  const payload = {
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: cfg.serviceName } }] },
      scopeSpans: [{ scope: { name: 'logic-router' }, spans: [span] }],
    }],
  };
  fetch(cfg.endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(3000),
  }).catch(() => {});
}

module.exports = { configure, enabled, makeSpan, exportSpan };
