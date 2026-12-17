'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');

class AuditStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'auditoria.jsonl');
    this.lastByKey = new Map();
    this.tail = Promise.resolve();
  }
  remember(entry) {
    const { idempotencyKey, state, requestSent, requestAccepted, kmBefore, kmAfter } = entry;
    if (!idempotencyKey) throw new Error('AUDIT_INVALID_KEY');
    this.lastByKey.set(idempotencyKey, { state, requestSent, requestAccepted, kmBefore, kmAfter });
  }
  async init() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    let handle;
    try { handle = await fs.open(this.file, 'r'); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }
    try {
      const { size } = await handle.stat();
      const last = Buffer.alloc(1);
      if (size) await handle.read(last, 0, 1, size - 1);
      this.separator = size && last[0] !== 10 ? '\n' : '';
      const lines = createInterface({ input: handle.createReadStream({ autoClose: false }), crlfDelay: Infinity });
      for await (const line of lines) if (line.trim()) this.remember(JSON.parse(line));
    } catch { throw new Error('AUDIT_CORRUPT'); }
    finally { await handle.close(); }
  }
  get(key) {
    if (this.failed) throw new Error('AUDIT_UNAVAILABLE');
    return key ? this.lastByKey.get(key) : null;
  }
  record(entry) {
    const write = this.tail.then(async () => {
      if (this.failed) throw new Error('AUDIT_UNAVAILABLE');
      const line = (this.separator || '') + JSON.stringify({ ...entry, recordedAt: new Date().toISOString() }) + '\n';
      const handle = await fs.open(this.file, 'a', 0o600);
      try { await handle.writeFile(line); await handle.sync(); }
      finally { await handle.close(); }
      this.separator = '';
      this.remember(entry);
    });
    this.tail = write.catch(() => { this.failed = true; });
    return write;
  }
}
module.exports = { AuditStore };
