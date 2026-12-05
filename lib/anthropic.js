'use strict';
// Anthropic Messages API <-> OpenAI chat completions translation.
// Lets Claude Code / the Anthropic SDK talk to any provider behind the router.

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  return '';
}

function imageToOpenAI(block) {
  if (!block.source) return null;
  const { type, media_type, data, url } = block.source;
  if (type === 'base64') return { type: 'image_url', image_url: { url: `data:${media_type};base64,${data}` } };
  if (type === 'url') return { type: 'image_url', image_url: { url } };
  return null;
}

function toOpenAI(body, opts = {}) {
  const known = opts.knownModels || new Set();
  let model = String(body.model || 'auto');
  if (!known.has(model)) model = 'auto';
  const messages = [];
  if (body.system != null) messages.push({ role: 'system', content: textOf(body.system) });
  for (const m of body.messages || []) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') { messages.push({ role: 'user', content: m.content }); continue; }
      const parts = [];
      for (const block of m.content || []) {
        if (block.type === 'text') parts.push({ type: 'text', text: block.text });
        else if (block.type === 'image') { const img = imageToOpenAI(block); if (img) parts.push(img); }
        else if (block.type === 'tool_result') {
          messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: typeof block.content === 'string' ? block.content : textOf(block.content) });
        }
      }
      if (parts.length) messages.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
    } else if (m.role === 'assistant') {
      const text = textOf(m.content);
      const toolCalls = (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
      }));
      messages.push({ role: 'assistant', content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    }
  }
  const out = { model, messages, max_tokens: body.max_tokens || 1024, ...(body.temperature != null ? { temperature: body.temperature } : {}), ...(body.top_p != null ? { top_p: body.top_p } : {}), ...(body.stream ? { stream: true } : {}) };
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.filter((t) => t && t.name).map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } } }));
    if (body.tool_choice && body.tool_choice.type === 'tool' && body.tool_choice.name) out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    else if (body.tool_choice && body.tool_choice.type === 'auto') out.tool_choice = 'auto';
    else if (body.tool_choice && body.tool_choice.type === 'any') out.tool_choice = 'required';
  }
  return out;
}

const STOP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'end_turn', function_call: 'tool_use' };

function fromOpenAI(result, model) {
  const choice = (result.choices && result.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const tc of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function && tc.function.arguments || '{}'); } catch {}
    content.push({ type: 'tool_use', id: tc.id, name: tc.function && tc.function.name, input });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: 'msg_' + (result.id || Math.random().toString(36).slice(2)),
    type: 'message', role: 'assistant', model: model || result.model || 'logic-router',
    content,
    stop_reason: STOP[choice.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: (result.usage && result.usage.prompt_tokens) || 0, output_tokens: (result.usage && result.usage.completion_tokens) || 0 },
  };
}

// Translates OpenAI SSE chunks into Anthropic SSE events. Returns helpers the
// server calls with each parsed chunk.
function streamTranslator(model) {
  let started = false, index = 0, open = false, outTokens = 0, finished = false;
  const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  function start() {
    if (started) return '';
    started = true;
    return event('message_start', { type: 'message_start', message: { id: 'msg_' + Math.random().toString(36).slice(2), type: 'message', role: 'assistant', model: model || 'logic-router', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  }
  function chunk(j) {
    let s = start();
    const choice = j.choices && j.choices[0] || {};
    const delta = choice.delta || {};
    if (delta.content) {
      if (!open) { open = true; s += event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }); }
      s += event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta.content } });
    }
    if (j.usage && j.usage.completion_tokens) outTokens = j.usage.completion_tokens;
    if (choice.finish_reason) {
      if (open) { s += event('content_block_stop', { type: 'content_block_stop', index }); open = false; index++; }
      s += event('message_delta', { type: 'message_delta', delta: { stop_reason: STOP[choice.finish_reason] || 'end_turn', stop_sequence: null }, usage: { output_tokens: outTokens } });
      s += event('message_stop', { type: 'message_stop' });
      finished = true;
    }
    return s;
  }
  function finish() {
    let s = start();
    if (open) { s += event('content_block_stop', { type: 'content_block_stop', index }); open = false; }
    if (!finished) {
      finished = true;
      s += event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outTokens } });
      s += event('message_stop', { type: 'message_stop' });
    }
    return s;
  }
  return { chunk, start, finish, get started() { return started; }, get finished() { return finished; } };
}

module.exports = { toOpenAI, fromOpenAI, streamTranslator, textOf };
