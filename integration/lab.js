'use strict';
// Executar explicitamente. Apenas leitura do catalogo na origem. Escritas restritas ao cluster efemero.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { fork } = require('node:child_process');
const { chromium } = require('playwright');
const { catalog } = require('./catalog');
const { cluster } = require('./cluster');
const { Consumer } = require('../consumer');
const { AuditStore } = require('../audit');
const { Mutex } = require('../mutex');
const { Outbox } = require('../outbox');
const { Readiness } = require('../readiness');

function event(i, id = 1) {
  const item = { vehicle_id: id, placa: 'TST1A01', transacao_id: String(i), km: 100 + i,
    leitura_em: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() };
  return { ...item, classe: 'CANDIDATO', motivo: 'TEST', detalhes: {}, origem_snapshot: {},
    tarefa: { ...item, validado: true, origem: 'INCREMENTAL', versao_origem: 'ROTINA_KM_V1',
      evidencias: { regra: 'ROTINA_KM_V1', referencia: 'CONFIRMADO' } } };
}

async function publish(db, rows) {
  const payload = { versao: 'ROTINA_KM_V1', publicar: true, avaliado_em: new Date().toISOString(),
    total_eventos: rows.length, total_veiculos: 1, resumo: {}, sementes: [], avaliacoes: rows };
  return (await db.query('SELECT torre_controle.torre__km_rotina_processar($1::jsonb) AS response',
    [JSON.stringify(payload)])).rows[0].response;
}

