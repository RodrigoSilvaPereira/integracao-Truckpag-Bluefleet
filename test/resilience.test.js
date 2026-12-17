'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readiness } = require('../readiness');
const { Consumer } = require('../consumer');
const { Mutex } = require('../mutex');
const { Outbox } = require('../outbox');
const { startServer, configure } = require('../server');

const task = { vehicle_id: 900000001, placa: 'TST1A01', km: 120, chave_evento: 'synthetic:001',
  reserva_token: '00000000-0000-4000-8000-000000000001', reserva_ate: '2099-01-01T00:00:00Z' };
const secret = 'Cookie: fake-token password=synthetic TST1A01 900000001';
const html = (km = 120) => `<div class="pr-3 d-inline"><strong>Placa:</strong>
  <span class="text-header-normal">TST-1A01</span></div>
  <section><h2>Utilização</h2>
  <div class="form-group"><label class="form-label">Km confirmada:</label><span class="form-data">${km}</span></div>
  <div class="form-group"><label class="form-label">Confirmada em:</label><span class="form-data">18/11/2026 10:00</span></div>
  </section>`;
const response = (status = 200, text = html(), headers = {}, json = {}) => ({
  status: () => status, headers: () => headers, text: async () => text, json: async () => json
});
const identity = (id = task.vehicle_id) => response(200, '', {}, {
  data: [{ id, licensePlate: task.placa, vehicleStatusName: 'LOCADO' }]
});
function barrier() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function harness() {
  const h = { time: 0, logs: [], contexts: [], calls: [], finishes: [], queue: [], login: 0,
    page: () => response(), filter: () => identity(), submit: () => response(200, '', {}, { isSuccess: true }) };
  h.launch = async () => {
    const context = new EventEmitter();
    const browser = new EventEmitter();
    browser.connected = true;
    browser.isConnected = () => browser.connected;
    browser.on('disconnected', () => { browser.connected = false; });
    context.browser = () => browser;
    context.close = async () => { h.calls.push('close'); browser.connected = false; context.emit('close'); };
    context.pages = () => [];
    context.newPage = async () => Object.assign(new EventEmitter(), {
      goto: async () => { h.login++; }, isClosed: () => false
    });
    context.request = {
      get: async url => {
        const kind = url.includes('/filter?') ? 'filter' : 'page';
        h.calls.push(kind);
        return h[kind]();
      },
      post: async () => { h.calls.push('POST'); return h.submit(); }
    };
    h.contexts.push(context);
    h.calls.push('launch');
    return context;
  };
  const log = { info: msg => h.logs.push(JSON.parse(msg)), error: msg => h.logs.push(JSON.parse(msg)) };
  h.health = new Readiness({ launch: () => h.launch(), checkId: task.vehicle_id, now: () => h.time, random: () => 0.5, log });
  h.db = {
    reserve: async () => { h.calls.push('reserve'); return h.queue.shift(); },
    beginPost: async () => { h.calls.push('marker'); return true; },
    finish: async message => { h.finishes.push(message); return true; }
  };
  const outbox = { init: async () => {}, list: async () => [], put: async () => {}, remove: async () => {} };
  h.runtime = { readiness: h.health, mutex: new Mutex(), config: { lease_segundos: 180, intervalo_segundos: 30,
    escrita_habilitada: true, api: { host: '127.0.0.1', porta: 0 } }, audit: { get: () => null, record: async () => {} } };
  h.consumer = new Consumer({ ...h.runtime, db: h.db, outbox, log });
  h.cycle = () => h.consumer.cycle();
  h.count = name => h.calls.filter(value => value === name).length;
  h.advance = () => { h.time = h.health.nextCheck; };
  return h;
}

test('sonda positiva precede reserva, expira em 30 s e recusa HTML 200 generico', async () => {
  const h = harness();
  await h.cycle();
  assert.deepEqual(h.calls, ['launch', 'page', 'reserve']);
  h.time = 29999;
  await h.cycle();
  assert.equal(h.count('page'), 1);
  h.page = () => response(200, '<title>Manutenção</title>');
  h.time++;
  await h.cycle();
  assert.equal(h.count('reserve'), 2);
  assert.equal(h.health.snapshot().pauseReason, 'UNEXPECTED_RESPONSE');
  assert.equal(h.login, 0);
});

