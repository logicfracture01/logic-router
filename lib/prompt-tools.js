'use strict';
// Prompt-side helpers: token estimation, redaction, loop detection, context
// trimming and JSON-mode helpers. Pure functions, no dependencies.

// Cheap local estimate (~4 chars per token plus per-message overhead). Good
// enough for budgets and context guards; never sent anywhere.
function estimateTokens(messages, extra) {
  let chars = 0;
  for (const m of messages || []) {
    chars += 8;
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) for (const part of m.content) chars += typeof part.text === 'string' ? part.text.length : JSON.stringify(part).length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
    if (m.name) chars += String(m.name).length;
  }
  if (extra) chars += JSON.stringify(extra).length;
  return Math.max(1, Math.ceil(chars / 4));
}

const PATTERNS = {
  // Provider/API secrets and common token shapes.
  api_keys: /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|hf_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g,
  emails: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  phones: /(?<![\w.])\+?\d(?:[\d ().-]{7,13})\d(?![\w.])/g,
  jwts: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
  ipv4: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
};

function redactText(text, patterns) {
  let out = String(text);
  const found = {};
  for (const name of patterns || []) {
    const re = PATTERNS[name];
    if (!re) continue;
    out = out.replace(re, (m) => {
      found[name] = (found[name] || 0) + 1;
      const head = m.slice(0, 4);
      return `[REDACTED:${name}:${head}…]`;
    });
  }
  return { text: out, found };
}

// Redacts every string message content in place-safe copies. Returns a new
// messages array plus a summary of what was masked.
function redactMessages(messages, patterns) {
  const summary = {};
  const out = (messages || []).map((m) => {
    if (typeof m.content === 'string') {
      const r = redactText(m.content, patterns);
      Object.assign(summary, r.found);
      return { ...m, content: r.text };
    }
    if (Array.isArray(m.content)) {
      return { ...m, content: m.content.map((part) => {
        if (part && typeof part.text === 'string') { const r = redactText(part.text, patterns); Object.assign(summary, r.found); return { ...part, text: r.text }; }
        return part;
      }) };
    }
    return m;
  });
  return { messages: out, summary };
}

// Detects runaway agent loops: repeated identical tool results or identical
// (role, content) turns. Threshold is configurable but defaults to 5 repeats.
function detectLoop(messages, threshold = 5) {
  const list = messages || [];
  // Repeated identical turns anywhere in the history (agents often alternate
  // assistant/tool, so adjacency alone is not enough).
  const counts = new Map();
  for (const m of list) {
    if (!m || m.role === 'system') continue;
    const sig = m.role + '\u0000' + String(m.content || '') + '\u0000' + JSON.stringify(m.tool_calls || null);
    const n = (counts.get(sig) || 0) + 1;
    counts.set(sig, n);
    if (n >= threshold) return { looped: true, repeats: n, role: m.role, sample: String(m.content || '').slice(0, 80) };
  }
  // Consecutive identical turns.
  let run = 1;
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1], b = list[i];
    const same = a.role === b.role && String(a.content || '') === String(b.content || '') && JSON.stringify(a.tool_calls || null) === JSON.stringify(b.tool_calls || null);
    run = same ? run + 1 : 1;
    if (run >= threshold && b.role !== 'system') return { looped: true, repeats: run, role: b.role, sample: String(b.content || '').slice(0, 80) };
  }
  // Repeated tool-call names in a row (agent calling the same tool over and over).
  let toolRun = 1;
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1], cur = list[i];
    const pn = prev && prev.tool_calls && prev.tool_calls[0] && prev.tool_calls[0].function && prev.tool_calls[0].function.name;
    const cn = cur && cur.tool_calls && cur.tool_calls[0] && cur.tool_calls[0].function && cur.tool_calls[0].function.name;
    if (pn && cn && pn === cn) { toolRun++; if (toolRun >= threshold) return { looped: true, repeats: toolRun, role: 'assistant', sample: 'repeated tool call ' + cn }; }
    else toolRun = 1;
  }
  return { looped: false };
}

// Drops the oldest middle turns until the estimate fits maxTokens. Keeps the
// system prompt and the most recent keepRecent messages.
function trimMessages(messages, maxTokens, keepRecent = 6) {
  const list = messages || [];
  if (!maxTokens || estimateTokens(list) <= maxTokens) return { messages: list, trimmed: 0 };
  const system = list.filter((m) => m.role === 'system');
  const rest = list.filter((m) => m.role !== 'system');
  const tail = rest.slice(-keepRecent);
  let kept = rest.slice(0, Math.max(0, rest.length - keepRecent));
  let trimmed = 0;
  // Drop the oldest middle turns first; never drop the newest ones.
  while (kept.length && estimateTokens(system.concat(kept, tail)) > maxTokens) { kept = kept.slice(1); trimmed++; }
  while (tail.length > 1 && estimateTokens(system.concat(kept, tail)) > maxTokens) { tail.shift(); trimmed++; }
  const out = system.concat(kept, tail);
  if (out.length && out[0].role === 'tool') out.shift();
  return { messages: out, trimmed };
}

// Adds an instruction that forces JSON output for providers without native
// response_format support.
function withJsonInstruction(messages) {
  const instruction = 'Respond with a single valid JSON object only. No markdown fences, no prose before or after.';
  const list = [...(messages || [])];
  const sys = list.findIndex((m) => m.role === 'system');
  if (sys >= 0) list[sys] = { ...list[sys], content: String(list[sys].content || '') + '\n\n' + instruction };
  else list.unshift({ role: 'system', content: instruction });
  return list;
}

function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch {}
  const start = t.indexOf('{'), end = t.lastIndexOf('}');
  if (start >= 0 && end > start) { try { return JSON.parse(t.slice(start, end + 1)); } catch {} }
  const a = t.indexOf('['), b = t.lastIndexOf(']');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return null;
}

module.exports = { estimateTokens, redactText, redactMessages, detectLoop, trimMessages, withJsonInstruction, parseJsonLoose, PATTERNS };
