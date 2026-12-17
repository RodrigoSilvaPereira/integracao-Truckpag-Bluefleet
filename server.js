'use strict';
const http = require('node:http');
const { parseUpdate, parseCurrentQuery, makeHistoricalPayload } = require('./validation');
const { RemoteError } = require('./bluefleet');
const { executeTask, evaluate } = require('./operation');
const { Mutex } = require('./mutex');

const fallbackRuntime = { config: { escrita_habilitada: false, api: { host: '127.0.0.1', porta: 8787 } }, mutex: new Mutex() };
let runtime = fallbackRuntime;

function configure(value) { runtime = value || fallbackRuntime; }
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 8192) throw new Error('Corpo excede o limite de 8 KB');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('JSON invalido'); }
}

function unavailable(res) {
  return json(res, 503, { ok: false, error: 'BlueFleet indisponivel' });
}

async function manualAdmission(health) {
  if (health?.snapshot().state === 'STALE') await health.check();
  return health?.acquire();
}

function readFailure(res, err) {
  return err instanceof RemoteError
    ? json(res, err.httpStatus, { ok: false, error: err.code })
    : json(res, 502, { ok: false, error: 'INFRASTRUCTURE_ERROR' });
}

async function handle(req, res, runtimeValue = runtime) {
  const currentRuntime = runtimeValue;
  const health = currentRuntime.readiness;
  const host = currentRuntime.config.api?.host || '127.0.0.1';
  const port = currentRuntime.config.api?.porta || 8787;
  const route = new URL(req.url, `http://${host}:${port}`);
  if (req.method === 'GET' && route.pathname === '/health') {
    return json(res, 200, { ok: true, service: 'bluefleet-api-local', version: '3.0.0',
      metrics: currentRuntime.monitor?.snapshot(),
      operational: health?.snapshot() || { state: 'INACTIVE', ready: false, consumerAvailable: false,
        contextAvailable: false, pauseReason: 'NOT_STARTED', lastProbeAt: null, nextCheckAt: null },
      mode: currentRuntime.config.escrita_habilitada ? 'KM_API_V1' : 'SOMENTE_LEITURA', now: new Date().toISOString() });
  }
  if (req.method === 'GET' && route.pathname === '/odometer/current') {
    let expected;
    try { expected = parseCurrentQuery(route); }
    catch (err) { return json(res, 400, { ok: false, error: err.message }); }
    const admission = await manualAdmission(health);
    if (!admission) return unavailable(res);
    try { return json(res, 200, { ok: true, ...await admission.getCurrent(expected) }); }
    catch (err) { return readFailure(res, err); }
    finally { admission.release(); }
  }
  if (req.method === 'GET' && route.pathname === '/session') {
    if (!health) return unavailable(res);
    await health.check();
    return json(res, 200, { ok: true, session: health.session(), operational: health.snapshot() });
  }
  if (req.method === 'POST' && (route.pathname === '/odometer/preview' || route.pathname === '/odometer/update')) {
    let expected;
    try { expected = parseUpdate(await readBody(req)); }
    catch (err) { return json(res, 400, { ok: false, error: err.message }); }
    const preview = route.pathname.endsWith('/preview');
    if (!preview && !currentRuntime.config.escrita_habilitada) {
      return json(res, 403, { ok: false, error: 'Escrita desabilitada em config.local.json' });
    }
    if (preview) {
      const admission = await manualAdmission(health);
      if (!admission) return unavailable(res);
      try {
        const current = await admission.getCurrent(expected);
        return json(res, 200, { ok: true, mode: 'DRY_RUN', vehicleId: expected.vehicleId, placa: expected.placa,
          kmBlueFleetAtual: current.odometroAtual, kmSolicitado: expected.odometro,
          decision: evaluate(current.odometroAtual, expected.odometro), payloadExemplo: makeHistoricalPayload(expected.odometro) });
      } catch (err) { return readFailure(res, err); }
      finally { admission.release(); }
    }
    if (!expected.idempotencyKey) return json(res, 400, { ok: false, error: 'idempotencyKey obrigatoria' });
    const task = { vehicle_id: expected.vehicleId, placa: expected.placa, km: expected.odometro,
      chave_evento: expected.idempotencyKey };
    const admission = await manualAdmission(health);
    if (!admission && (health || !currentRuntime.audit)) return unavailable(res);
    let outcome;
    const monitor = currentRuntime.monitor;
    if (monitor) monitor.manual = (monitor.manual || 0) + 1;
    try {
      outcome = await executeTask({ task, bluefleet: admission, mutex: currentRuntime.mutex, audit: currentRuntime.audit, beforePost: async (km, value, current) => {
        await currentRuntime.audit.record({ idempotencyKey: value.idempotencyKey, vehicleId: value.vehicleId,
          placa: value.placa, odometro: value.odometro, kmBefore: km, state: 'POST_STARTED',
          source: current.source, confirmacaoAntes: current.confirmacao });
        return true;
      } });
    } finally {
      admission?.release();
      if (monitor) monitor.manual--;
    }
    if (!admission && !outcome.result.auditState) return unavailable(res);
    if (outcome.result.requestSent === true) {
      try {
        await currentRuntime.audit.record({ idempotencyKey: expected.idempotencyKey, vehicleId: expected.vehicleId,
          placa: expected.placa, odometro: expected.odometro, state: outcome.status, ...outcome.result });
      } catch (err) {
        outcome = { status: 'AGUARDANDO_RECONCILIACAO', result: {
          ...outcome.result, verifiedCurrent: false, historicalRecordVerified: false
        }, error: 'Falha ao persistir auditoria apos POST' };
      }
    }
    const code = outcome.status === 'AJUSTADO' || outcome.status === 'JA_ALINHADO' ? 200
      : outcome.status === 'AGUARDANDO_RECONCILIACAO' ? 202 : 409;
    const result = { ...outcome.result };
    if (result.bluefleet?.response) {
      const { code: remoteCode, isSuccess } = result.bluefleet.response;
      const safeCode = ['INVALID_PREVIOUS_ODOMETER_HISTORY','SUCCESS','RESPOSTA_NAO_JSON'].includes(remoteCode)
        ? remoteCode : 'REMOTE_RESPONSE';
      result.bluefleet = { ...result.bluefleet, response: { code: safeCode, isSuccess, message: '' } };
    }
    return json(res, code, { ok: code === 200, status: outcome.status, ...result, error: outcome.error ? outcome.code || outcome.status : null });
  }
  return json(res, 404, { ok: false, error: 'Rota nao encontrada' });
}

async function startServer(value) {
  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000,
    keepAliveTimeout: 5000 }, (req, res) => handle(req, res, value).catch(() => {
    if (!res.headersSent) json(res, 500, { ok: false, error: 'INTERNAL_ERROR' });
  }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(value.config.api.porta, '127.0.0.1', () => {
      server.off('error', reject);
      server.on('error', () => value.onError?.());
      resolve();
    });
  });
  return server;
}

module.exports = { handle, evaluate, configure, startServer };
