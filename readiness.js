'use strict';
const { checkSession, getCurrent, postHistorical, vehiclePage, RemoteError, transportError } = require('./bluefleet');

const TTL = 30_000;
const BACKOFF = [5000, 10000, 20000, 40000, 60000];
const iso = time => time == null ? null : new Date(time).toISOString();

class Readiness {
  constructor({ launch, checkId, now = () => Math.floor(performance.timeOrigin + performance.now()), random = Math.random, log = console, verifyFilter = false }) {
    Object.assign(this, { launch, checkId, now, random, log });
    this.state = 'STARTING';
    this.reason = 'NOT_CHECKED';
    this.generation = null;
    this.flight = null;
    this.active = 0;
    this.failures = 0;
    this.verifyIdentity = verifyFilter;
    this.verifyFilter = verifyFilter;
    this.consumerBlocked = null;
    this.writeFault = null;
    this.counts = { probes: 0, reservations: 0, uncertain: 0, outboxPending: 0 };
  }

  snapshot() {
    const available = !!this.generation && !this.generation.closed;
    const expired = this.validUntil != null && this.now() >= this.validUntil;
    const ready = available && !expired && (this.state === 'READY' || this.state === 'HALF_OPEN');
    return { state: ready && this.state === 'HALF_OPEN' && this.active ? 'TRIAL' : expired ? 'STALE' : this.state,
      ready, contextAvailable: available,
      consumerAvailable: ready && !this.consumerBlocked && !(this.state === 'HALF_OPEN' && this.active),
      pauseReason: this.reason || (expired ? 'PROBE_DUE' : this.consumerBlocked),
      lastProbeAt: iso(this.lastProbe), nextCheckAt: iso(this.nextCheck ?? this.validUntil) };
  }

  session() {
    const { ready, pauseReason } = this.snapshot();
    return { httpStatus: null, redirectedToLogin: false, checkedAt: iso(this.lastProbe),
      ...this.lastSession, authenticated: ready, ...(!ready && { errorType: pauseReason }) };
  }

  report(event, phase) {
    this.log.info(JSON.stringify({ event, phase, at: iso(this.now()), ...this.snapshot(),
      durationMs: this.since == null ? 0 : this.now() - this.since, ...this.counts }));
  }

  pause(code, phase, retryAfterMs = 0) {
    if (this.state === 'STOPPING') return;
    this.since ??= this.now();
    this.validUntil = null;
    this.reason = code;
    this.onFailure?.(code);
    this.state = code === 'SESSION_EXPIRED' ? 'LOGIN_REQUIRED' : 'OPEN';
    const base = BACKOFF[Math.min(this.failures++, BACKOFF.length - 1)];
    const delay = Math.min(60_000, Math.round(base * (0.9 + this.random() * 0.2)));
    this.nextCheck = Math.max(this.nextCheck || 0, this.now() + Math.max(delay, retryAfterMs));
    this.report('CIRCUIT_OPEN', phase);
    this.onChange?.();
  }

  lost(generation) {
    if (generation !== this.generation || generation.closed) return;
    generation.closed = true;
    if (this.state === 'WRITE_BLOCKED') return;
    this.writeFault = null;
    this.pause('BROWSER_CLOSED', 'CONTEXT');
  }

  observeDisconnect() {
    const gen = this.generation;
    if (gen && !gen.closed && (gen.context.isClosed?.() || (gen.browser && !gen.browser.isConnected()))) {
      this.lost(gen);
    }
  }

  async contextForProbe() {
    const old = this.generation;
    if (old?.closed) {
      // Aguardar o fechamento antes de abrir o perfil. Em caso de erro, manter a referencia.
      await old.context.close();
      if (old.browser?.isConnected()) throw new RemoteError('BROWSER_CLOSED');
      this.generation = null;
    }
    if (!this.generation && this.state !== 'STOPPING') {
      const context = await this.launch();
      const browser = context.browser();
      const generation = { context, browser, closed: false };
      this.generation = generation;
      context.once('close', () => this.lost(generation));
      browser?.once('disconnected', () => this.lost(generation));
      this.observeDisconnect();
    }
    return this.generation;
  }

  async login(generation) {
    if (generation.loginPage && !generation.loginPage.isClosed()) return;
    if (!generation.alerted) {
      generation.alerted = true;
      this.report('LOGIN_MANUAL_NECESSARIO_NA_JANELA_BLUEFLEET', 'LOGIN');
    }
    const page = generation.previousLogin && !generation.previousLogin.isClosed()
      ? generation.previousLogin
      : generation.context.pages().find(p => p.url() === 'about:blank') || await generation.context.newPage();
    generation.loginPage = page;
    if (generation.previousLogin !== page) page.once('crash', () => {
      if (generation.loginPage === page) generation.loginPage = null;
      if (generation.previousLogin === page) generation.previousLogin = null;
    });
    try {
      await page.goto(vehiclePage(this.checkId), { waitUntil: 'domcontentloaded', timeout: 20_000 });
    } catch {
      // Nao interromper MFA nem navegar novamente em uma aba de login ativa.
      if (page.url() === 'about:blank') generation.loginPage = null;
    }
  }

