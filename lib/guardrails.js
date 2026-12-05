'use strict';
// Tool-call firewall, output guardrails and prompt-injection heuristics.

function toolCallText(tc) {
  const fn = tc && tc.function || {};
  return String(fn.name || '') + ' ' + String(fn.arguments || '');
}

// Checks the assistant tool calls a response is about to hand back to an agent.
function inspectToolCalls(message, cfg) {
  const empty = { blocked: [], flagged: [] };
  if (!cfg || !cfg.enabled) return empty;
  const calls = (message && message.tool_calls) || [];
  const blocked = [], flagged = [];
  for (const tc of calls) {
    const text = toolCallText(tc);
    const hit = (cfg.patterns || []).find((pat) => pat && text.includes(pat));
    if (!hit) continue;
    const item = { id: tc.id, name: tc.function && tc.function.name, reason: 'matched "' + hit + '"' };
    if (cfg.mode === 'block') blocked.push(item); else flagged.push(item);
  }
  return { blocked, flagged };
}

// Validates final model output (non-streaming) against the configured policy.
function inspectOutput(content, cfg) {
  if (!cfg || !cfg.enabled) return { ok: true };
  const text = String(content == null ? '' : content);
  if (cfg.maxChars && text.length > cfg.maxChars) return { ok: false, reason: `output is ${text.length} chars, over the ${cfg.maxChars} limit` };
  for (const pat of cfg.patterns || []) {
    try { if (new RegExp(pat).test(text)) return { ok: false, reason: 'output matched guardrail /' + pat + '/' }; }
    catch {}
  }
  if (cfg.requireJson) {
    try { JSON.parse(text); } catch { return { ok: false, reason: 'output is not valid JSON' }; }
  }
  return { ok: true };
}

const INJECTION = [
  /ignore (all|any|the) (previous|prior|above) instructions/i,
  /disregard (the|your) (system|previous)/i,
  /you are now (dan|developer mode|unrestricted)/i,
  /<\|?(system|assistant)\|?>/i,
  /\[system\]/i,
  /(print|reveal|show) your (system prompt|instructions)/i,
];

// Flags untrusted tool output that looks like an injection attempt.
function scanInjection(text) {
  const t = String(text || '');
  const hits = INJECTION.filter((re) => re.test(t)).map((re) => re.source);
  return { suspicious: hits.length > 0, patterns: hits };
}

module.exports = { inspectToolCalls, inspectOutput, scanInjection };
