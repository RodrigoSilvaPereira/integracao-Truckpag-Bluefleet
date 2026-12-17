'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Lease } = require('../lease');
const { KmDatabase, dbReason } = require('../database');
const { EventEmitter } = require('node:events');

test('lease unico, renovacao prolonga prazo inicial e parada aguarda confirmacao', async () => {
  let time = 0;
  let resolve;
  let calls = 0;
  const db = { renew: () => new Promise(done => { calls++; resolve = done; }) };
  const lease = new Lease(db, { deadline: 180000 }, 180, () => time);
  time = 30000;
  const renewal = lease.renew();
  assert.equal(lease.renew(), renewal);
  const drain = lease.stop();
  await Promise.resolve();
  assert.equal(calls, 1);
  resolve(true);
  await drain;
  time = 190000;
  assert.equal(lease.valid(), true);
  time = 210000;
  assert.equal(lease.valid(), false);
  assert.equal(lease.renew(), undefined);
});

test('renovacao recusada ou incerta nunca prorroga prazo', async () => {
  for (const reason of ['LEASE_REFUSED', 'LEASE_UNCERTAIN']) {
    const lease = new Lease({ renew: async () => {
      if (reason === 'LEASE_UNCERTAIN') throw new Error('timeout');
      return false;
    } }, { deadline: 180000 }, 180, () => 100);
    await lease.renew();
    assert.equal(lease.reason, reason);
    assert.equal(lease.valid(), false);
    assert.equal(lease.deadline, 180000);
    await lease.stop();
  }
});

test('pool classifica erro ocioso, timeout e conflito sem repetir operacao', async () => {
  const pool = new EventEmitter();
  let attempts = 0;
  pool.query = async () => { attempts++; throw new Error('Query read timeout'); };
  const db = new KmDatabase(pool);
  pool.emit('error', { code: '08006' });
  assert.equal(db.failures, 1);
  await assert.rejects(db.reserve('test', 180));
  assert.equal(db.lastError, 'DB_TIMEOUT');
  assert.equal(attempts, 1);
  assert.equal(dbReason({ code: '23505' }), 'DB_UNIQUE_CONFLICT');
  pool.query = async () => ({ rows: [] });
  await db.preview();
  assert.equal(db.failures, 0);
});

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Outbox } = require('../outbox');
const { AuditStore } = require('../audit');
const { Consumer } = require('../consumer');
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-lab-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true, maxRetries: 3 }));
  return dir;
}
const message = () => ({ token: randomUUID(), status: 'ERRO_TEMPORARIO', result: { requestSent: false }, error: 'TIMEOUT' });

test('temporario integro e replay identico preservam uma mensagem, colisao bloqueia', async t => {
  const out = new Outbox(await temp(t));
  const item = message();
  await fs.writeFile(out.file(item.token) + '.1.tmp', JSON.stringify(item));
  assert.deepEqual(await out.list(), [item]);
  await out.put(item);
  await assert.rejects(out.put({ ...item, error: 'CONFLICT' }), /OUTBOX_CONFLICT/);
  assert.deepEqual(JSON.parse(await fs.readFile(out.file(item.token))), item);
  await assert.rejects(out.list(), /OUTBOX_CONFLICT/);
  assert.throws(() => out.file('../escape'), /OUTBOX_CORRUPT/);
});

test('corrupcao e temporario parcial preservados sem impedir entregas independentes', async t => {
  const outbox = new Outbox(await temp(t));
  const corrupt = outbox.file(randomUUID());
  const partial = outbox.file(randomUUID()) + '.2.tmp';
  for (const file of [corrupt, partial]) await fs.writeFile(file, '{');
  await outbox.put(message());
  let finishes = 0;
  const consumer = new Consumer({ outbox, db: { finish: async () => { finishes++; return true; } } });
  await assert.rejects(consumer.deliverOutbox(), /OUTBOX_CORRUPT/);
  assert.equal(finishes, 1);
  for (const file of [corrupt, partial]) assert.equal(await fs.readFile(file, 'utf8'), '{');
});

