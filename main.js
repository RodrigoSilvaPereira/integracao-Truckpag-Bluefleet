'use strict';
const path = require('node:path');
const readline = require('node:readline/promises');
const { loadConfig } = require('./config');

async function launchBlueFleet(config) {
  const { chromium } = require('playwright');
  const { checkSession, vehiclePage } = require('./bluefleet');
  const options = { headless: false, viewport: { width: 1360, height: 900 }, locale: 'pt-BR' };
  if (process.platform === 'win32' && !process.env.BLUEFLEET_CHROMIUM) options.channel = 'msedge';
  const context = await chromium.launchPersistentContext(path.join(__dirname, '.bluefleet-api-profile'), options);
  let session = await checkSession(context, config.bluefleet_check_id || 19694);
  if (!session.authenticated) {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(vehiclePage(config.bluefleet_check_id || 19694), { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await rl.question('Sessao invalida. Faca login na BlueFleet e pressione ENTER: ');
    rl.close();
    session = await checkSession(context, config.bluefleet_check_id || 19694);
  }
  if (!session.authenticated) { await context.close(); throw new Error('Sessao BlueFleet nao autenticada'); }
  return context;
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
      console.log(JSON.stringify({ modo: config.modo, somenteLeitura: true, quantidade: rows.length, tarefas: rows }, null, 2));
    } finally { await db.close(); }
    return;
  }

  const { acquire, release } = require('./instance-lock');
  const { AuditStore } = require('./audit');
  const { Outbox } = require('./outbox');
  const { Mutex } = require('./mutex');
  const { Consumer } = require('./consumer');
  const { getCurrent, postHistorical } = require('./bluefleet');
  const { startServer } = require('./server');
  const lockFile = path.join(__dirname, '.bluefleet-api.lock');
  const lock = await acquire(lockFile);
  let context;
  let server;
  let consumer;
  let consumerPromise;
  let stopping = false;
  async function stop(exitCode = 0) {
    if (stopping) return;
    stopping = true;
    consumer?.stop();
    await consumerPromise?.catch(() => {});
    if (server) await new Promise(resolve => server.close(resolve));
    if (context) await context.close().catch(() => {});
    await db.close().catch(() => {});
    await release(lockFile, lock).catch(() => {});
    process.exitCode = exitCode;
  }
  try {
    context = await launchBlueFleet(config);
    const audit = new AuditStore(path.join(__dirname, '.bluefleet-api-data'));
    await audit.init();
    const mutex = new Mutex();
    const runtime = { config, context, audit, mutex };
    server = await startServer(runtime);
    const bluefleet = { getCurrent: expected => getCurrent(context, expected),
      postHistorical: (expected, payload) => postHistorical(context, expected, payload) };
    consumer = new Consumer({ db, bluefleet, outbox: new Outbox(path.join(__dirname, '.bluefleet-api-data', 'outbox')),
      mutex, config, audit });
    process.once('SIGINT', () => stop(0));
    process.once('SIGTERM', () => stop(0));
    console.log(`API em http://127.0.0.1:${config.api.porta}; consumidor KM_API_V1 ativo.`);
    consumerPromise = consumer.run();
    await consumerPromise;
    if (!stopping) await stop(0);
  } catch (err) { await stop(1); throw err; }
}

if (require.main === module) main().catch(err => { console.error(`Erro: ${err.message}`); process.exitCode = 1; });
module.exports = { main, launchBlueFleet };