function concurrent({ opts, data }) {
  return new Promise((resolve, reject) => {
    const worker = fork(path.join(__dirname,'worker.js'), [], { windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'] });
    let result;
    worker.once('message', msg => { result = msg; });
    worker.once('error', reject);
    worker.once('exit', status => status || !result ? reject(Error('WORKER_FAILED')) : resolve(result.task));
    worker.send({ opts, data });
  });
}

async function simulator(dir, db) {
  let km = 100, posts = 0, launches = 0, now = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST') {
      let body = '';
      for await (const part of req) body += part;
      const payload = JSON.parse(body);
      posts++;
      if (payload.updateLastOdometer !== true || payload.currentOdometer <= km) {
        res.writeHead(400);
        return res.end('{}');
      }
      km = payload.currentOdometer;
      return res.end(JSON.stringify({ isSuccess: true, code: 'SUCCESS' }));
    }
    if (req.url.startsWith('/component/vehicle/filter')) {
      return res.end(JSON.stringify({ data: [{ id: 1, licensePlate: 'TST1A01', vehicleStatusName: 'LOCADO' }] }));
    }
    res.end(`<div class="pr-3 d-inline"><strong>Placa:</strong><span class="text-header-normal">TST-1A01</span></div>
      <section><h2>Utilização</h2><div class="form-group"><label class="form-label">Km confirmada:</label>
      <span class="form-data">${km}</span></div><div class="form-group"><label class="form-label">Confirmada em:</label>
      <span class="form-data">18/11/2026 10:00</span></div></section>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const local = url => { const u = new URL(url); return base + u.pathname + u.search; };
  const launch = async () => {
    const context = await chromium.launchPersistentContext(path.join(dir,'edge'), {
      channel: 'msedge', headless: true, timeout: 30000, serviceWorkers: 'block',
      args: ['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
    });
    launches++;
    // Encaminhar apenas caminho, metodo e corpo ao servidor sintetico local.
    return {
      browser: () => context.browser(), once: (...args) => context.once(...args),
      close: () => context.close(), isClosed: () => context.isClosed(),
      request: {
        get: url => context.request.get(local(url), { timeout: 5000, maxRedirects: 0 }),
        post: (url, options) => context.request.post(local(url), { timeout: 5000, maxRedirects: 0, data: options.data })
      }
    };
  };
  const health = new Readiness({ launch, checkId: 1, log: { info() {} }, now: () => now,
    random: () => 0.5, verifyFilter: true });
  const audit = new AuditStore(dir);
  const outbox = new Outbox(path.join(dir,'outbox'));
  const consumer = new Consumer({ readiness: health, db, audit, outbox, mutex: new Mutex(),
    config: { agente: 'test', lease_segundos: 180, intervalo_segundos: 30 } });
  try {
    await audit.init();
    await publish(db, [event(10), event(11)]);
    assert.ok(await health.check(), 'EDGE_PROBE_' + health.reason);
    await health.generation.context.close();
    for (let i = 0; i < 300 && now < 7200000; i++) {
      // Browser indisponivel. Conferir que a pausa impede reservas mesmo com fila real.
      const backup = health.launch;
      health.launch = async () => { throw Error('offline'); };
      const delay = await consumer.cycle();
      health.launch = backup;
      now += delay;
      if (i === 5) await publish(db, [event(12)]);
    }
    assert.ok(now >= 7200000);
    assert.equal(health.counts.reservations, 0);
    assert.equal(posts, 0);
    assert.equal((await db.diagnostics()).backlog, 4);
    now = Math.max(now, health.nextCheck);
    for (let i = 0; i < 8 && (await db.diagnostics()).eligible; i++) {
      now += await consumer.cycle();
      if (!i) await publish(db, [event(13)]);
    }
    assert.equal(posts, 4);
    assert.equal(km, 113);
    assert.equal(launches, 2);
    assert.equal(health.counts.reservations, 4);
    assert.deepEqual(await outbox.list(), []);
    assert.equal((await db.diagnostics()).backlog, 1);
  } finally {
    await health.close();
    await new Promise(resolve => server.close(resolve));
  }
}

async function scenarios(t, dir, lab) {
  const { db } = lab;
  const expire = token => db.query("UPDATE torre_controle.torre__km_api_fila SET reserva_ate=now()-interval '1 second' WHERE reserva_token=$1",[token]);
  const reserve = () => db.reserve('lab',180);
  const pair = [event(1),event(2)];
  assert.equal((await publish(db,pair)).enfileirados, 2);
  assert.equal((await publish(db,pair)).ja_existentes_na_publicacao, 2);
  const races = (await Promise.all([concurrent(lab), concurrent(lab)])).filter(Boolean);
  assert.equal(races.length, 1);
  const first = races[0];
  assert.equal(first.km, 101);
  assert.ok(await db.renew(first.reserva_token, 180));
  assert.ok(await db.beginPost(first.reserva_token, 99));
  assert.equal(await db.beginPost(first.reserva_token, 99), false);
  const accepted = { token: first.reserva_token, status: 'AJUSTADO', error: null, result: {
    requestSent: true, requestAccepted: true, verifiedCurrent: true, kmAfter: 101, historicalRecordVerified: false } };
  const outbox = new Outbox(path.join(dir,'replay'));
  await outbox.put(accepted);
  assert.ok(await db.finish(accepted));
  // Queda apos commit e antes da remocao.
  await new Consumer({ db, outbox: new Outbox(outbox.dir) }).deliverOutbox();
  assert.deepEqual(await outbox.list(), []);
  t.diagnostic('Publicacao incremental, deduplicacao, dois processos, renovacao, marcador e replay OK');
  const second = await reserve();
  assert.equal(second.km, 102);
  await expire(second.reserva_token);
  assert.equal(await db.renew(second.reserva_token,180), false);
  assert.equal(await db.beginPost(second.reserva_token,101), false);
  const retry = await reserve();
  assert.equal(retry.tentativas, 2);
  await outbox.put({ token: second.reserva_token, status: 'ERRO_TEMPORARIO', result: { requestSent: false }, error: 'LOST' });
  await new Consumer({ db, outbox }).deliverOutbox();
  assert.equal((await fs.readdir(path.join(outbox.dir,'quarantine'))).length, 1);
  assert.ok(await db.beginPost(retry.reserva_token,101));
  await db.finish({ token: retry.reserva_token, status: 'REVISAO', error: 'BUSINESS', result: {
    requestSent: true, requestAccepted: false, bluefleet: { httpStatus: 400, accepted: false,
      response: { isSuccess: false, code: 'INVALID_PREVIOUS_ODOMETER_HISTORY' } } } });
  await publish(db, [event(3)]);
  await publish(db, [{ ...event(3), classe: 'REVISAO', motivo: 'ORIGEM_ALTERADA_APOS_ENFILEIRAMENTO', tarefa: null }]);
  assert.equal(await reserve(), null);
  await publish(db, [event(4,2),event(5,2)]);
  const uncertain = await reserve();
  assert.ok(await db.beginPost(uncertain.reserva_token, 100));
  await expire(uncertain.reserva_token);
  assert.equal(await reserve(), null);
  assert.equal((await db.diagnostics()).reconciliation, 1);
  t.diagnostic('Expiracao sem e com marcador, quarentena, rejeicao homologada, invalidacao e bloqueio OK');
  await lab.stop();
  await assert.rejects(db.diagnostics());
  await lab.start();
  assert.equal((await db.diagnostics()).eligible, 0);
  t.diagnostic('Reinicio real do PostgreSQL descartavel e reconexao do pool OK');
  await simulator(dir, db);
  const stats = await db.diagnostics();
  assert.equal(stats.counters + stats.gaps + stats.over_limit + stats.duplicates + stats.inconsistent + stats.eligible, 0);
  t.diagnostic('Edge persistente temporario, simulador HTTP, relancamento, 4 ajustes verificados OK');
  t.diagnostic(JSON.stringify(stats));
  // Esgotamento por expiracao somente em linhas sinteticas desta instancia.
  await publish(db,[event(20,3)]);
  for (let n = 1; n <= 8; n++) {
    const next = await reserve();
    assert.equal(next.tentativas,n);
    assert.equal(next.vehicle_id,3);
    await expire(next.reserva_token);
  }
  assert.equal(await reserve(), null);
  const limit = await db.query('SELECT status,tentativas FROM torre_controle.torre__km_api_fila WHERE vehicle_id=3');
  assert.deepEqual(limit.rows[0], { status: 'REVISAO', tentativas: 8 });
  // Um lote fora de ordem com publicacao repetida, validando ordenacao no SQL.
  const batch = Array.from({ length: 100 }, (_, i) => event(200-i, 4));
  await Promise.all([publish(db,batch),publish(db,batch)]);
  for (let n = 101; n <= 200; n++) {
    const row = await reserve();
    assert.equal(row.km,100+n);
    assert.ok(await db.finish({ token: row.reserva_token, status: 'JA_ALINHADO',
      result: { requestSent: false, kmAfter: row.km }, error: null }));
  }
  assert.equal(await reserve(), null);
  const drained = await db.diagnostics();
  assert.equal(drained.eligible + drained.duplicates + drained.gaps + drained.counters + drained.over_limit,0);
  assert.equal(drained.backlog,1);
  t.diagnostic('Oito reservas, sem nona. 100 tarefas ordenadas, duas publicacoes concorrentes, zero duplicacao OK');
  // Criar uma anomalia isolada por INSERT sintetico e prova de rollback. Nunca corrigir historico.
  await publish(db,[event(201,5)]);
  await db.query(`INSERT INTO torre_controle.torre__km_api_tentativas (fila_id,token,numero,agente)
    SELECT id,gen_random_uuid(),1,'lab' FROM torre_controle.torre__km_api_fila WHERE vehicle_id=5`);
  assert.equal((await db.diagnostics()).counters,1);
  await assert.rejects(reserve(), { code: '23505' });
  assert.equal((await db.diagnostics()).counters,1);
  t.diagnostic('Controle negativo isolado detectou um contador inconsistente e conflito 23505 sem correcao');
}

test('homologacao com catalogo ativo revisado e PostgreSQL descartavel', { timeout: 180000 }, async t => {
  if (process.argv[2] !== '--catalog-only-read') throw Error('USE_EXPLICIT_CATALOG_MODE');
  const schema = await catalog();
  const dir = await fs.mkdtemp(path.join(tmpdir(),'km-isolated-'));
  try {
    await cluster(dir, schema, lab => scenarios(t, dir, lab));
  } finally {
    if (!await fs.stat(path.join(dir,'cluster','postmaster.pid')).catch(() => null)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
    }
  }
});