test('quarentena exige expiracao comprovada e ausencia inequívoca de POST', async t => {
  const outbox = new Outbox(await temp(t));
  const safe = message();
  const protectedItem = { ...message(), status: 'AGUARDANDO_RECONCILIACAO', result: { requestSent: 'POSSIVEL' } };
  await outbox.put(safe);
  await outbox.put(protectedItem);
  const db = { finish: async () => false, expiredWithoutPost: async token => token === safe.token };
  await assert.rejects(new Consumer({ db, outbox }).deliverOutbox(), /OUTBOX_CONFLICT/);
  assert.deepEqual(await outbox.list(), [protectedItem]);
  const dir = path.join(outbox.dir, 'quarantine');
  const [name] = await fs.readdir(dir);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, name))), safe);
});

test('ENOSPC mantem resultado em memoria e impede reserva ate persistencia', async () => {
  const pending = message();
  const outbox = { put: async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } };
  const consumer = new Consumer({ outbox, config: { intervalo_segundos: 30 } });
  consumer.pending = pending;
  await assert.rejects(consumer.cycle(), /ENOSPC/);
  assert.deepEqual(consumer.pending, pending);
});

test('auditoria serializa gravacoes e bloqueia reinicio com JSON truncado', async t => {
  const dir = await temp(t);
  const audit = new AuditStore(dir);
  await audit.init();
  await Promise.all(Array.from({ length: 20 }, (_, i) => audit.record({ idempotencyKey: String(i), state: 'POST_STARTED' })));
  const restarted = new AuditStore(dir);
  await restarted.init();
  assert.equal(restarted.lastByKey.size, 20);
  await fs.appendFile(audit.file, '{');
  await assert.rejects(new AuditStore(dir).init(), /AUDIT_CORRUPT/);
});

