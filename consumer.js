'use strict';
const { executeTask } = require('./operation');

class Consumer {
  constructor({ db, bluefleet, outbox, mutex, config, audit = null, log = console }) {
    Object.assign(this, { db, bluefleet, outbox, mutex, config, audit, log });
    this.stopping = false;
    this.wake = null;
  }
  stop() { this.stopping = true; this.wake?.(); }
  async deliverOutbox() {
    for (const message of await this.outbox.list()) {
      const ok = await this.db.finish(message);
      if (!ok) throw new Error(`Finalizacao recusada para token ${message.token}`);
      await this.outbox.remove(message.token);
    }
  }
  async process(task) {
    let leaseValid = true;
    const heartbeat = setInterval(async () => {
      try { if (!await this.db.renew(task.reserva_token, this.config.lease_segundos)) leaseValid = false; }
      catch { leaseValid = false; }
    }, 30_000);
    heartbeat.unref();
    let outcome;
    try {
      outcome = await executeTask({
        task, bluefleet: this.bluefleet, mutex: this.mutex, audit: this.audit,
        beforePost: async (km, expected, current) => {
          if (!leaseValid || Date.parse(task.reserva_ate) <= Date.now()) return false;
          const ok = await this.db.beginPost(task.reserva_token, km);
          if (ok && this.audit) await this.audit.record({ idempotencyKey: task.chave_evento,
            vehicleId: task.vehicle_id, placa: task.placa, odometro: task.km,
            kmBefore: km, token: task.reserva_token, state: 'POST_STARTED',
            source: current.source, idContratoLocacao: expected.idContratoLocacao,
            confirmacaoAntes: current.confirmacao });
          return ok;
        }
      });
    } finally { clearInterval(heartbeat); }
    if (outcome.result.requestSent === true && this.audit) {
      try {
        await this.audit.record({ idempotencyKey: task.chave_evento,
          vehicleId: task.vehicle_id, placa: task.placa, odometro: task.km,
          token: task.reserva_token, state: outcome.status, ...outcome.result });
      } catch (err) {
        outcome = { status: 'AGUARDANDO_RECONCILIACAO', result: {
          ...outcome.result, verifiedCurrent: false, historicalRecordVerified: false
        }, error: `Falha ao persistir auditoria apos POST: ${err.message}` };
      }
    }
    const message = { token: task.reserva_token, status: outcome.status, result: outcome.result, error: outcome.error };
    await this.outbox.put(message);
    const ok = await this.db.finish(message);
    if (!ok) throw new Error(`Finalizacao recusada para token ${task.reserva_token}`);
    await this.outbox.remove(task.reserva_token);
    return outcome;
  }
  async run() {
    await this.outbox.init();
    let delay = 1000;
    while (!this.stopping) {
      try {
        await this.deliverOutbox();
        const task = await this.db.reserve(this.config.agente, this.config.lease_segundos);
        if (task) { await this.process(task); delay = 1000; continue; }
        delay = this.config.intervalo_segundos * 1000;
      } catch (err) {
        this.log.error(`Consumidor: ${err.message}`);
        delay = Math.min(delay * 2, 30_000);
      }
      await new Promise(resolve => {
        const timer = setTimeout(() => { this.wake = null; resolve(); }, delay);
        this.wake = () => { clearTimeout(timer); this.wake = null; resolve(); };
      });
    }
  }
}

module.exports = { Consumer };
