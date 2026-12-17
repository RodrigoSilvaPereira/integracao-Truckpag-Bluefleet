'use strict';
const fs = require('node:fs');
const path = require('node:path');
const iso = time => time == null ? null : new Date(time).toISOString();

// Recebe eventos construidos internamente. Nunca serializa excecoes, tarefas ou respostas.
function logger(dir, name = 'operations', limit = 2 * 1024 * 1024) {
  const file = path.join(dir, name + '.log');
  const write = line => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (fs.existsSync(file) && fs.statSync(file).size >= limit) {
        for (let i = 3; i > 0; i--) {
          const source = i === 1 ? file : file + '.' + (i - 1);
          if (fs.existsSync(source)) fs.renameSync(source, file + '.' + i);
        }
      }
      fs.appendFileSync(file, line + '\n', { mode: 0o600 });
    } catch {
      if (!write.failed) console.error('{"event":"LOG_WRITE_FAILED"}');
      write.failed = true;
    }
    console.log(line);
  };
  return { info: write, error: write };
}

class Monitor {
  constructor({ db, health, log, now = Date.now, restarts = 0, dir }) {
    Object.assign(this, { db, health, log, now, restarts, dir });
    this.start = now();
    this.alerts = new Map();
    this.totals = { completed: 0, adjusted: 0, aligned: 0, reviews: 0, temporary: 0, reconciliation: 0 };
    this.samples = [];
    this.growth = 0;
    this.phase('STARTUP');
    db.onFailure = code => this.error(code);
  }
  phase(name) {
    this.stage = name;
    this.stageAt = this.now();
    if (name === 'CYCLE') this.cycleAt = this.stageAt;
  }
  completed(status) {
    const key = { AJUSTADO: 'adjusted', JA_ALINHADO: 'aligned', REVISAO: 'reviews',
      ERRO_TEMPORARIO: 'temporary', AGUARDANDO_RECONCILIACAO: 'reconciliation' }[status];
    this.totals.completed++;
    if (key) this.totals[key]++;
    this.operationAt = this.now();
    if (key !== 'temporary') this.terminalAt = this.operationAt;
    if (key === 'aligned' || key === 'adjusted') this.successAt = this.operationAt;
  }
  alert(code, active) {
    const before = this.alerts.get(code);
    if (active) {
      if (before != null && this.now() - before < 900000) return;
      this.alerts.set(code, this.now());
    } else if (!this.alerts.delete(code)) return;
    this.log.info(JSON.stringify({ at: iso(this.now()), event: active ? 'ALERT' : 'RESOLVED', code }));
  }
  error(code) {
    this.lastError = { code, at: iso(this.now()) };
    this.alert(code, true);
  }
  beat() {
    this.heartbeat = this.now();
    const health = this.health;
    this.alert('LOGIN_REQUIRED', health.state === 'LOGIN_REQUIRED');
    this.alert('WRITE_PATH_UNAVAILABLE', health.state === 'WRITE_BLOCKED');
    this.alert('PROLONGED_OUTAGE', !health.snapshot().ready && health.since != null && this.now() - health.since >= 300000);
    this.alert('RECOVERY_FAILURES', health.failures >= 5 && !health.snapshot().ready);
    if (this.dir) {
      try {
        const disk = fs.statfsSync(this.dir);
        this.alert('STORAGE_UNAVAILABLE', false);
        this.alert('LOW_DISK', disk.bavail * disk.bsize < 256 * 1024 * 1024);
      } catch { this.alert('STORAGE_UNAVAILABLE', true); }
    }
  }
  async sample() {
    if (this.pending) return this.pending;
    this.pending = this.db.diagnostics().then(data => {
      const time = this.now();
      this.growth = data.backlog > this.global?.backlog ? this.growth + 1 : 0;
      this.global = { ...data, sampledAt: iso(time) };
      const done = this.totals.completed - this.totals.temporary;
      this.samples.push({ time, done, backlog: data.backlog });
      if (this.samples.length > 16) this.samples.shift();
      const first = this.samples[0];
      const minutes = (time - first.time) / 60000;
      this.rate = minutes > 0 ? (done - first.done) / minutes : null;
      const net = first.backlog - data.backlog;
      this.eta = minutes >= 5 && net > 0 && data.eligible > 0 ? Math.ceil(minutes * data.backlog / net) : null;
      this.alert('COUNTER_ANOMALY', data.counters + data.gaps + data.duplicates + data.over_limit > 0);
      this.alert('RESERVATION_ANOMALY', data.inconsistent + data.expired > 0);
      this.alert('PENDING_RECONCILIATION', data.reconciliation > 0);
      this.alert('BACKLOG_GROWING', this.growth >= 5);
      this.alert('STALE_TASK', data.stalled > 0);
      this.eligibleSince = data.eligible ? this.eligibleSince ?? time : null;
      this.alert('NO_PROGRESS', data.eligible && time - Math.max(this.eligibleSince, this.terminalAt || 0) >= 600000);
      this.alert('DIAGNOSTICS_FAILED', false);
    }).catch(() => this.error('DIAGNOSTICS_FAILED')).finally(() => { this.pending = null; });
    return this.pending;
  }
  snapshot() {
    const h = this.health;
    const state = h.snapshot();
    const lastCycle = this.cycleAt;
    const blocked = this.stage === 'IDLE' && this.nextCycle != null && this.now() - this.nextCycle > 60000;
    const active = ['WAIT_OR_READ','MARKER','POST','VERIFY','PERSIST','FINISH'].includes(this.stage);
    return { local: { uptimeSeconds: Math.floor((this.now()-this.start)/1000),
      lastHeartbeat: iso(this.heartbeat), lastCycle: iso(lastCycle), overdue: blocked, nextCycle: iso(this.nextCycle), lastOperation: iso(this.operationAt),
      lastSuccess: iso(this.successAt), lastError: this.lastError || null,
      phase: this.stage, phaseSince: iso(this.stageAt), inFlight: active || !!this.manual,
      manualActive: this.manual || 0, authenticated: state.ready,
      breaker: h.state === 'WRITE_BLOCKED' ? 'OPEN' : h.failures ? (state.ready ? 'HALF_OPEN' : 'OPEN') : state.ready ? 'CLOSED' : 'CHECKING',
      pausedMs: state.ready || h.since == null ? 0 : Math.max(0,this.now()-h.since),
      recoveries: h.recoveries || 0, restarts: this.restarts, ...h.counts, ...this.totals,
      pgLastOk: iso(this.db.lastOk), pgFailures: this.db.failures, alerts: [...this.alerts.keys()],
      terminalPerMinute: this.rate ?? null, estimatedDrainMinutes: this.eta ?? null },
      global: this.global || null };
  }
}

module.exports = { Monitor, logger };