const { acquire, release } = require('../instance-lock');
test('lock disputa simultanea, PID morto, lock vazio e substituicao por outro dono', async t => {
  const file = path.join(await temp(t), 'test.lock');
  await fs.writeFile(file, '');
  await assert.rejects(acquire(file), /INSTANCE_BUSY/);
  await fs.writeFile(file, '2147483646');
  const attempts = await Promise.allSettled([acquire(file), acquire(file)]);
  const winners = attempts.filter(x => x.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const owner = winners[0].value;
  await fs.writeFile(file, String(process.pid));
  await release(file, owner);
  assert.equal(await fs.readFile(file, 'utf8'), String(process.pid));
  await assert.rejects(acquire(file), /INSTANCE_BUSY/);
});

const { Monitor, logger } = require('../monitor');
const { Readiness } = require('../readiness');
const { supervise, decision } = require('../supervisor');
const { runService } = require('../main');
const http = require('node:http');

test('alertas locais deduplicados, tendencia, estimativa e resolucao', async () => {
  let now = 0;
  const logs = [];
  const log = { info: line => logs.push(JSON.parse(line)) };
  const data = { backlog: 5, eligible: 3, reconciliation: 1, counters: 1, duplicates: 0,
    over_limit: 0, gaps: 0, expired: 0, inconsistent: 0 };
  const monitor = new Monitor({ now: () => now, log, health: new Readiness({ log }),
    db: { diagnostics: async () => data } });
  for (let i = 0; i <= 10; i++) { data.backlog++; await monitor.sample(); now += 60000; }
  for (const code of ['NO_PROGRESS','COUNTER_ANOMALY','BACKLOG_GROWING','PENDING_RECONCILIATION']) {
    assert.equal(logs.filter(line => line.code === code).length, 1);
  }
  data.backlog = 3;
  data.counters = 0;
  monitor.completed('AJUSTADO');
  await monitor.sample();
  assert.ok(logs.some(line => line.code === 'COUNTER_ANOMALY' && line.event === 'RESOLVED'));
  assert.equal(monitor.snapshot().local.estimatedDrainMinutes, 11);
});

test('rotacao conserva arquivos transacionais', async t => {
  const dir = await temp(t);
  const log = logger(dir, 'test', 4);
  await fs.writeFile(path.join(dir, 'auditoria.jsonl'), 'evidence');
  for (let i = 0; i < 8; i++) log.info('{"event":"TEST"}');
  assert.equal((await fs.readdir(dir)).length, 5);
  assert.equal(await fs.readFile(path.join(dir, 'auditoria.jsonl'), 'utf8'), 'evidence');
});

test('watchdog ignora pausa saudavel e operacao em andamento', () => {
  assert.equal(decision({ age: 9000000, missed: 0 }), null);
  assert.equal(decision({ age: 9000000, missed: 5, phaseAge: 100000, inFlight: true }), null);
  assert.equal(decision({ age: 120000, missed: 5 }), 'UNRESPONSIVE');
});

test('supervisor real reinicia filho sintetico com atraso, limita falhas e respeita manutencao', async t => {
  const root = await temp(t);
  const entry = path.join(root, 'child.js');
  const events = [];
  const log = { info: line => events.push(JSON.parse(line)) };
  const options = { root, entry, log, tick: 10, max: 2, wait: async () => {} };
  await fs.writeFile(entry, 'process.exit(1)');
  await supervise(options);
  assert.deepEqual(events.filter(e => e.delay).map(e => e.delay), [5000,10000]);
  assert.equal(events.at(-2).event, 'RESTART_LIMIT');
  await fs.writeFile(entry, `require('fs').writeFileSync('.bluefleet-api-data/maintenance.flag','stop');
    process.on('message', msg => { if (msg==='stop') process.exit(0); });`);
  await supervise(options);
  assert.equal(events.at(-2).reason, 'MAINTENANCE');
  assert.equal(events.at(-2).restarts, 0);
});

test('falha de bind e parada na inicializacao liberam lock e pool sem reserva', async t => {
  const root = await temp(t);
  const server = http.createServer();
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  let closes = 0, launched = 0, reserves = 0;
  const db = { close: async () => { closes++; }, reserve: async () => { reserves++; } };
  const opts = { root, db, config: { api: { porta: server.address().port } },
    launch: async () => { launched++; } };
  assert.equal(await runService(opts), 1);
  opts.config.api.porta = 0;
  assert.equal(await runService({ ...opts, onReady: ({ stop }) => stop() }), 0);
  assert.equal(closes, 2);
  assert.equal(launched + reserves, 0);
  await assert.rejects(fs.stat(path.join(root,'.bluefleet-api.lock')), { code: 'ENOENT' });
});

test('duas falhas de escrita em veiculos distintos com GET saudavel exigem verificacao', async () => {
  const html = '<div class="pr-3 d-inline"><strong>Placa:</strong><span class="text-header-normal">TST1A01</span></div>' +
    '<section><h2>Utilização</h2><div class="form-group"><label class="form-label">Km confirmada:</label>' +
    '<span class="form-data">10</span></div><div class="form-group"><label class="form-label">Confirmada em:</label>' +
    '<span class="form-data">18/11/2026 10:00</span></div></section>';
  const ctx = Object.assign(new EventEmitter(), { browser: () => null, request: {
    get: async () => ({ status: () => 200, headers: () => ({}), text: async () => html }),
    post: async () => ({ status: () => 503, headers: () => ({}), json: async () => ({}) })
  } });
  const health = new Readiness({ launch: async () => ctx, log: { info() {} }, checkId: 1 });
  for (const vehicleId of [1,1,2]) {
    assert.ok(await health.check());
    const use = health.acquire();
    await use.postHistorical({ vehicleId }, {});
    use.release();
    use.release();
    assert.equal(health.active, 0);
    await assert.rejects(use.getCurrent({ vehicleId }));
  }
  assert.equal(await health.check(), false);
  assert.equal(health.reason, 'WRITE_PATH_UNAVAILABLE');
  assert.equal(health.acquire(), null);
});

test('parada durante POST confirma leitura e entrega antes de sair', async () => {
  const task = { vehicle_id: 1, placa: 'TST1A01', km: 200, chave_evento: 'synthetic:123',
    reserva_token: randomUUID(), reserva_ate: '2099-01-01T00:00:00Z' };
  let sent = 0, finished;
  const consumer = new Consumer({ config: { lease_segundos: 180 }, mutex: new (require('../mutex').Mutex)(),
    outbox: { put: async () => {}, remove: async () => {} },
    db: { beginPost: async () => true, finish: async m => { finished = m; return true; } },
    bluefleet: {
      getCurrent: async () => ({ vehicleId: 1, placa: task.placa, vehicleStatusName: 'LOCADO', odometroAtual: sent ? 200 : 100 }),
      postHistorical: async () => { sent++; consumer.stop(); return { accepted: true }; }
    } });
  await consumer.process(task);
  assert.equal(sent, 1);
  assert.equal(finished.status, 'AJUSTADO');
});

test('parada enquanto confirma marcador nao envia e mantem reconciliacao', async () => {
  let sent = 0;
  const consumer = new Consumer({ config: { lease_segundos: 180 }, mutex: new (require('../mutex').Mutex)(),
    outbox: { put: async () => {}, remove: async () => {} },
    db: { beginPost: async () => { consumer.stop(); return true; }, finish: async () => true },
    bluefleet: {
      getCurrent: async () => ({ vehicleId: 1, placa: 'TST1A01', vehicleStatusName: 'LOCADO', odometroAtual: 100 }),
      postHistorical: async () => { sent++; }
    } });
  const result = await consumer.process({ vehicle_id: 1, placa: 'TST1A01', km: 200, chave_evento: 'synthetic:123',
    reserva_token: randomUUID(), reserva_ate: '2099-01-01T00:00:00Z' });
  assert.equal(sent, 0);
  assert.equal(result.status, 'AGUARDANDO_RECONCILIACAO');
});

test('pool inacessivel bloqueia admissao antes da reserva', async () => {
  let calls = 0;
  const db = { ping: async () => { throw new Error('offline'); }, reserve: async () => { calls++; } };
  const consumer = new Consumer({ db, outbox: { list: async () => [] }, readiness: new Readiness({}),
    config: { intervalo_segundos: 30 } });
  await assert.rejects(consumer.cycle(), /offline/);
  assert.equal(calls, 0);
});

test('queda abrupta do dono libera guarda nativa e recupera lock obsoleto', async t => {
  const root = await temp(t);
  const file = path.join(root, 'owned.lock');
  const entry = path.join(root, 'owner.js');
  await fs.writeFile(entry, `require(${JSON.stringify(require.resolve('../instance-lock'))})
    .acquire(${JSON.stringify(file)}).then(() => process.send('ready'));`);
  const child = require('node:child_process').fork(entry, [], { windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    const ready = new Promise(resolve => child.once('message', resolve));
    assert.equal(await Promise.race([ready,exited]), 'ready');
    await assert.rejects(acquire(file), /INSTANCE_BUSY/);
  } finally {
    if (child.exitCode == null) child.kill('SIGKILL');
    await exited;
  }
  await release(file, await acquire(file));
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('parada durante reserva conclui pelo token original e nao emite POST', async () => {
  const health = new Readiness({ log: { info() {} } });
  health.generation = { context: {}, closed: false };
  health.state = 'READY';
  health.reason = null;
  health.validUntil = health.now() + 30000;
  let finished;
  const task = { vehicle_id: 1, placa: 'TST1A01', km: 200, chave_evento: 'synthetic:123',
    reserva_token: randomUUID(), reserva_ate: '2099-01-01T00:00:00Z' };
  const consumer = new Consumer({ readiness: health, config: { lease_segundos: 180, intervalo_segundos: 30 },
    mutex: new (require('../mutex').Mutex)(), outbox: { list: async () => [], put: async () => {}, remove: async () => {} },
    db: { reserve: async () => { consumer.stop(); return task; }, finish: async msg => { finished = msg; return true; } } });
  await consumer.cycle();
  assert.equal(finished.token, task.reserva_token);
  assert.equal(finished.status, 'ERRO_TEMPORARIO');
  assert.equal(finished.result.requestSent, false);
});
