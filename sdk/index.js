'use strict';
// Lightweight SDK client. Drop-in for Node 20+ (global fetch), no dependencies.
// const { createRouterClient } = require('./sdk');
// const lr = createRouterClient({ baseUrl: 'http://127.0.0.1:20129', apiKey: '...' });

function createRouterClient(opts = {}) {
  const baseUrl = (opts.baseUrl || process.env.LOGIC_ROUTER_URL || 'http://127.0.0.1:20129').replace(/\/+$/, '');
  const apiKey = opts.apiKey || process.env.LOGIC_ROUTER_KEY || '';
  const timeout = opts.timeout || 0;
  const headers = () => ({ 'content-type': 'application/json', ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}), ...(opts.headers || {}) });

  async function request(path, { method = 'GET', body, signal, raw } = {}) {
    const res = await fetch(baseUrl + path, {
      method, headers: headers(),
      body: body == null ? undefined : JSON.stringify(body),
      signal: signal || (timeout ? AbortSignal.timeout(timeout) : undefined),
    });
    if (raw) return res;
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error('logic-router HTTP ' + res.status + ': ' + (data && data.error ? (typeof data.error === 'object' ? data.error.message : data.error) : text.slice(0, 200)));
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  const client = {
    baseUrl,
    request,
    chat: (body, o = {}) => request('/v1/chat/completions', { method: 'POST', body, ...o }),
    async complete(prompt, o = {}) {
      const r = await client.chat({ model: o.model || 'auto', messages: [{ role: 'user', content: prompt }], ...(o.system ? { messages: [{ role: 'system', content: o.system }, { role: 'user', content: prompt }] } : {}) }, o);
      return r && r.choices && r.choices[0] && r.choices[0].message ? r.choices[0].message.content : r;
    },
    async *stream(body, o = {}) {
      const res = await request('/v1/chat/completions', { method: 'POST', body: { ...body, stream: true }, raw: true, ...o });
      if (!res.ok) throw new Error('logic-router HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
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
          try { yield JSON.parse(payload); } catch {}
        }
      }
    },
    models: () => request('/v1/models'),
    status: () => request('/api/status'),
    explain: (q, model = 'auto') => request('/api/explain?model=' + encodeURIComponent(model) + '&q=' + encodeURIComponent(q)),
    usage: () => request('/api/usage'),
    cache: () => request('/api/cache'),
  };
  return client;
}

module.exports = { createRouterClient };
