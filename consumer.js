'use strict';
const { Lease } = require('./lease');
const { dbReason } = require('./database');
const { executeTask } = require('./operation');

class Consumer {
  constructor({ db, bluefleet, readiness, outbox, mutex, config, audit = null, log = console, monitor }) {
    Object.assign(this, { db, bluefleet, readiness, outbox, mutex, config, audit, log, monitor });
    if (readiness) readiness.onChange = () => this.wake?.();
    this.stopping = false;
    this.wake = null;
  }
  stop() { this.stopping = true; this.readiness?.stop(); this.wake?.(); }
  async deliverOutbox() {
    if (this.pending) {
      await this.outbox.put(this.pending);
      this.pending = null;
    }
    const { messages, problems } = this.outbox.scan ? await this.outbox.scan()
      : { messages: await this.outbox.list(), problems: [] };
    if (this.readiness) this.readiness.counts.outboxPending = messages.length + problems.length;
    for (const message of messages) {
      this.monitor?.phase('REPLAY');
      const ok = await this.db.finish(message);
      if (ok === true) await this.outbox.remove(message.token);
      else if (['REVISAO','ERRO_TEMPORARIO','JA_ALINHADO'].includes(message.status)
        && message.result?.requestSent === false && !message.result?.bluefleet
        && await this.db.expiredWithoutPost?.(message.token) === true) {
        await this.outbox.quarantine(message.token);
        this.monitor?.error('OUTBOX_QUARANTINED');
      } else {
        problems.push(Object.assign(new Error('OUTBOX_CONFLICT'), { code: 'OUTBOX_CONFLICT' }));
        continue;
      }
      if (this.readiness) this.readiness.counts.outboxPending--;
    }
    if (problems.length) throw problems[0];
  }
  async process(task, bluefleet = this.bluefleet) {
    const lease = new Lease(this.db, task, this.config.lease_segundos);
    const metrics = this.monitor;
    metrics?.phase('WAIT_OR_READ');
    let outcome;
    try {
      outcome = await executeTask({
        task, bluefleet, mutex: this.mutex, audit: this.audit,
        allowSend: () => lease.valid() && !this.stopping,
        phase: name => metrics?.phase(name),
        beforePost: async (km, expected, current) => {
          await lease.stop();
          if (!lease.valid() || this.stopping) return false;
          try { bluefleet.assertAvailable?.(); } catch { return false; }
          metrics?.phase('MARKER');
          const ok = await this.db.beginPost(task.reserva_token, km);
          if (ok && this.audit) await this.audit.record({ idempotencyKey: task.chave_evento,
            vehicleId: task.vehicle_id, placa: task.placa, odometro: task.km,
            kmBefore: km, token: task.reserva_token, state: 'POST_STARTED',
            source: current.source, confirmacaoAntes: current.confirmacao });
          return ok;
        }
      });
    } finally { await lease.stop(); }
    if (lease.reason) {
      metrics?.error(lease.reason);
      if (outcome.status === 'ERRO_TEMPORARIO') outcome.error = lease.reason;
    }
    metrics?.phase('PERSIST');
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
    if (this.readiness && outcome.status === 'AGUARDANDO_RECONCILIACAO') {
      this.readiness.counts.uncertain++;
      this.readiness.report('OUTCOME_UNCERTAIN', 'FINALIZE');
    }
    this.pending = message;
    await this.outbox.put(message);
    metrics?.phase('FINISH');
    this.pending = null;
    if (this.readiness) this.readiness.counts.outboxPending++;
    const ok = await this.db.finish(message);
    if (ok !== true) throw Object.assign(new Error('OUTBOX_CONFLICT'), { code: 'OUTBOX_CONFLICT' });
    await this.outbox.remove(task.reserva_token);
    metrics?.completed(outcome.status);
    if (this.readiness) this.readiness.counts.outboxPending--;
    return outcome;
  }
  async cycle() {
    const health = this.readiness;
    const idle = this.config.intervalo_segundos * 1000;
    if (this.monitor) this.monitor.nextCycle = null;
    this.monitor?.phase('CYCLE');
    await this.deliverOutbox();
    for (const code of ['OUTBOX_CONFLICT','OUTBOX_CORRUPT','PERSISTENCE_ERROR','ENOSPC']) this.monitor?.alert(code, false);
    if (this.stopping) return 0;
    if (this.audit?.failed) throw Object.assign(new Error('AUDIT_UNAVAILABLE'), { code: 'AUDIT_UNAVAILABLE' });
    if (this.reserveAfter > health.now()) return Math.min(idle, this.reserveAfter - health.now());
    if (this.db.ping) {
      this.monitor?.phase('DB_CHECK');
      await this.db.ping();
      if (this.stopping) return 0;
    }
    health.consumerBlocked = null;
    this.monitor?.phase('PROBE');
    await health.check();
    if (this.stopping) return 0;
    if (health.state === 'WRITE_BLOCKED') return idle;
    const admission = health.acquire();
    if (!admission) {
      const remaining = health.nextCheck - health.now();
      return remaining > 0 ? Math.min(idle, remaining) : 1000;
    }
    try {
      let task;
      this.monitor?.phase('RESERVE');
      try { task = await this.db.reserve(this.config.agente, this.config.lease_segundos); }
      catch (err) {
        this.monitor?.error(dbReason(err));
        // O commit pode existir, sem token conhecido. Deixar o SQL resolver a expiracao.
        this.reserveAfter = health.now() + this.config.lease_segundos * 1000;
        health.consumerBlocked = 'RESERVATION_UNCERTAIN';
        health.report('RESERVATION_UNCERTAIN', 'RESERVE');
        return Math.min(idle, this.config.lease_segundos * 1000);
      }
      for (const code of ['DB_UNIQUE_CONFLICT','DB_TIMEOUT','DB_UNAVAILABLE','DB_ACCESS_DENIED']) this.monitor?.alert(code, false);
      if (!task) return health.snapshot().ready ? idle : 0;
      health.counts.reservations++;
      await this.process(task, admission);
      return 0;
    } finally { admission.release(); }
  }

  async run() {
    if (!this.readiness) throw new Error('Prontidao obrigatoria para reservar');
    await this.outbox.init();
    let delay = 1000;
    while (!this.stopping) {
      try {
        delay = await this.cycle();
        if (!delay || this.stopping) continue;
      } catch (err) {
        const reason = ['AUDIT_UNAVAILABLE','OUTBOX_CORRUPT','OUTBOX_CONFLICT','ENOSPC'].includes(err.code)
          ? err.code : this.db.failures ? this.db.lastError : 'PERSISTENCE_ERROR';
        this.readiness.consumerBlocked = reason;
        if (this.monitor) this.monitor.error(reason);
        else this.log.error(JSON.stringify({ event: 'CONSUMER_ERROR', phase: 'QUEUE', ...this.readiness.snapshot() }));
        delay = Math.min(Math.max(delay, 1000) * 2, 30_000);
      }
      if (this.stopping) break;
      this.monitor?.phase('IDLE');
      if (this.monitor) this.monitor.nextCycle = this.monitor.now() + delay;
      await new Promise(resolve => {
        const timer = setTimeout(() => { this.wake = null; resolve(); }, delay);
        this.wake = () => { clearTimeout(timer); this.wake = null; resolve(); };
      });
    }
  }
}

module.exports = { Consumer };
