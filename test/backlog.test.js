'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Consumer } = require('../consumer');
const { Mutex } = require('../mutex');
const { Readiness } = require('../readiness');

const cases = [
  [5,25,'node'], [30,100,'context'], [60,500,'login'], [180,1000,'remote'],
  [480,500,'postgres'], [1440,1000,'network'], [2880,100,'windows'], [4320,5000,'remote']
];
const placa = id => 'TST' + String(id).padStart(4, '0');
const response = (status, text, data) => ({ status: () => status, headers: () => ({}),
  text: async () => text, json: async () => data });
const page = (id, km) => `<div class="pr-3 d-inline"><strong>Placa:</strong><span class="text-header-normal">${placa(id)}</span></div>
 <section><h2>Utilização</h2>
 <div class="form-group"><label class="form-label">Km confirmada:</label><span class="form-data">${km}</span></div>
 <div class="form-group"><label class="form-label">Confirmada em:</label><span class="form-data">18/11/2026 10:00</span></div></section>`;

// Fila sintetica ordenada por leitura, com historico independente e publicacao concorrente.
// O teste integrado separado exercita o SQL real.
for (const [minutes, volume, failure] of cases) test(`recuperacao ${minutes} min, ${volume} tarefas, ${failure}`, async t => {
  const end = minutes * 60000;
  let now = 0, received = 0, duplicatePosts = 0, reductions = 0, reserves = 0;
  const tasks = [], ordered = [], sent = new Set(), odometers = new Map(), active = new Set();
  const log = { info() {} };
  const launch = async () => {
    if (now < end && failure === 'context') throw new Error('browser has been closed');
    return Object.assign(new EventEmitter(), {
      browser: () => null, pages: () => [], close: async () => {},
      newPage: async () => Object.assign(new EventEmitter(), { goto: async () => {}, isClosed: () => false }),
      request: {
        get: async url => {
          if (now < end) {
            if (failure === 'network') throw new Error('getaddrinfo ENOTFOUND');
            if (failure === 'login') return response(401);
            if (failure === 'remote') return response(503);
          }
          if (url.includes('/filter?')) {
            const id = Number(new URL(url).searchParams.get('search').slice(-4));
            return response(200, '', { data: [{ id, licensePlate: placa(id), vehicleStatusName: 'LOCADO' }] });
          }
          const id = Number(url.match(/vehicle\/(\d+)/)[1]);
          return response(200, page(id, odometers.get(id) || 50));
        },
        post: async (url, { data }) => {
          const id = Number(url.match(/vehicle\/(\d+)/)[1]);
          const key = id + '/' + data.currentOdometer;
          if (sent.has(key)) duplicatePosts++;
          if (data.currentOdometer <= odometers.get(id)) reductions++;
          sent.add(key);
          odometers.set(id, data.currentOdometer);
          return response(200, '', { isSuccess: true });
        }
      }
    });
  };
  const health = new Readiness({ launch, log, checkId: 9999, verifyFilter: true, now: () => now, random: () => 0.5 });
  const publish = count => {
    while (tasks.length < count) {
      const id = tasks.length;
      const vehicle_id = id < 2 ? 1 : Math.floor(id / 3) + 2;
      const task = { id, vehicle_id, placa: placa(vehicle_id), chave_evento: 'synthetic:' + id, km: 100 + id,
        reserva_ate: '2099-01-01T00:00:00Z', reserva_token: String(id),
        history: id % 9 ? [] : [1,2], status: 'PENDENTE' };
      if (!odometers.has(vehicle_id)) odometers.set(vehicle_id,
        vehicle_id % 11 === 0 ? 999999 : vehicle_id % 4 === 0 ? task.km : 50);
      if (id === 0) { task.status = 'EXPIRED_MARKED'; active.add(vehicle_id); }
      if (id === 2) task.status = 'INVALIDATED';
      if (id === 3) { task.status = 'EXPIRED'; task.history = [1]; }
      if (id === 4) { task.status = 'ERRO_TEMPORARIO'; task.retry = end + 120000; task.history = [1]; }
      if (id === 6) task.history = [1,2,3,4,5,6,7,8];
      task.attempts = task.history.length;
      tasks.push(task);
      received++;
    }
  };
  const db = {
    async reserve() {
      if (now < end && failure === 'postgres') throw new Error('connection refused');
      reserves++;
      const blocked = new Set(active);
      for (const task of tasks) {
        if (task.status === 'EXPIRED_MARKED') task.status = 'AGUARDANDO_RECONCILIACAO';
        if (task.status === 'EXPIRED') task.status = 'PENDENTE';
        if (!['PENDENTE','ERRO_TEMPORARIO'].includes(task.status)) continue;
        if (task.attempts === 8) { task.status = 'REVISAO'; continue; }
        if (blocked.has(task.vehicle_id)) continue;
        if (task.retry > now) { blocked.add(task.vehicle_id); continue; }
        task.history.push(++task.attempts);
        task.status = 'EM_PROCESSAMENTO';
        ordered.push(task.id);
        return task;
      }
    },
    async beginPost(token) { const row = tasks[token]; assert.ok(!row.marked); row.marked = true; return true; },
    async finish(msg) { tasks[msg.token].status = msg.status; return true; }
  };
  const outbox = { list: async () => [], put: async () => {}, remove: async () => {} };
  const consumer = new Consumer({ db, readiness: health, outbox, mutex: new Mutex(), log,
    config: { intervalo_segundos: 30, lease_segundos: 180 } });
  publish(Math.floor(volume / 2));
  while (now < end) {
    const delay = ['node','windows'].includes(failure) ? 60000 : await consumer.cycle();
    assert.ok(delay > 0);
    now += Math.min(end-now, delay);
    publish(Math.floor(volume * (0.5 + now / end * 0.4)));
  }
  assert.equal(reserves, 0);
  assert.equal(sent.size, 0);
  const paused = tasks.length;
  for (let i = 0; i < volume + 60; i++) {
    const delay = await consumer.cycle();
    if (ordered.length) publish(Math.min(volume, paused + ordered.length));
    now += delay || 10;
    if (delay && tasks.length === volume && now > end + 120000 &&
        tasks.every(r => !['PENDENTE','ERRO_TEMPORARIO'].includes(r.status) || active.has(r.vehicle_id))) break;
  }
  const counts = { received, unique: new Set(tasks.map(r => r.chave_evento)).size, adjusted: 0, aligned: 0,
    invalidated: 0, review: 0, reconciliation: 0, retry: 0, blocked: 0, eligible: 0, unknown: 0 };
  let inconsistent = 0;
  for (const r of tasks) {
    if (r.attempts !== r.history.length || r.attempts > 8 || r.history.some((n, i) => n !== i+1)) inconsistent++;
    const bucket = { AJUSTADO: 'adjusted', JA_ALINHADO: 'aligned', INVALIDATED: 'invalidated',
      REVISAO: 'review', AGUARDANDO_RECONCILIACAO: 'reconciliation' }[r.status]
      || (['PENDENTE','ERRO_TEMPORARIO'].includes(r.status) ? active.has(r.vehicle_id) ? 'blocked'
        : r.retry > now ? 'retry' : 'eligible' : 'unknown');
    counts[bucket]++;
  }
  assert.equal(received, volume);
  assert.equal(counts.unique, volume);
  assert.equal(Object.values(counts).slice(2).reduce((a,b) => a+b), volume);
  assert.equal(counts.eligible + counts.retry + counts.unknown + duplicatePosts + reductions + inconsistent, 0);
  assert.equal(counts.blocked, 1);
  assert.equal(counts.reconciliation, 1);
  assert.equal(counts.adjusted, sent.size);
  assert.equal(ordered.length, new Set(ordered).size);
  assert.equal(ordered[0], 3);
  assert.ok(ordered.indexOf(4) >= 0 && ordered.indexOf(4) < ordered.indexOf(5));
  t.diagnostic('BACKLOG ' + JSON.stringify({ minutes, failure, paused, ...counts, duplicatePosts, reductions, inconsistent }));
});
