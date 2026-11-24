'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

class AuditStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'auditoria.jsonl');
    this.lastByKey = new Map();
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    let text;
    try { text = await fs.readFile(this.file, 'utf8'); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); }
      catch { throw new Error('Arquivo de auditoria JSONL inconsistente; nao iniciar para proteger idempotencia'); }
      if (entry.idempotencyKey) this.lastByKey.set(entry.idempotencyKey, entry);
    }
  }

  get(key) { return key ? this.lastByKey.get(key) : null; }

  async record(entry) {
    const line = JSON.stringify({ ...entry, recordedAt: new Date().toISOString() }) + '\n';
    await fs.appendFile(this.file, line, { encoding: 'utf8', mode: 0o600 });
    if (entry.idempotencyKey) this.lastByKey.set(entry.idempotencyKey, entry);
  }
}
module.exports = { AuditStore };
