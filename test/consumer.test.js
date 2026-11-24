'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Outbox } = require('../outbox');
const { Consumer } = require('../consumer');
const { Mutex } = require('../mutex');

test('resultado duravel e reentregue sem novo POST apos falha no banco', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-outbox-'));
  try {
    const outbox = new Outbox(dir);
    const message = { token: '00000000-0000-4000-8000-000000000001', status: 'AJUSTADO',
      result: { requestSent: true, requestAccepted: true, verifiedCurrent: true, kmAfter: 10 }, error: null };
    await outbox.put(message);
    let finishes = 0;
    const failingDb = { finish: async got => { finishes += 1; assert.deepEqual(got, message); throw new Error('Banco indisponivel'); } };
    const firstConsumer = new Consumer({ db: failingDb, outbox, mutex: new Mutex(), bluefleet: {},
      config: { lease_segundos: 180, intervalo_segundos: 1 }, log: { error() {} } });
    await assert.rejects(() => firstConsumer.deliverOutbox(), /Banco indisponivel/);
    assert.equal((await outbox.list()).length, 1);

    const recoveredDb = { finish: async got => { finishes += 1; assert.deepEqual(got, message); return true; } };
    const recoveredConsumer = new Consumer({ db: recoveredDb, outbox, mutex: new Mutex(), bluefleet: {},
      config: { lease_segundos: 180, intervalo_segundos: 1 }, log: { error() {} } });
    await recoveredConsumer.deliverOutbox();
    assert.equal(finishes, 2);
    assert.deepEqual(await outbox.list(), []);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('falha de auditoria apos iniciar_post confirmado reconcilia sem POST', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-audit-fail-'));
  try {
    const task = { id: '2', chave_evento: 'kma1:auditfail0001', vehicle_id: 900000001,
      placa: 'TST1A01', km: 127342, reserva_token: '00000000-0000-4000-8000-000000000002',
      reserva_ate: '2099-01-01T00:00:00Z', evidencias:{id_contrato_locacao:'9000000001'} };
    let beginCalls = 0;
    let postCalls = 0;
    let finalized;
    const db = {
      beginPost: async () => { beginCalls += 1; return true; },
      finish: async message => { finalized = message; return true; },
      renew: async () => true
    };
    const bluefleet = {
      getCurrent: async () => ({ vehicleId: task.vehicle_id, placa: task.placa,
        odometroAtual: 125501, vehicleStatusName: 'LOCADO', idContratoLocacao:'9000000001',
        source:'BLUEFLEET_CONTRACT_ODOMETER_OVERVIEW',confirmacao:{name:'OS',originId:'x',updatedAt:'19/11/2026 08:00'} }),
      postHistorical: async () => { postCalls += 1; return { accepted: true }; }
    };
    const audit = { get: () => null, record: async () => { throw new Error('disco indisponivel'); } };
    const consumer = new Consumer({ db, bluefleet, audit, outbox: new Outbox(dir), mutex: new Mutex(),
      config: { lease_segundos: 180, intervalo_segundos: 1 }, log: { error() {} } });
    const outcome = await consumer.process(task);
    assert.equal(beginCalls, 1);
    assert.equal(postCalls, 0);
    assert.equal(outcome.status, 'AGUARDANDO_RECONCILIACAO');
    assert.equal(finalized.status, 'AGUARDANDO_RECONCILIACAO');
    assert.match(finalized.error, /inconclusiva.*disco indisponivel/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
