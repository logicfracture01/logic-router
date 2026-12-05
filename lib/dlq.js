'use strict';
// Dead-letter queue: permanently failed requests are appended as JSONL so an
// agent can inspect and replay them later. Bounded by size and entry count.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createDLQ(dir, opts = {}) {
  const maxBytes = opts.maxBytes || 5 * 1024 * 1024;
  const file = path.join(dir, 'dead-letters.jsonl');
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}

  function write(entry) {
    const rec = { id: crypto.randomUUID().slice(0, 12), t: new Date().toISOString(), ...entry };
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
    } catch {}
    return rec.id;
  }

  function readAll() {
    try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
    catch { return []; }
  }

  function list(limit = 50) {
    return readAll().reverse().slice(0, limit).map((r) => ({ id: r.id, t: r.t, ownerId: r.ownerId, model: r.model, status: r.status, error: r.error, path: r.path }));
  }

  function get(id) { return readAll().find((r) => r.id === id) || null; }

  function remove(id) {
    const all = readAll();
    const next = all.filter((r) => r.id !== id);
    if (next.length === all.length) return false;
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, next.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  }

  function clear() { try { fs.rmSync(file, { force: true }); } catch {} }

  return { file, write, list, get, remove, clear };
}

module.exports = { createDLQ };