  async probe() {
    this.state = this.generation && !this.generation.closed ? 'CHECKING' : 'RECOVERING';
    this.reason ??= 'PROBE_DUE';
    this.validUntil = this.nextCheck = null;
    try {
      const generation = await this.contextForProbe();
      if (this.state === 'STOPPING' || generation.closed) return;
      this.counts.probes++;
      const session = await checkSession(generation.context, this.checkId, this.verifyIdentity);
      if (this.state === 'STOPPING' || generation.closed) return;
      this.lastProbe = this.now();
      this.lastSession = { ...session, checkedAt: iso(this.lastProbe) };
      if (!session.authenticated) {
        this.writeFault = null;
        if (session.errorType === 'BROWSER_CLOSED') return this.lost(generation);
        this.pause(session.errorType, 'PROBE', session.retryAfterMs);
        if (session.errorType === 'SESSION_EXPIRED') await this.login(generation);
        return;
      }
      // GET saudavel nao prova que o caminho de escrita se recuperou.
      if (this.writeFault?.multiple) {
        this.reason = 'WRITE_PATH_UNAVAILABLE';
        this.state = 'WRITE_BLOCKED';
        this.since ??= this.now();
        this.onFailure?.(this.reason);
        this.report('MANUAL_CHECK_REQUIRED', 'POST');
        return;
      }
      generation.alerted = false;
      // Reusar a aba de login na mesma geracao em expiracoes futuras.
      generation.previousLogin = generation.loginPage || generation.previousLogin;
      generation.loginPage = null;
      this.verifyIdentity = this.verifyFilter;
      this.reason = null;
      this.validUntil = this.now() + TTL;
      this.state = this.failures ? 'HALF_OPEN' : 'READY';
      if (this.failures || this.counts.probes === 1) this.report('PROBE_OK', 'PROBE');
    } catch (err) {
      if (this.state !== 'LOGIN_REQUIRED' && this.state !== 'OPEN') {
        this.pause(transportError(err).code, 'RECOVERY');
      }
    }
  }

  async check() {
    if (this.state === 'STOPPING' || this.state === 'WRITE_BLOCKED') return false;
    this.observeDisconnect();
    if (this.snapshot().ready) return true;
    if (this.active || this.nextCheck > this.now()) return false;
    this.flight ??= this.probe().finally(() => { this.flight = null; });
    await this.flight;
    return this.snapshot().ready;
  }

  failed(generation, failure, phase) {
    if (generation.closed || this.state === 'STOPPING') return;
    if (failure.code === 'IDENTITY_MISMATCH') return;
    this.verifyIdentity ||= phase === 'IDENTITY';
    if (failure.code === 'BROWSER_CLOSED') return this.lost(generation);
    if (this.state === 'LOGIN_REQUIRED') return;
    if (failure.code === 'SESSION_EXPIRED') return this.pause(failure.code, phase);
    // Descartar o cache, mas so abrir o circuito se a sonda independente falhar.
    this.state = 'CHECK_REQUIRED';
    this.reason = failure.code;
    this.validUntil = null;
    this.nextCheck = Math.max(this.nextCheck || 0, this.now() + (failure.retryAfterMs || 0));
    this.report('PROBE_REQUIRED', phase);
    this.onChange?.();
  }

  // Admissao sincrona. A referencia fica presa ate terminar a operacao inteira.
  acquire() {
    this.observeDisconnect();
    if (!this.snapshot().ready || (this.state === 'HALF_OPEN' && this.active)) return null;
    const generation = this.generation;
    this.active++;
    let read = false;
    let released = false;
    const assertAvailable = (verify = false) => {
      this.observeDisconnect();
      if (released || generation !== this.generation || generation.closed || (!['READY', 'HALF_OPEN'].includes(this.state) && !(verify && this.state === 'STOPPING'))) {
        throw new RemoteError(this.reason || 'INFRASTRUCTURE_ERROR');
      }
    };
    const call = async (phase, fn) => {
      assertAvailable(phase === 'VERIFY');
      try { return await fn(); }
      catch (err) {
        const failure = transportError(err);
        this.failed(generation, failure, failure.phase || phase);
        throw failure;
      }
    };
    return {
      assertAvailable,
      getCurrent: (expected, verify) => call(verify ? 'VERIFY' : 'READ', async () => {
        const current = await getCurrent(generation.context, expected);
        read = true;
        return current;
      }),
      postHistorical: (expected, payload) => call('POST', async () => {
        const observe = failure => {
          if (['REMOTE_UNAVAILABLE','TIMEOUT','NETWORK_ERROR','ACCESS_DENIED','UNEXPECTED_RESPONSE'].includes(failure.code)) {
            const prev = this.writeFault;
            this.writeFault = { vehicle: expected.vehicleId, code: failure.code, time: this.now(),
              multiple: prev?.code === failure.code && prev.vehicle !== expected.vehicleId && this.now() - prev.time <= 600000 };
          }
        };
        try {
          const sent = await postHistorical(generation.context, expected, payload, failure => {
            observe(failure);
            this.failed(generation, failure, 'POST');
          });
          if (sent.accepted || (sent.httpStatus === 400 && sent.response?.code === 'INVALID_PREVIOUS_ODOMETER_HISTORY'
            && sent.response.isSuccess === false)) this.writeFault = null;
          return sent;
        } catch (err) { observe(transportError(err)); throw err; }
      }),
      release: () => {
        if (released) return;
        released = true;
        this.active--;
        if (read && this.state === 'HALF_OPEN') {
          this.state = 'READY';
          this.failures = 0;
          this.recoveries = (this.recoveries || 0) + 1;
          this.report('RECOVERED', 'READ');
          this.since = null;
        }
        if (!this.active) {
          this.onIdle?.();
          if (this.state === 'CHECK_REQUIRED') this.onChange?.();
        }
      }
    };
  }

  stop() {
    this.state = 'STOPPING';
    this.reason = 'STOPPING';
    this.validUntil = this.nextCheck = null;
    this.onChange?.();
  }

  async close() {
    this.stop();
    await this.flight;
    // A conexao HTTP pode ter sido abandonada antes de terminar a operacao manual.
    if (this.active) await new Promise(resolve => { this.onIdle = resolve; });
    await this.generation?.context.close();
  }
}

module.exports = { Readiness };