test('duas horas de falha, publicacoes sinteticas, zero tentativas e recuperacao ordenada', async t => {
  const h = harness();
  const queue = Array.from({ length: 25 }, (_, i) => ({ ...task, id: i, attempts: [1, 2] }));
  const initial = structuredClone(queue);
  const history = [];
  h.db.reserve = async () => {
    const next = queue.shift();
    next.attempts.push(next.attempts.length + 1);
    history.push(next.id);
    return next;
  };
  let simultaneous = 0;
  let peak = 0;
  h.page = async () => {
    peak = Math.max(peak, ++simultaneous);
    await Promise.resolve();
    simultaneous--;
    return response(503);
  };
  const intervals = [];
  let publication = 240000;
  while (h.time < 7200000) {
    const delay = await h.cycle();
    assert.ok(delay > 0);
    const last = h.logs.at(-1);
    if (last.probes > intervals.length) intervals.push(h.health.nextCheck - h.time);
    h.time = Math.min(h.time + delay, 7200000);
    if (h.time >= publication) {
      queue.push({ ...task, id: queue.length, attempts: [] });
      publication += 240000;
    }
  }
  assert.deepEqual(intervals.slice(0, 5), [5000, 10000, 20000, 40000, 60000]);
  assert.ok(intervals.slice(5).every(value => value === 60000));
  assert.equal(peak, 1);
  assert.equal(history.length, 0);
  assert.deepEqual(queue.slice(0, 25), initial);
  assert.equal(queue.length, 55);
  assert.ok(queue.slice(25).every(item => item.attempts.length === 0));
  assert.equal(h.count('POST') + h.count('marker'), 0);
  assert.equal(h.logs.length, intervals.length);
  t.diagnostic(`7200 s | 25 + 30 pendentes | 50 tentativas anteriores preservadas | ${intervals.length} sondas | pico ${peak} | zero reservas, marcadores e POSTs`);
  h.advance();
  h.page = () => response();
  await h.cycle();
  await h.cycle();
  assert.deepEqual(history, [0, 1]);
  assert.equal(h.logs.filter(row => row.event === 'RECOVERED').length, 1);
  assert.equal(h.health.state, 'READY');
});

test('jitter nos extremos e teto de 60 s, Retry-After maior prevalece', async () => {
  const h = harness();
  h.page = () => response(429);
  h.health.random = () => 0;
  assert.equal(await h.cycle(), 4500);
  h.health.random = () => 1;
  for (const delay of [11000, 22000, 44000, 60000]) {
    h.advance();
    await h.cycle();
    assert.equal(h.health.nextCheck - h.time, delay);
  }
  h.page = () => response(429, '', { 'retry-after': '100' });
  h.advance();
  await h.cycle();
  h.time += 99999;
  await h.cycle();
  assert.equal(h.count('page'), 6);
  assert.equal(h.health.reason, 'RATE_LIMITED');
  assert.equal(h.count('reserve'), 0);
});

for (const [type, page] of [
  ['HTTP 401', () => response(401)],
  ['redirect', () => response(302, '', { location: '/login' })],
  ['HTML de login', () => response(200, '<input name="Password">')]
]) test(`sessao expirada por ${type}, um alerta, uma aba e retorno sem ENTER`, async () => {
  const h = harness();
  h.page = page;
  await h.cycle();
  h.advance();
  await h.cycle();
  assert.equal(h.health.state, 'LOGIN_REQUIRED');
  assert.equal(h.login, 1);
  assert.equal(h.logs.filter(row => row.phase === 'LOGIN').length, 1);
  assert.equal(h.count('reserve'), 0);
  h.page = () => response();
  h.advance();
  await h.cycle();
  assert.equal(h.count('reserve'), 1);
  assert.equal(h.contexts.length, 1);
});

