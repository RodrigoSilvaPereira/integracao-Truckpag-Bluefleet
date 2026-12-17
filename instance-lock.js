'use strict';
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

async function live(pid, created) {
  try { process.kill(pid, 0); }
  catch (err) { return err.code !== 'ESRCH'; }
  if (process.platform !== 'win32') return true;
  // Um PID iniciado depois do arquivo nao e seu dono. Em duvida preservar.
  try {
    const result = await promisify(execFile)('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
      `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],
    { windowsHide: true, timeout: 5000 });
    return !(Number(result.stdout) > created + 2000);
  } catch { return true; }
}

async function acquire(file) {
  const base = await fs.realpath(path.dirname(file));
  const key = createHash('sha256').update(path.join(base, path.basename(file)).toLowerCase()).digest('hex').slice(0, 32);
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\bf-' + key : path.join(os.tmpdir(), 'bf-' + key);
  const guard = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    guard.once('error', () => reject(new Error('INSTANCE_BUSY')));
    guard.listen(endpoint, resolve);
  });
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  let handle;
  try {
    let previous;
    try { previous = await fs.readFile(file, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (previous !== undefined) {
      const stat = await fs.stat(file);
      const value = previous.trim() ? JSON.parse(previous) : null;
      const pid = typeof value === 'number' ? value : value?.pid;
      if (value == null ? Date.now() - stat.mtimeMs < 30000 :
        !Number.isSafeInteger(pid) || pid <= 0 || await live(pid, stat.mtimeMs)) throw new Error('INSTANCE_BUSY');
      if (previous !== await fs.readFile(file, 'utf8')) throw new Error('LOCK_CHANGED');
      await fs.unlink(file);
    }
    handle = await fs.open(file, 'wx', 0o600);
    await handle.writeFile(owner);
    await handle.sync();
    return { guard, handle, owner, file };
  } catch (err) {
    await handle?.close().catch(() => {});
    guard.close();
    throw err;
  }
}

async function release(file, lock) {
  if (!lock || lock.file !== file || lock.released) return;
  lock.released = true;
  try {
    await lock.handle.close();
    if (await fs.readFile(file, 'utf8') === lock.owner) await fs.unlink(file);
  } finally { await new Promise(resolve => lock.guard.close(resolve)); }
}

module.exports = { acquire, release };
