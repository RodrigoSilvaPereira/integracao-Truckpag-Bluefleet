'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const STATES = new Set(['AJUSTADO','JA_ALINHADO','REVISAO','ERRO_TEMPORARIO','AGUARDANDO_RECONCILIACAO']);

function problem(code) { return Object.assign(new Error(code), { code }); }
function validate(message, token) {
  if (!TOKEN.test(token) || message?.token !== token || !STATES.has(message.status)
    || !message.result || typeof message.result !== 'object' || Array.isArray(message.result)
    || (message.error != null && typeof message.error !== 'string')) throw problem('OUTBOX_CORRUPT');
}

class Outbox {
  constructor(dir) { this.dir = dir; this.staged = new Map(); }
  file(token) {
    if (!TOKEN.test(token)) throw problem('OUTBOX_CORRUPT');
    return path.join(this.dir, `${token}.json`);
  }
  async init() { await fs.mkdir(this.dir, { recursive: true, mode: 0o700 }); }
  async read(file, token) {
    let message;
    try { message = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (err) { if (err instanceof SyntaxError) throw problem('OUTBOX_CORRUPT'); throw err; }
    validate(message, token);
    return message;
  }
  async publish(temp, message) {
    const target = this.file(message.token);
    // Hard link atomico no mesmo volume. Nunca sobrescrever uma tentativa diferente.
    try { await fs.link(temp, target); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const prior = await this.read(target, message.token);
      if (!isDeepStrictEqual(prior, message)) throw problem('OUTBOX_CONFLICT');
    }
    await fs.unlink(temp);
  }
  async put(message) {
    await this.init();
    validate(message, message.token);
    const existing = this.staged.get(message.token);
    if (existing) {
      if (!isDeepStrictEqual(existing.message, JSON.parse(JSON.stringify(message)))) throw problem('OUTBOX_CONFLICT');
      await this.publish(existing.temp, existing.message);
      this.staged.delete(message.token);
      return;
    }
    const temp = `${this.file(message.token)}.${randomUUID()}.tmp`;
    const handle = await fs.open(temp, 'wx', 0o600);
    const text = JSON.stringify(message);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    const stored = JSON.parse(text);
    this.staged.set(message.token, { temp, message: stored });
    await this.publish(temp, stored);
    this.staged.delete(message.token);
  }
  async scan() {
    await this.init();
    const names = await fs.readdir(this.dir);
    const messages = [];
    const problems = [];
    const blocked = new Set();
    for (const name of names.filter(n => n.endsWith('.tmp'))) {
      const token = name.split('.')[0];
      const temp = path.join(this.dir, name);
      try {
        if (!name.startsWith(token + '.json.')) throw problem('OUTBOX_CORRUPT');
        const message = await this.read(temp, token);
        const handle = await fs.open(temp, 'r+');
        try { await handle.sync(); } finally { await handle.close(); }
        await this.publish(temp, message);
      } catch (err) { blocked.add(token); problems.push(err); }
    }
    for (const name of await fs.readdir(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const token = name.slice(0, -5);
      if (blocked.has(token)) continue;
      try { messages.push(await this.read(this.file(token), token)); }
      catch (err) { problems.push(err); }
    }
    return { messages, problems };
  }
  async list() {
    const { messages, problems } = await this.scan();
    if (problems.length) throw problems[0];
    return messages;
  }
  async quarantine(token) {
    const dir = path.join(this.dir, 'quarantine');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.rename(this.file(token), path.join(dir, `${token}.EXPIRED_NO_POST.${Date.now()}.${randomUUID()}.json`));
  }
  async remove(token) { await fs.unlink(this.file(token)); }
}

module.exports = { Outbox };