for (const [index, [code, inject]] of [
  ['ACCESS_DENIED', () => response(403)],
  ['RATE_LIMITED', () => response(429)],
  ['REMOTE_UNAVAILABLE', () => response(500)],
  ['TIMEOUT', () => { throw Object.assign(new Error(secret), { name: 'TimeoutError' }); }],
  ['TIMEOUT', () => { throw new Error(`Request to ${secret} timed out after 20000ms`); }],
  ['NETWORK_ERROR', () => { throw new Error(`getaddrinfo ENOTFOUND ${secret}`); }],
  ['NETWORK_ERROR', () => { throw Object.assign(new Error(secret), { code: 'ECONNREFUSED' }); }],
  ['INFRASTRUCTURE_ERROR', () => { throw new Error(secret); }]
].entries()) {
  test(`GET identidade ${index + 1} | ${code} temporario e sonda independente`, async () => {
    const h = harness();
    h.queue.push(task, task);
    h.filter = inject;
    await h.cycle();
    assert.equal(h.finishes[0].status, 'ERRO_TEMPORARIO');
    assert.equal(h.finishes[0].result.code, code);
    assert.equal(h.finishes[0].result.phase, 'IDENTITY');
    assert.equal(h.health.state, 'CHECK_REQUIRED');
    await h.cycle();
    assert.equal(h.health.state, 'OPEN');
    assert.equal(h.health.reason, code);
    assert.equal(h.count('reserve'), 1);
    assert.equal(h.count('filter'), 2);
    assert.equal(h.login + h.count('POST'), 0);
    assert.doesNotMatch(JSON.stringify([h.logs, h.health.session(), h.finishes]), /Cookie|password|fake-token|TST1A01|900000001/);
  });
}

test('falha isolada 500 com sonda positiva e identidade divergente nao pausam a fila', async () => {
  const h = harness();
  h.filter = () => response(500);
  h.queue.push(task, task, task);
  await h.cycle();
  h.filter = () => identity();
  await h.cycle();
  h.filter = () => identity(1234);
  await h.cycle();
  assert.deepEqual(h.finishes.map(row => row.status), ['ERRO_TEMPORARIO', 'JA_ALINHADO', 'REVISAO']);
  assert.equal(h.finishes.at(-1).result.code, 'IDENTITY_MISMATCH');
  assert.equal(h.health.state, 'READY');
  assert.equal(h.count('marker'), 0);
});

test('perda antes da reserva, uma recuperacao simultanea e eventos antigos ignorados', async () => {
  const h = harness();
  await h.health.check();
  const old = h.contexts[0];
  old.browser().emit('disconnected');
  assert.equal(h.health.snapshot().ready, false);
  await h.cycle();
  assert.equal(h.count('reserve'), 0);
  h.advance();
  const gate = barrier();
  const start = h.launch;
  h.launch = async () => { await gate.promise; return start(); };
  const probes = Array.from({ length: 12 }, () => h.health.check());
  assert.equal(h.health.acquire(), null);
  gate.resolve();
  assert.ok((await Promise.all(probes)).every(Boolean));
  old.emit('close');
  assert.deepEqual(h.calls, ['launch', 'page', 'close', 'launch', 'page']);
  assert.equal(h.health.snapshot().ready, true);
});

test('falha no fechamento impede segundo uso do perfil ate confirmacao', async () => {
  const h = harness();
  await h.health.check();
  const old = h.contexts[0];
  old.emit('close');
  old.close = async () => { throw new Error(secret); };
  h.advance();
  await h.cycle();
  assert.equal(h.contexts.length, 1);
  assert.equal(h.count('reserve'), 0);
  old.close = async () => {};
  h.advance();
  await h.cycle();
  assert.equal(h.contexts.length, 1);
  old.browser().emit('disconnected');
  h.advance();
  await h.cycle();
  assert.equal(h.contexts.length, 2);
  assert.equal(h.count('reserve'), 1);
});

test('fechamento apos reserva preserva token sem marcador ou segunda reserva', async () => {
  const h = harness();
  h.db.reserve = async () => { h.calls.push('reserve'); h.contexts[0].emit('close'); return task; };
  await h.cycle();
  await h.cycle();
  assert.equal(h.finishes[0].token, task.reserva_token);
  assert.equal(h.finishes[0].status, 'ERRO_TEMPORARIO');
  assert.equal(h.finishes[0].result.code, 'BROWSER_CLOSED');
  assert.equal(h.count('reserve'), 1);
  assert.equal(h.count('filter') + h.count('POST') + h.count('marker'), 0);
});

test('reserva inconclusiva aguarda lease sem inventar token ou finalizar', async () => {
  const h = harness();
  h.db.reserve = async () => { h.calls.push('reserve'); throw new Error(secret); };
  await h.cycle();
  h.time = 179999;
  await h.cycle();
  assert.equal(h.count('reserve'), 1);
  assert.equal(h.health.snapshot().consumerAvailable, false);
  assert.equal(h.finishes.length + h.count('POST'), 0);
  h.time++;
  await h.cycle();
  assert.equal(h.count('reserve'), 2);
});

