'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

class Outbox {
  constructor(dir) { this.dir = dir; }
  file(token) { return path.join(this.dir, `${token}.json`); }
  async init() { await fs.mkdir(this.dir, { recursive: true, mode: 0o700 }); }
  async put(message) {
    await this.init();
    const target = this.file(message.token);
    const temp = `${target}.${process.pid}.tmp`;
    const handle = await fs.open(temp, 'w', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(message)}\n`, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temp, target);
  }
  async list() {
    await this.init();
    const names = (await fs.readdir(this.dir)).filter(name => /^[0-9a-f-]{36}\.json$/i.test(name));
    const result = [];
    for (const name of names) result.push(JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8')));
    return result;
  }
  async remove(token) {
    try { await fs.unlink(this.file(token)); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

module.exports = { Outbox };
