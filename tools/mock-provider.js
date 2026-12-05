#!/usr/bin/env node
'use strict';
// Deterministic mock upstream for tests and demos. Speaks enough of the
// OpenAI API (chat, embeddings, models) to exercise the router, and can be
// scripted to fail, hang or cut a stream.
const http = require('node:http');

function createMockServer(opts = {}) {
  const m = {
    plan: [],
    cfg: { slowMs: 0, omitDone: false, streamChunks: ['Hello', ' from', ' mock'] },
    requests: 0, lastBody: null, lastHeaders: null, log: [],
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch {}
      if (req.url === '/control' && req.method === 'POST') {
        if (Array.isArray(body.plan)) m.plan = body.plan.slice();
        if (body.cfg) Object.assign(m.cfg, body.cfg);
        if (body.reset) { m.requests = 0; m.lastBody = null; m.log = []; }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, plan: m.plan, cfg: m.cfg, requests: m.requests }));
      }
      if (req.url === '/last') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ requests: m.requests, body: m.lastBody, headers: m.lastHeaders, log: m.log }));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }, { id: 'mock-embed', object: 'model' }] }));
      }
      if (req.url === '/v1/embeddings' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }], model: body.model, usage: { prompt_tokens: 3, total_tokens: 3 } }));
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        m.requests++;
        m.lastBody = body; m.lastHeaders = req.headers;
        const mode = m.plan.length ? m.plan.shift() : 'ok';
        m.log.push(mode);
        if (mode === '429') { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' }); return res.end(JSON.stringify({ error: { message: 'rate limited' } })); }
        if (mode === '500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'boom' } })); }
        if (mode === 'drop') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
          setTimeout(() => res.destroy(), 20);
          return;
        }
        const reply = () => {
          if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            for (const part of m.cfg.streamChunks) {
              res.write('data: ' + JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }) + '\n\n');
            }
            res.write('data: ' + JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }) + '\n\n');
            if (!m.cfg.omitDone) res.write('data: [DONE]\n\n');
            return res.end();
          }
          const content = mode === 'badjson'
            ? 'this is definitely not json'
            : JSON.stringify({ ok: true, reply: 'mock reply for ' + (body.model || 'unknown') });
          const message = { role: 'assistant', content };
          if (m.cfg.toolCall) {
            message.content = null;
            message.tool_calls = [{ id: 'call_1', type: 'function', function: { name: m.cfg.toolCall.name, arguments: m.cfg.toolCall.arguments } }];
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ id: 'mock', object: 'chat.completion', model: body.model, choices: [{ index: 0, message, finish_reason: m.cfg.toolCall ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } }));
        };
        if (mode === 'slow') return setTimeout(reply, m.cfg.slowMs);
        return reply();
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(opts.port || 0, '127.0.0.1', () => {
      m.port = server.address().port;
      m.baseUrl = `http://127.0.0.1:${m.port}/v1`;
      m.close = () => new Promise((r) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(r); });
      m.reset = () => { m.plan = []; m.requests = 0; m.log = []; m.lastBody = null; m.cfg = { slowMs: 0, omitDone: false, streamChunks: ['Hello', ' from', ' mock'] }; };
      resolve(m);
    });
  });
}

if (require.main === module) {
  const PORT = Number(process.env.MOCK_PORT || 20190);
  createMockServer({ port: PORT }).then((m) => {
    console.log('mock provider on ' + m.baseUrl);
    console.log('control: POST /control {"plan":["429","ok"],"cfg":{"slowMs":500}}');
  });
}

module.exports = { createMockServer };