test('retomada instavel admite uma operacao e preserva backoff ate leitura valida', async () => {
  const h = harness();
  h.page = () => response(503);
  await h.cycle();
  h.advance();
  h.page = () => response();
  await h.health.check();
  const trial = h.health.acquire();
  assert.equal(h.health.acquire(), null);
  trial.release();
  h.queue.push(task, task);
  h.filter = () => response(401);
  await h.cycle();
  assert.equal(h.health.state, 'LOGIN_REQUIRED');
  assert.equal(h.health.nextCheck - h.time, 10000);
  assert.equal(await h.cycle(), 10000);
  assert.equal(h.count('reserve'), 1);
  h.filter = () => identity();
  h.advance();
  await h.cycle();
  assert.equal(h.health.state, 'READY');
  h.contexts[0].emit('close');
  assert.equal(h.health.nextCheck - h.time, 5000);
});

test('outbox em disco reentrega resultado original antes da pausa do browser', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p0-outbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const h = harness();
  const outbox = h.consumer.outbox = new Outbox(dir);
  const message = { token: task.reserva_token, status: 'AGUARDANDO_RECONCILIACAO',
    result: { requestSent: 'POSSIVEL' }, error: 'incerto' };
  await h.health.check();
  h.contexts[0].emit('close');
  await outbox.put(message);
  await h.cycle();
  assert.deepEqual(h.finishes, [message]);
  assert.deepEqual(await outbox.list(), []);
  assert.equal(h.count('reserve') + h.count('POST'), 0);
});

for (const phase of ['outbox', 'sonda', 'espera']) test(`parada concorrente com ${phase} impede reserva seguinte`, async () => {
  const h = harness();
  const entered = barrier();
  const gate = barrier();
  if (phase === 'sonda') h.page = async () => { entered.resolve(); await gate.promise; return response(); };
  if (phase === 'outbox') h.consumer.outbox.list = async () => { entered.resolve(); await gate.promise; return []; };
  if (phase === 'espera') h.db.reserve = async () => { entered.resolve(); h.calls.push('reserve'); return null; };
  const loop = h.consumer.run();
  await entered.promise;
  if (phase === 'espera') await new Promise(resolve => setImmediate(resolve));
  h.consumer.stop();
  gate.resolve();
  await loop;
  assert.equal(h.count('reserve'), phase === 'espera' ? 1 : 0);
  assert.equal(h.health.state, 'STOPPING');
  assert.equal(h.health.acquire(), null);
});

for (const [phase, posts] of [
  ['marcador inconclusivo', 0], ['contexto perdido apos marcador', 0],
  ['timeout no envio', 1], ['falha no GET final', 1], ['KM divergente', 1],
  ['rejeicao sem isSuccess', 1], ['sessao expirada no POST', 1]
]) test(`reconciliacao sem reenvio | ${phase}`, async () => {
  const h = harness();
  h.queue.push(task);
  let marker = false;
  h.page = () => {
    if (marker && phase === 'falha no GET final') return response(500);
    return response(200, html(100));
  };
  h.db.beginPost = async () => {
    marker = true;
    h.calls.push('marker');
    if (phase === 'marcador inconclusivo') throw new Error('commit incerto');
    if (phase === 'contexto perdido apos marcador') h.contexts[0].emit('close');
    return true;
  };
  h.submit = () => {
    if (phase === 'timeout no envio') throw Object.assign(new Error(secret), { name: 'TimeoutError' });
    if (phase === 'sessao expirada no POST') return response(401);
    if (phase === 'rejeicao sem isSuccess') return response(400, '', {}, { code: 'INVALID_PREVIOUS_ODOMETER_HISTORY' });
    return response(200, '', {}, { isSuccess: true });
  };
  await h.cycle();
  assert.equal(h.finishes[0].status, 'AGUARDANDO_RECONCILIACAO');
  assert.equal(h.finishes[0].token, task.reserva_token);
  if (phase === 'sessao expirada no POST') assert.equal(h.health.state, 'LOGIN_REQUIRED');
  await h.cycle();
  assert.equal(h.count('marker'), 1);
  assert.equal(h.count('POST'), posts);
  assert.equal(h.health.counts.uncertain, 1);
  assert.doesNotMatch(JSON.stringify(h.logs), /Cookie|password|fake-token|TST1A01|900000001/);
});

test('excecao HTTP 400 estrita preservada pelo adaptador real com transporte simulado', async () => {
  const h = harness();
  h.queue.push(task);
  h.page = () => response(200, html(100));
  h.submit = () => response(400, '', {}, { isSuccess: false, code: 'INVALID_PREVIOUS_ODOMETER_HISTORY' });
  await h.cycle();
  assert.equal(h.finishes[0].status, 'REVISAO');
  assert.equal(h.count('POST'), 1);
  assert.equal(h.health.state, 'READY');
});

