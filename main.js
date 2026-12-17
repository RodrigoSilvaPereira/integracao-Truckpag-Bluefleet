'use strict';
const path = require('node:path');
const { loadConfig } = require('./config');

async function launchBlueFleet() {
  const { chromium } = require('playwright');
  const options = { headless: false, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    viewport: { width: 1360, height: 900 }, locale: 'pt-BR' };
  if (process.platform === 'win32' && !process.env.BLUEFLEET_CHROMIUM) options.channel = 'msedge';
  return chromium.launchPersistentContext(path.join(__dirname, '.bluefleet-api-profile'), options);
}

async function main() {
  const config = loadConfig();
  if (config.modo === 'fixture') {
    const { runFixture } = require('./fixture');
    const output = await runFixture(config);
    console.log(`Fixture concluida: ${output.status}; POSTs simulados: ${output.posts_simulados}`);
    return;
  }

  const { KmDatabase } = require('./database');
  const db = KmDatabase.create(config.banco);
  if (config.modo === 'db-preview' || !config.escrita_habilitada) {
    try {
      const rows = await db.preview(20);
      const totais = {};
      for (const row of rows) totais[row.status] = (totais[row.status] || 0) + 1;
      console.log(JSON.stringify({ modo: config.modo, somenteLeitura: true, quantidade: rows.length, totais }));
    } finally { await db.close(); }
    return;
  }

  return runService({ config, db, launch: launchBlueFleet, root: __dirname });
}

const DRAIN_MS = 150000;

async function runService({ config, db, launch, root, onReady, drainMs = DRAIN_MS,
  forceExit = () => process.exit(2) }) {
  const { acquire, release } = require('./instance-lock');
  const { AuditStore } = require('./audit');
  const { Outbox } = require('./outbox');
  const { Mutex } = require('./mutex');
  const { Consumer } = require('./consumer');
  const { Readiness } = require('./readiness');
  const { startServer } = require('./server');
  const { Monitor, logger } = require('./monitor');
  const lockFile = path.join(root, '.bluefleet-api.lock');
  const dir = path.join(root, '.bluefleet-api-data');
  const log = logger(dir);
  const readiness = new Readiness({ launch, checkId: config.bluefleet_check_id || 19694, log, verifyFilter: true });
  const monitor = new Monitor({ db, health: readiness, log, dir, restarts: Number(process.env.BF_RESTARTS) || 0 });
  readiness.onFailure = code => { monitor.lastError = { code, at: new Date().toISOString() }; };
  let lock, server, consumer, heartbeat, sample, deadline;
  let stopping = false;
  let code = 0;
  function stop(reason, exitCode = 0) {
    code = Math.max(code, exitCode);
    if (stopping) return;
    stopping = true;
    consumer?.stop();
    readiness.stop();
    clearInterval(sample);
    readiness.report('STOP_REQUESTED', reason);
    deadline = setTimeout(() => {
      readiness.report('DRAIN_TIMEOUT', monitor.stage);
      forceExit();
    }, drainMs);
  }
  const interrupt = () => stop('MANUAL');
  const fatal = () => stop('FATAL', 1);
  const command = value => { if (value === 'stop') stop('SUPERVISOR'); };
  const disconnected = () => stop('SUPERVISOR_LOST', 1);
  const listeners = { SIGINT: interrupt, SIGTERM: interrupt, SIGBREAK: interrupt, SIGHUP: interrupt, message: command,
    disconnect: disconnected, uncaughtException: fatal, unhandledRejection: fatal };
  for (const [name, listener] of Object.entries(listeners)) process.on(name, listener);
  try {
    lock = await acquire(lockFile);
    const audit = new AuditStore(dir);
    await audit.init();
    const mutex = new Mutex();
    if (!stopping) server = await startServer({ config, readiness, audit, mutex, monitor, onError: fatal });
    if (!stopping) {
      consumer = new Consumer({ db, readiness, outbox: new Outbox(path.join(dir, 'outbox')),
        mutex, config, audit, monitor, log });
      const beat = () => {
        monitor.beat();
        if (process.connected) process.send({ type: 'heartbeat', inFlight: monitor.snapshot().local.inFlight,
          port: server.address()?.port }, () => {});
      };
      beat();
      heartbeat = setInterval(beat, 10000);
      if (db.diagnostics) {
        void monitor.sample();
        sample = setInterval(() => void monitor.sample(), 60000);
      }
      readiness.report('STARTING', 'STARTUP');
      onReady?.({ server, stop: interrupt, monitor, readiness });
      await consumer.run();
    }
  } catch (err) {
    const reason = err.code === 'EADDRINUSE' ? 'PORT_BUSY' : err.message === 'INSTANCE_BUSY'
      ? 'INSTANCE_BUSY' : err.message === 'AUDIT_CORRUPT' ? 'AUDIT_CORRUPT' : 'START_OR_RUN_ERROR';
    stop(reason, 1);
  } finally {
    stop('COMPLETE');
    clearInterval(heartbeat);
    clearInterval(sample);
    const attempt = async fn => {
      try { await fn(); } catch { code = 1; readiness.report('CLEANUP_ERROR', monitor.stage); }
    };
    if (server) await attempt(() => new Promise(resolve => server.close(resolve)));
    if (consumer?.pending) await attempt(() => consumer.outbox.put(consumer.pending));
    await attempt(() => readiness.close());
    await monitor.pending;
    await attempt(() => db.close());
    await attempt(() => release(lockFile, lock));
    clearTimeout(deadline);
    for (const [name, listener] of Object.entries(listeners)) process.off(name, listener);
    readiness.report(code ? 'STOPPED_WITH_ERROR' : 'STOPPED', monitor.stage);
  }
  return code;
}

if (require.main === module) main().then(code => { process.exitCode = code || 0; }).catch(() => {
  console.error(JSON.stringify({ event: 'PROCESS_ERROR' }));
  process.exitCode = 1;
});
module.exports = { main, launchBlueFleet, runService, DRAIN_MS };
