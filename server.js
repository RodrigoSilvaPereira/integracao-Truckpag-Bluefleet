'use strict';
const http = require('node:http');
const { parseUpdate, parseCurrentQuery, makeHistoricalPayload } = require('./validation');
const { checkSession, getCurrent, postHistorical } = require('./bluefleet');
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

async function handle(req, res) {
  const host = runtime.config.api?.host || '127.0.0.1';
  const port = runtime.config.api?.porta || 8787;
  const route = new URL(req.url, `http://${host}:${port}`);
  if (req.method === 'GET' && route.pathname === '/health') {
    return json(res, 200, { ok: true, service: 'bluefleet-api-local', version: '3.0.0',
      mode: runtime.config.escrita_habilitada ? 'KM_API_V1' : 'SOMENTE_LEITURA', now: new Date().toISOString() });
  }
  if (req.method === 'GET' && route.pathname === '/odometer/current') {
    let expected;
    try { expected = parseCurrentQuery(route); }
    catch (err) { return json(res, 400, { ok: false, error: err.message }); }
    if (!runtime.context) return json(res, 503, { ok: false, error: 'BlueFleet nao inicializada' });
    try { return json(res, 200, { ok: true, ...await getCurrent(runtime.context, expected) }); }
    catch (err) { return json(res, err.httpStatus || 502, { ok: false, error: err.message }); }
  }
  if (req.method === 'GET' && route.pathname === '/session') {
    if (!runtime.context) return json(res, 503, { ok: false, error: 'BlueFleet nao inicializada' });
    return json(res, 200, { ok: true,
      session: await checkSession(runtime.context, runtime.config.bluefleet_check_id || 19694) });
  }
  if (req.method === 'POST' && (route.pathname === '/odometer/preview' || route.pathname === '/odometer/update')) {
    let expected;
    try { expected = parseUpdate(await readBody(req)); }
    catch (err) { return json(res, 400, { ok: false, error: err.message }); }
    const preview = route.pathname.endsWith('/preview');
    if (!preview && !runtime.config.escrita_habilitada) {
      return json(res, 403, { ok: false, error: 'Escrita desabilitada em config.local.json' });
    }
    if (!runtime.context) return json(res, 503, { ok: false, error: 'BlueFleet nao inicializada' });
    if (preview) {
      try {
        const current = await getCurrent(runtime.context, expected);
        return json(res, 200, { ok: true, mode: 'DRY_RUN', vehicleId: expected.vehicleId, placa: expected.placa,
          kmBlueFleetAtual: current.odometroAtual, kmSolicitado: expected.odometro,
          decision: evaluate(current.odometroAtual, expected.odometro), payloadExemplo: makeHistoricalPayload(expected.odometro) });
      } catch (err) { return json(res, err.httpStatus || 502, { ok: false, error: err.message }); }
    }
    if (!expected.idempotencyKey) return json(res, 400, { ok: false, error: 'idempotencyKey obrigatoria' });
    const task = { vehicle_id: expected.vehicleId, placa: expected.placa, km: expected.odometro,
      chave_evento: expected.idempotencyKey, evidencias: { id_contrato_locacao: expected.idContratoLocacao } };
    const bluefleet = { getCurrent: value => getCurrent(runtime.context, value),
      postHistorical: (value, payload) => postHistorical(runtime.context, value, payload) };
    let outcome = await executeTask({ task, bluefleet, mutex: runtime.mutex, audit: runtime.audit, beforePost: async (km, value, current) => {
      await runtime.audit.record({ idempotencyKey: value.idempotencyKey, vehicleId: value.vehicleId,
        placa: value.placa, odometro: value.odometro, kmBefore: km, state: 'POST_STARTED',
        source: current.source, idContratoLocacao: current.idContratoLocacao, confirmacaoAntes: current.confirmacao });
      return true;
    } });
    if (outcome.result.requestSent === true) {
      try {
        await runtime.audit.record({ idempotencyKey: expected.idempotencyKey, vehicleId: expected.vehicleId,
          placa: expected.placa, odometro: expected.odometro, state: outcome.status, ...outcome.result });
      } catch (err) {
        outcome = { status: 'AGUARDANDO_RECONCILIACAO', result: {
          ...outcome.result, verifiedCurrent: false, historicalRecordVerified: false
        }, error: `Falha ao persistir auditoria apos POST: ${err.message}` };
      }
    }
    const code = outcome.status === 'AJUSTADO' || outcome.status === 'JA_ALINHADO' ? 200
      : outcome.status === 'AGUARDANDO_RECONCILIACAO' ? 202 : 409;
    return json(res, code, { ok: code === 200, status: outcome.status, ...outcome.result, error: outcome.error });
  }
  return json(res, 404, { ok: false, error: 'Rota nao encontrada' });
}

async function startServer(value) {
  configure(value);
  const server = http.createServer((req, res) => handle(req, res).catch(err => {
    if (!res.headersSent) json(res, 500, { ok: false, error: err.message });
  }));
  await new Promise((resolve, reject) => server.listen(value.config.api.porta, '127.0.0.1', err => err ? reject(err) : resolve()));
  return server;
}

module.exports = { handle, evaluate, configure, startServer };