test('contexto preso durante POST e substituido somente apos reconciliacao', async () => {
  const h = harness();
  const entered = barrier();
  const gate = barrier();
  h.queue.push(task);
  h.page = () => response(200, html(100));
  h.submit = async () => { entered.resolve(); await gate.promise; return response(200, '', {}, { isSuccess: true }); };
  const operation = h.cycle();
  await entered.promise;
  h.contexts[0].emit('close');
  h.advance();
  assert.equal(await h.health.check(), false);
  assert.equal(h.count('close'), 0);
  assert.equal(h.count('launch'), 1);
  gate.resolve();
  await operation;
  assert.equal(h.finishes[0].status, 'AGUARDANDO_RECONCILIACAO');
  await h.cycle();
  assert.equal(h.count('close'), 1);
  assert.equal(h.count('launch'), 2);
  assert.equal(h.count('POST'), 1);
  const manual = h.health.acquire();
  const closing = h.health.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.count('close'), 1);
  assert.equal(h.health.acquire(), null);
  manual.release();
  await closing;
  assert.equal(h.count('close'), 2);
});

async function serverFor(h, t) {
  const server = await startServer(h.runtime);
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    configure();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, update = false) => fetch(base + path, update ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      vehicleId: task.vehicle_id, placa: task.placa, odometro: task.km, idempotencyKey: task.chave_evento
    })
  } : {});
  request.close = () => new Promise(resolve => server.close(resolve));
  return request;
}

test('health e session compativeis, sanitizados e sem sonda extra durante pausa', async t => {
  const h = harness();
  const request = await serverFor(h, t);
  h.page = () => { throw new Error(`apiRequestContext.get: Target page, context or browser has been closed ${secret}`); };
  const sessionResponse = await request('/session');
  assert.equal(sessionResponse.status, 200);
  const data = await sessionResponse.json();
  assert.equal(data.ok, true);
  assert.equal(data.session.authenticated, false);
  assert.equal(data.session.errorType, 'BROWSER_CLOSED');
  const response = await request('/health');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'KM_API_V1');
  assert.deepEqual(body.operational, { ready: false, state: 'OPEN', consumerAvailable: false,
    contextAvailable: false, pauseReason: 'BROWSER_CLOSED',
    lastProbeAt: new Date(0).toISOString(), nextCheckAt: new Date(5000).toISOString() });
  assert.doesNotMatch(JSON.stringify([data, body, h.logs]), /Cookie|password|fake-token|TST1A01|900000001|apiRequestContext/);
  await request('/session');
  assert.equal(h.count('page'), 1);
  h.page = () => ({ status: () => 403, headers: () => ({}) });
  h.advance();
  const denied = await (await request('/session')).json();
  assert.equal(denied.session.httpStatus, 403);
  assert.equal(denied.session.redirectedToLogin, false);
  assert.equal(denied.operational.pauseReason, 'ACCESS_DENIED');
});

test('rotas manuais bloqueadas durante recuperacao, nova geracao validada antes de uso', async t => {
  const h = harness();
  const request = await serverFor(h, t);
  await h.health.check();
  h.contexts[0].emit('close');
  h.advance();
  const gate = barrier();
  const entered = barrier();
  h.page = async () => { entered.resolve(); await gate.promise; return response(); };
  const pending = request('/session');
  await entered.promise;
  try {
    assert.equal((await request('/odometer/update', true)).status, 503);
    assert.equal((await request('/odometer/preview', true)).status, 503);
    assert.equal((await request('/odometer/current?vehicleId=900000001&placa=TST1A01')).status, 503);
    assert.equal(h.count('filter') + h.count('POST'), 0);
  } finally { gate.resolve(); }
  const ok = await (await pending).json();
  assert.equal(ok.session.authenticated, true);
  assert.equal(ok.session.httpStatus, 200);
  assert.equal((await request('/odometer/update', true)).status, 200);
  assert.equal(h.health.state, 'READY');
  assert.equal(h.count('POST'), 0);
});

