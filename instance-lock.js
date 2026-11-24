'use strict';
const fs = require('node:fs/promises');

async function acquire(file) {
  async function create() {
    const handle = await fs.open(file, 'wx', 0o600);
    await handle.writeFile(String(process.pid));
    return handle;
  }
  try { return await create(); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const pid = Number(await fs.readFile(file, 'utf8').catch(() => '0'));
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch (check) { if (check.code === 'EPERM') alive = true; }
    }
    if (alive) throw new Error(`Outra instancia esta ativa (PID ${pid})`);
    await fs.unlink(file).catch(unlink => { if (unlink.code !== 'ENOENT') throw unlink; });
    return create();
  }
}

async function release(file, handle) {
  await handle?.close().catch(() => {});
  await fs.unlink(file).catch(err => { if (err.code !== 'ENOENT') throw err; });
}

module.exports = { acquire, release };
