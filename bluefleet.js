'use strict';
const { normalizePlate, vehicleId, rentalContractId, parseConfirmedOdometer,
  parseConfirmedUpdatedAt, getLoginRedirect } = require('./validation');

const ORIGIN = 'https://app.bluefleet.com.br';
const REQUEST_TIMEOUT_MS = 20_000;

function vehiclePage(id) {
  return `${ORIGIN}/registry/vehicle/${id}/edit/vehicle`;
}

function vehicleFilterUrl(placa) {
  const placaNormalizada = normalizePlate(placa);

  const placaFormatada =
    `${placaNormalizada.slice(0, 3)}-${placaNormalizada.slice(3)}`;

  return `${ORIGIN}/component/vehicle/filter?search=${encodeURIComponent(placaFormatada)}&count=100`;
}

function confirmedOdometerUrl(idContratoLocacao) {
  return `${ORIGIN}/component/contract/item/${rentalContractId(idContratoLocacao)}/odometer/overview`;
}

class RemoteError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'RemoteError';
    this.httpStatus = status;
  }
}

async function checkSession(context, id) {
  try {
    const response = await context.request.get(vehiclePage(id), {
      timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
      headers: { Accept: 'text/html,application/xhtml+xml', 'Cache-Control': 'no-cache' }
    });
    const status = response.status();
    let authenticated = status === 200;
    if (authenticated) {
      const html = await response.text();
      if (/<input\b[^>]*\bname=["'](?:Email|Password)["']/i.test(html)
        || /<title[^>]*>\s*Acesso\s*-\s*Blue Fleet\s*<\/title>/i.test(html)) authenticated = false;
    }
    return { authenticated, httpStatus: status,
      redirectedToLogin: getLoginRedirect(status, response.headers().location || ''),
      checkedAt: new Date().toISOString() };
  } catch (error) {
    return { authenticated: false, httpStatus: null, networkError: true,
      errorType: error.name || 'RequestError', checkedAt: new Date().toISOString() };
  }
}

function extractVehicle(data, expected) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.data)) {
    throw new RemoteError('Resposta de consulta inesperada (nao contem data[])');
  }
  const list = data.data.filter(item => {
    try { return normalizePlate(item.licensePlate) === expected.placa; }
    catch { return false; }
  });
  if (list.length !== 1) throw new RemoteError('Placa nao encontrada de forma unica na Blue Fleet', 409);
  const item = list[0];
  if (Number(item.id) !== expected.vehicleId) {
    throw new RemoteError('ID e placa divergem na Blue Fleet; bloqueado', 409);
  }
  return {
    vehicleId: vehicleId(Number(item.id)),
    placa: normalizePlate(item.licensePlate),
    vehicleStatusName: String(item.vehicleStatusName || ''),
    identitySource: 'BLUEFLEET_WEB_VEHICLE_FILTER',
    checkedAt: new Date().toISOString()
  };
}

function extractConfirmedOdometer(data, idContratoLocacao) {
  const contract = rentalContractId(idContratoLocacao);
  if (!data || typeof data !== 'object' || !Array.isArray(data.data)) {
    throw new RemoteError('Resposta inesperada do overview confirmado (nao contem data[])', 409);
  }
  const confirmed = data.data.filter(item => String(item?.updateType || '').trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase() === 'CONFIRMADA');
  if (confirmed.length === 0) throw new RemoteError('Nenhum odometro confirmado valido para o contrato', 409);
  let parsed;
  try {
    parsed = confirmed.map(item => {
      if (typeof item.name !== 'string' || !item.name.trim() || item.originId === null || item.originId === undefined
          || String(item.originId).trim() === '') throw new Error('origem confirmada ausente');
      return {
        km: parseConfirmedOdometer(item.odometer),
        epoch: parseConfirmedUpdatedAt(item.updatedAt),
        confirmation: { name: item.name.trim(), originId: String(item.originId), updatedAt: item.updatedAt.trim(),
          confirmedAt: new Date(parseConfirmedUpdatedAt(item.updatedAt)).toISOString(), updateType: 'Confirmada' }
      };
    });
  } catch (err) { throw new RemoteError(`Overview confirmado invalido: ${err.message}`, 409); }
  const latestEpoch = Math.max(...parsed.map(item => item.epoch));
  const latest = parsed.filter(item => item.epoch === latestEpoch);
  if (new Set(latest.map(item => item.km)).size > 1) {
    throw new RemoteError('Empate de data entre odometros confirmados com KMs diferentes', 409);
  }
  latest.sort((a, b) => `${a.confirmation.name}:${a.confirmation.originId}`.localeCompare(`${b.confirmation.name}:${b.confirmation.originId}`));
  return { odometroAtual: latest[0].km, source: 'BLUEFLEET_CONTRACT_ODOMETER_OVERVIEW',
    idContratoLocacao: contract, confirmacao: latest[0].confirmation };
}

async function getCurrent(context, expected) {
  const response = await context.request.get(vehicleFilterUrl(expected.placa), {
    timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache', Referer: vehiclePage(expected.vehicleId) }
  });
  const status = response.status();
  if (getLoginRedirect(status, response.headers().location || '')) {
    throw new RemoteError('Sessao Blue Fleet expirada ou acesso negado', 503);
  }
  if (status !== 200) throw new RemoteError(`GET de identidade do veiculo retornou HTTP ${status}`, 502);
  let data;
  try { data = await response.json(); }
  catch { throw new RemoteError('GET retornou resposta nao JSON; verificar autenticacao', 503); }
  const identity = extractVehicle(data, expected);
  const overviewResponse = await context.request.get(confirmedOdometerUrl(expected.idContratoLocacao), {
    timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache', Referer: vehiclePage(expected.vehicleId) }
  });
  const overviewStatus = overviewResponse.status();
  if (getLoginRedirect(overviewStatus, overviewResponse.headers().location || '')) {
    throw new RemoteError('Sessao Blue Fleet expirada ou acesso negado', 503);
  }
  if (overviewStatus !== 200) throw new RemoteError(`GET do odometro confirmado retornou HTTP ${overviewStatus}`, 502);
  let overview;
  try { overview = await overviewResponse.json(); }
  catch { throw new RemoteError('Overview confirmado retornou resposta nao JSON', 409); }
  return { ...identity, ...extractConfirmedOdometer(overview, expected.idContratoLocacao) };
}

async function postHistorical(context, expected, payload) {
  const response = await context.request.post(`${ORIGIN}/component/vehicle/${expected.vehicleId}/odometer?isVehicleView=true`, {
    data: payload,
    timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
    headers: { Accept: 'application/json', Origin: ORIGIN, Referer: vehiclePage(expected.vehicleId) }
  });
  const status = response.status();
  let result;
  try {
    const body = await response.json();
    result = {
      code: String(body?.code ?? '').slice(0, 64),
      isSuccess: body?.isSuccess === true,
      message: String(body?.message ?? '').slice(0, 200)
    };
  } catch {
    result = { code: 'RESPOSTA_NAO_JSON', isSuccess: false };
  }
  return { httpStatus: status, accepted: status >= 200 && status < 300 && result.isSuccess, response: result };
}

module.exports = { checkSession, getCurrent, postHistorical, extractVehicle, extractConfirmedOdometer,
  vehiclePage, vehicleFilterUrl, confirmedOdometerUrl, RemoteError };