test('filtro exige login apesar do HTML valido e a sonda so libera apos autenticacao nos dois', async () => {
  const h = harness();
  h.filter = () => response(401);
  h.queue.push(task, task);
  await h.cycle();
  h.advance();
  await h.cycle();
  assert.equal(h.count('reserve'), 1);
  assert.equal(h.health.state, 'LOGIN_REQUIRED');
  assert.equal(h.login, 1);
  h.filter = () => identity();
  h.advance();
  await h.cycle();
  assert.equal(h.finishes[1].status, 'JA_ALINHADO');
  assert.equal(h.health.state, 'READY');
});

test('crash da aba de login permite nova aba sem recriar contexto', async () => {
  const h = harness();
  h.page = () => response(401);
  await h.cycle();
  h.health.generation.loginPage.emit('crash');
  h.advance();
  await h.cycle();
  assert.equal(h.login, 2);
  assert.equal(h.count('launch'), 1);
  assert.equal(h.count('reserve'), 0);
  h.page = () => response();
  h.advance();
  await h.cycle();
  assert.equal(h.count('reserve'), 1);
  assert.equal(h.logs.filter(row => row.phase === 'LOGIN').length, 1);
});

test('evento de fechamento durante a sonda invalida ate resposta positiva atrasada', async () => {
  const h = harness();
  const gate = barrier();
  const entered = barrier();
  h.page = async () => { entered.resolve(); await gate.promise; return response(); };
  const pending = h.cycle();
  await entered.promise;
  h.contexts[0].emit('close');
  gate.resolve();
  await pending;
  assert.equal(h.count('reserve'), 0);
  assert.equal(h.health.reason, 'BROWSER_CLOSED');
  h.advance();
  await h.health.check();
  h.contexts[1].browser().connected = false;
  await h.cycle();
  assert.equal(h.count('reserve'), 0);
});

test('duas horas sem conseguir relancar browser nao gastam tentativas', async t => {
  const h = harness();
  await h.health.check();
  h.contexts[0].emit('close');
  const launch = h.launch;
  let launches = 0;
  h.launch = async () => { launches++; throw new Error(secret); };
  for (let i = 0; i < 25; i++) h.queue.push({ ...task, id: i, attempts: 2 });
  const initial = structuredClone(h.queue);
  while (h.time < 7200000) {
    const delay = await h.cycle();
    assert.ok(delay > 0);
    h.time += Math.min(7200000 - h.time, delay);
  }
  assert.deepEqual(h.queue, initial);
  assert.ok(launches > 0 && launches < 125);
  assert.equal(h.count('reserve') + h.count('marker') + h.count('POST'), 0);
  assert.doesNotMatch(JSON.stringify(h.logs), /Cookie|password|fake-token|TST1A01|900000001/);
  t.diagnostic(`7200 s | ${launches} relancamentos falhos | 25 tarefas inalteradas | zero reservas, marcadores e POSTs`);
  h.launch = launch;
  h.advance();
  await h.cycle();
  assert.equal(h.finishes[0].status, 'JA_ALINHADO');
});

for (const status of [500, 200]) test(`cadastro HTTP ${status} sem estrutura valida nao vira revisao do veiculo`, async () => {
  const h = harness();
  h.queue.push(task);
  await h.health.check();
  h.page = () => response(status, '<h1>Serviço indisponível</h1>');
  await h.cycle();
  assert.equal(h.finishes[0].status, 'ERRO_TEMPORARIO');
  assert.equal(h.finishes[0].result.phase, 'VEHICLE');
  await h.cycle();
  assert.equal(h.health.state, 'OPEN');
  assert.equal(h.count('reserve'), 1);
});

test('rotas renovam cache vencido e distinguem pausa de HTTP fora do ar', async t => {
  const h = harness();
  const request = await serverFor(h, t);
  await h.cycle();
  h.time += 30000;
  assert.equal((await request('/odometer/preview', true)).status, 200);
  assert.equal(h.health.counts.probes, 2);
  h.contexts[0].emit('close');
  const paused = await (await request('/health')).json();
  assert.equal(paused.operational.ready, false);
  assert.equal(paused.ok, true);
  await request.close();
  await assert.rejects(request('/health'), TypeError);
});

test('falha na entrega da outbox bloqueia reservas e sanitiza console', async () => {
  const h = harness();
  h.consumer.outbox.list = async () => [{ token: secret }];
  h.db.finish = async () => { h.consumer.stop(); throw new Error(secret); };
  await h.consumer.run();
  assert.equal(h.count('reserve'), 0);
  assert.equal(h.logs[0].event, 'CONSUMER_ERROR');
  assert.doesNotMatch(JSON.stringify(h.logs), /Cookie|password|fake-token|TST1A01|900000001/);
});
