'use strict';

// Relogio monotono. A renovacao confirmada vale, conservadoramente, desde o inicio da chamada.
class Lease {
  constructor(db, task, seconds, now = () => performance.now()) {
    this.db = db;
    this.token = task.reserva_token;
    this.seconds = seconds;
    this.now = now;
    this.deadline = task.deadline ?? now() + (new Date(task.reserva_ate).getTime() - Date.now());
    this.schedule();
  }
  schedule() {
    if (this.stopped || this.reason) return;
    this.timer = setTimeout(() => this.renew(), 30000);
    this.timer.unref();
  }
  renew() {
    if (this.pending) return this.pending;
    clearTimeout(this.timer);
    if (this.stopped || this.reason) return;
    const started = this.now();
    this.pending = Promise.resolve().then(() => this.db.renew(this.token, this.seconds)).then(ok => {
      if (ok === true) this.deadline = started + this.seconds * 1000;
      else this.reason = 'LEASE_REFUSED';
    }, () => { this.reason = 'LEASE_UNCERTAIN'; }).finally(() => {
      this.pending = null;
      this.schedule();
    });
    return this.pending;
  }
  valid() {
    if (!this.reason && !(this.now() < this.deadline)) this.reason = 'LEASE_EXPIRED';
    return !this.reason;
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.pending;
  }
}

module.exports = { Lease };
