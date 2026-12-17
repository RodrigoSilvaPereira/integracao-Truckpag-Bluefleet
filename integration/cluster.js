'use strict';
const { execFile, spawn } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const { KmDatabase } = require('../database');

async function cluster(dir, schema, run) {
  if (schema.fingerprint !== '0934dfb07a0550343eb4f550049c0c6ea8c959448ad794aecd4e6051b35dafa9') throw Error('SCHEMA_REVIEW_REQUIRED');
  const holder = net.createServer();
  await new Promise(resolve => holder.listen(0, '127.0.0.1', resolve));
  const port = holder.address().port;
  await new Promise(resolve => holder.close(resolve));
  const data = path.join(dir, 'cluster');
  const key = path.join(dir, 'init');
  const opts = { host: '127.0.0.1', port, database: 'postgres', user: 'lab_' + randomBytes(8).toString('hex'),
    password: randomBytes(32).toString('hex'), ssl: false };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PG/i.test(k)));
  const command = (cmd, args) => exec(cmd, args, { cwd: dir, windowsHide: true, env, timeout: 60000 });
  await fs.writeFile(key, opts.password + '\n', { mode: 0o600, flag: 'wx' });
  try {
    await command('initdb', ['-D', data, '-U', opts.user, '--pwfile=' + key, '-A','scram-sha-256','--locale=C','-E','UTF8']);
  } finally { await fs.unlink(key); }
  const ctl = args => new Promise((resolve, reject) => {
    const child = spawn('pg_ctl', ['-D',data,'-w','-t','40',...args], {
      stdio: 'ignore', cwd: dir, env, windowsHide: true, timeout: 50000
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error('PG_CTL_' + code)));
  });
  const start = () => ctl(['-l',path.join(dir, 'pg.log'),'-o',`-h 127.0.0.1 -p ${port}`,'start']);
  const stop = () => ctl(['-m','fast','stop']);
  let db;
  try {
    await start();
    db = await connectLab(opts, data);
    await db.query('SET search_path=torre_controle,public;\n' + [...schema.ddl,...schema.functions].join(';\n'));
    await run({ db, data, opts, start, stop });
  } finally {
    await db?.close();
    if (await fs.stat(path.join(data, 'postmaster.pid')).catch(() => null)) await stop();
  }
}

async function connectLab(opts, data) {
  if (opts.host !== '127.0.0.1' || !/^lab_[0-9a-f]{16}$/.test(opts.user) || opts.database !== 'postgres') throw Error('NOT_LAB');
  const db = KmDatabase.create(opts);
  try {
    const result = (await db.query("SELECT current_setting('data_directory') AS dir, current_user AS role, inet_server_port() AS port")).rows[0];
    if (result.port !== opts.port || result.role !== opts.user || path.resolve(result.dir) !== path.resolve(data)) throw Error('NOT_LAB');
    return db;
  } catch (err) { await db.close(); throw err; }
}

module.exports = { cluster, connectLab };
