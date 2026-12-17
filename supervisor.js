'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { fork } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { acquire, release } = require('./instance-lock');
const { logger } = require('./monitor');
const { DRAIN_MS } = require('./main');

function decision({ age, missed, phaseAge, inFlight }) {
  if (age < 90000 || missed < 4) return null;
  if (inFlight && phaseAge < 300000) return null;
  return 'UNRESPONSIVE';
}

async function inspect(port) {
  const response = await fetch(`http://127.0.0.1:${port}/health`,
    { signal: AbortSignal.timeout(4000), redirect: 'error' });
  const body = await response.json();
  if (response.status !== 200 || body.service !== 'bluefleet-api-local' || !body.metrics?.local) throw new Error('HEALTH');
  return body.metrics.local;
}

async function supervise({ root, entry, args = [], tick = 15000, wait = sleep, max = 6, log }) {
  const dir = path.join(root, '.bluefleet-api-data');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  log ||= logger(dir, 'supervisor');
  const maintenance = path.join(dir, 'maintenance.flag');
  const file = path.join(dir, 'supervisor.lock');
  const lock = await acquire(file);
  let restarts = 0;
  let failures = 0;
  let shutdown = false;
  let signal;
  const emit = (event, details = {}) => log.info(JSON.stringify({ at: new Date().toISOString(), event, restarts, ...details }));
  const stop = () => { shutdown = true; signal?.('MAINTENANCE'); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!shutdown && !fs.existsSync(maintenance)) {
      const start = performance.now();
      const child = fork(entry, args, { cwd: root, windowsHide: true,
        env: { ...process.env, BF_RESTARTS: String(restarts) }, stdio: ['ignore','ignore','ignore','ipc'] });
      let port, requested, timer, hard, checking = false, inFlight = false;
      let lastBeat = start, lastChange = start, previous, missed = 0;
      emit('CHILD_START');
      signal = reason => {
        if (requested) return;
        requested = reason;
        emit(reason);
        if (child.connected) child.send('stop', () => {});
        hard = setTimeout(() => {
          // Somente o filho desta execucao. Nunca procurar ou matar por PID de arquivo.
          if (child.exitCode == null && child.signalCode == null) {
            emit('FORCE_AFTER_DRAIN');
            child.kill('SIGKILL');
          }
        }, DRAIN_MS + 15000);
      };
      child.on('message', msg => {
        if (msg?.type !== 'heartbeat' || !Number.isInteger(msg.port)) return;
        port = msg.port;
        inFlight = msg.inFlight;
        lastBeat = performance.now();
      });
      async function poll() {
        if (requested || checking) return;
        if (fs.existsSync(maintenance)) return signal('MAINTENANCE');
        checking = true;
        try {
          const health = await inspect(port);
          if (requested) return;
          inFlight = health.inFlight;
          const now = performance.now();
          missed = 0;
          if (health.phaseSince !== previous) { previous = health.phaseSince; lastChange = now; }
          const stuck = now - lastChange >= 300000 && !['IDLE','STARTUP'].includes(health.phase);
          if (stuck || health.overdue) signal('STALLED_CONSUMER');
        } catch {
          if (requested) return;
          const age = performance.now() - start;
          const reason = decision({ age, missed: ++missed, phaseAge: performance.now() - lastChange, inFlight });
          if (reason) signal(performance.now() - lastBeat > 60000 ? 'UNRESPONSIVE' : 'HTTP_DOWN');
        } finally { checking = false; }
      }
      timer = setInterval(poll, tick);
      const result = await new Promise(resolve => {
        child.once('error', () => { if (!child.pid) resolve({ code: 1 }); });
        child.once('exit', (code, sig) => resolve({ code, sig }));
      });
      clearInterval(timer);
      clearTimeout(hard);
      const reason = requested;
      requested = 'EXITED';
      signal = null;
      emit('CHILD_EXIT', { code: result.code, signal: result.sig || null, reason: reason || 'PROCESS_EXIT' });
      if (shutdown || reason === 'MAINTENANCE' || fs.existsSync(maintenance) || (!reason && result.code === 0)) break;
      if (performance.now() - start >= 1800000) failures = 0;
      if (failures >= max) { emit('RESTART_LIMIT'); break; }
      const delay = Math.min(300000, 5000 * 2 ** failures++);
      restarts++;
      emit('RESTART_PENDING', { delay });
      for (let left = delay; left > 0 && !shutdown && !fs.existsSync(maintenance); left -= 1000) await wait(1000);
    }
    emit('SUPERVISION_ENDED');
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await release(file, lock);
  }
}

if (require.main === module) {
  const { loadConfig } = require('./config');
  Promise.resolve().then(() => {
    const config = loadConfig([]);
    if (config.modo !== 'db' || config.escrita_habilitada !== true) throw new Error('CONFIG');
    return supervise({ root: __dirname, entry: path.join(__dirname, 'main.js') });
  }).catch(() => { console.error('{"event":"SUPERVISOR_UNAVAILABLE"}'); process.exitCode = 1; });
}

module.exports = { supervise, decision };
