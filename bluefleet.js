'use strict';
const { parse } = require('node-html-parser');
const { normalizePlate, vehicleId, parseConfirmedOdometer,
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

class RemoteError extends Error {
  constructor(code, message = code, status = 502) {
    super(message);
    this.name = 'RemoteError';
    this.code = code;
    this.httpStatus = status;
  }
}

function transportError(err) {
  if (err instanceof RemoteError) return err;
  // Playwright nem sempre fornece code. Limitar o reconhecimento ao transporte.
  const message = String(err?.message || '');
  if (err?.name === 'TargetClosedError' ||
      /(?:target page, context or browser|browser context|browser) has been closed|request context disposed/i.test(message)) {
    return new RemoteError('BROWSER_CLOSED');
  }
  if (err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT' || /timeout \d+ms exceeded|timed out after \d+ms|ETIMEDOUT/i.test(message)) {
    return new RemoteError('TIMEOUT');
  }
  if (/\b(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EPIPE)\b|socket hang up|net::ERR_/i.test(
    `${err?.code || ''} ${message}`)) return new RemoteError('NETWORK_ERROR');
  return new RemoteError('INFRASTRUCTURE_ERROR');
}

function responseError(response) {
  const status = response.status();
  const headers = response.headers();
  if (status === 403) return new RemoteError('ACCESS_DENIED', 'Acesso negado', 503);
  if (getLoginRedirect(status, headers.location)) return loginError();
  if (status === 200) return null;
  const code = status === 429 ? 'RATE_LIMITED' : status === 408 || status === 504 ? 'TIMEOUT'
    : status >= 500 ? 'REMOTE_UNAVAILABLE' : 'UNEXPECTED_RESPONSE';
  const error = new RemoteError(code, `${code} (HTTP ${status})`);
  const retry = headers['retry-after'];
  if (retry && (status === 429 || status === 503)) {
    const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    if (delay > 0 && delay < 8e15) error.retryAfterMs = delay;
  }
  return error;
}

function loginError() {
  return new RemoteError('SESSION_EXPIRED', 'Sessao Blue Fleet expirada', 503);
}

async function dispose(response) {
  // O contexto persistente retem o corpo das respostas ate o descarte.
  try { await response.dispose?.(); } catch { /* a geracao pode ja ter encerrado */ }
}

async function read(context, url, headers) {
  const response = await context.request.get(url, {
    timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
    headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache', ...headers }
  });
  const failure = responseError(response);
  if (failure) {
    failure.remoteStatus = response.status();
    await dispose(response);
    throw failure;
  }
  return response;
}

async function readIdentity(context, expected) {
  const response = await read(context, vehicleFilterUrl(expected.placa), {
    Accept: 'application/json', Referer: vehiclePage(expected.vehicleId)
  });
  let data;
  try { data = await response.json(); }
  catch (err) {
    if (isLoginDocument(parse(await response.text()))) throw loginError();
    if (err instanceof SyntaxError) throw new RemoteError('UNEXPECTED_RESPONSE');
    throw err;
  } finally { await dispose(response); }
  return extractVehicle(data, expected);
}

async function readPage(context, id) {
  const response = await read(context, vehiclePage(id), { Accept: 'text/html,application/xhtml+xml' });
  try { return await response.text(); }
  finally { await dispose(response); }
}

async function checkSession(context, id, verifyIdentity = false) {
  let httpStatus = null;
  try {
    const html = await readPage(context, id);
    httpStatus = 200;
    const root = parse(html);
    if (isLoginDocument(root)) throw loginError();
    const placa = headerPlate(root);
    confirmedFields(root);
    // Uma falha no filtro de identidade pode coexistir com cadastro HTML saudavel.
    if (verifyIdentity) await readIdentity(context, { vehicleId: Number(id), placa });
    return { authenticated: true, httpStatus, redirectedToLogin: false, checkedAt: new Date().toISOString() };
  } catch (err) {
    const failure = transportError(err);
    const errorType = failure.httpStatus === 409 ? 'UNEXPECTED_RESPONSE' : failure.code;
    return { authenticated: false, httpStatus: failure.remoteStatus ?? httpStatus,
      redirectedToLogin: errorType === 'SESSION_EXPIRED' && !!failure.remoteStatus,
      networkError: ['NETWORK_ERROR', 'TIMEOUT', 'INFRASTRUCTURE_ERROR'].includes(errorType),
      errorType, retryAfterMs: failure.retryAfterMs, checkedAt: new Date().toISOString() };
  }
}

function extractVehicle(data, expected) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.data)) {
    throw new RemoteError('UNEXPECTED_RESPONSE', 'Resposta de consulta inesperada (nao contem data[])');
  }
  const list = data.data.filter(item => {
    try { return normalizePlate(item.licensePlate) === expected.placa; }
    catch { return false; }
  });
  if (list.length !== 1) throw new RemoteError('INVALID_VEHICLE_DATA', 'Placa nao encontrada de forma unica na Blue Fleet', 409);
  const item = list[0];
  if (Number(item.id) !== expected.vehicleId) {
    throw new RemoteError('IDENTITY_MISMATCH', 'ID e placa divergem na Blue Fleet; bloqueado', 409);
  }
  return {
    vehicleId: vehicleId(Number(item.id)),
    placa: normalizePlate(item.licensePlate),
    vehicleStatusName: String(item.vehicleStatusName || ''),
    identitySource: 'BLUEFLEET_WEB_VEHICLE_FILTER',
    checkedAt: new Date().toISOString()
  };
}

function normalizedText(node) {
  return String(node?.textContent || '').replace(/\s+/g, ' ').trim();
}

function hasClasses(node, classes) {
  const names = String(node?.getAttribute?.('class') || '').split(/\s+/);
  return classes.every(name => names.includes(name));
}

function closestWithClasses(node, classes) {
  let current = node;
  while (current) {
    if (hasClasses(current, classes)) return current;
    current = current.parentNode;
  }
  return null;
}

function isLoginDocument(root) {
  const title = normalizedText(root.querySelector('title'));
  const loginInput = root.querySelectorAll('input').some(input =>
    ['email', 'password'].includes(input.getAttribute('name')?.toLowerCase()) ||
    input.getAttribute('type')?.toLowerCase() === 'password');
  return loginInput || title === 'Acesso - Blue Fleet';
}

function extractConfirmedHtml(html, expected) {
  let root;
  try { root = parse(html); }
  catch (err) { throw new RemoteError('INVALID_VEHICLE_DATA', `HTML do cadastro invalido: ${err.message}`, 409); }
  if (isLoginDocument(root)) throw loginError();

  if (!root.querySelector('div.pr-3.d-inline strong') && !root.querySelector('label.form-label')) {
    throw new RemoteError('UNEXPECTED_RESPONSE');
  }
  if (headerPlate(root) !== expected.placa) {
    throw new RemoteError('IDENTITY_MISMATCH', 'Placa do cadastro diverge da placa esperada', 409);
  }
  return confirmedFields(root);
}

function headerPlate(root) {
  const plateHeaders = root.querySelectorAll('div.pr-3.d-inline strong')
    .filter(strong => normalizedText(strong) === 'Placa:');
  const plateValues = plateHeaders.flatMap(strong => {
    const container = closestWithClasses(strong, ['pr-3', 'd-inline']);
    return container ? container.querySelectorAll('span.text-header-normal') : [];
  });
  if (plateHeaders.length !== 1 || plateValues.length !== 1 || !normalizedText(plateValues[0])) {
    throw new RemoteError('INVALID_VEHICLE_DATA', 'Placa do cabecalho ausente ou duplicada', 409);
  }
  let renderedPlate;
  try { renderedPlate = normalizePlate(normalizedText(plateValues[0])); }
  catch { throw new RemoteError('INVALID_VEHICLE_DATA', 'Placa do cabecalho invalida', 409); }
  return renderedPlate;
}

function confirmedFields(root) {
  const headings = root.querySelectorAll('h1,h2,h3,h4,h5,h6,legend,label,span,div')
    .filter(node => normalizedText(node) === 'Utilização');
  const blocks = [];
  for (const heading of headings) {
    let node = heading.parentNode;
    while (node) {
      const labels = node.querySelectorAll?.('label.form-label') || [];
      if (labels.some(label => normalizedText(label) === 'Km confirmada:')
          && labels.some(label => normalizedText(label) === 'Confirmada em:')) {
        blocks.push(node);
        break;
      }
      node = node.parentNode;
    }
  }
  const uniqueBlocks = [...new Set(blocks)];
  if (uniqueBlocks.length !== 1) throw new RemoteError('INVALID_VEHICLE_DATA', 'Bloco Utilizacao confirmado ausente ou duplicado', 409);
  const block = uniqueBlocks[0];
  const field = labelText => {
    const labels = block.querySelectorAll('label.form-label').filter(label => normalizedText(label) === labelText);
    const spans = labels.flatMap(label => {
      const group = closestWithClasses(label, ['form-group']);
      return group ? group.querySelectorAll('span.form-data') : [];
    });
    if (labels.length !== 1 || spans.length !== 1 || !normalizedText(spans[0])) {
      throw new RemoteError('INVALID_VEHICLE_DATA', `Campo ${labelText} ausente ou duplicado`, 409);
    }
    return normalizedText(spans[0]);
  };
  const kmText = field('Km confirmada:');
  const dateText = field('Confirmada em:');
  try {
    const odometroAtual = parseConfirmedOdometer(kmText);
    const epoch = parseConfirmedUpdatedAt(dateText);
    return { odometroAtual, source: 'BLUEFLEET_VEHICLE_HTML_CONFIRMED',
      confirmacao: { updatedAt: dateText, confirmedAt: new Date(epoch).toISOString() } };
  } catch (err) { throw new RemoteError('INVALID_VEHICLE_DATA', `Odometro confirmado no HTML invalido: ${err.message}`, 409); }
}

async function getCurrent(context, expected) {
  let phase = 'IDENTITY';
  try {
    const identity = await readIdentity(context, expected);
    phase = 'VEHICLE';
    const html = await readPage(context, expected.vehicleId);
    return { ...identity, ...extractConfirmedHtml(html, expected) };
  } catch (err) {
    const failure = transportError(err);
    failure.phase = phase;
    throw failure;
  }
}

async function postHistorical(context, expected, payload, onFailure = () => {}) {
  try { return await sendHistorical(context, expected, payload, onFailure); }
  catch (err) {
    const failure = transportError(err);
    failure.phase = 'POST';
    throw failure;
  }
}

async function sendHistorical(context, expected, payload, onFailure) {
  const response = await context.request.post(`${ORIGIN}/component/vehicle/${expected.vehicleId}/odometer?isVehicleView=true`, {
    data: payload,
    timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
    headers: { Accept: 'application/json', Origin: ORIGIN, Referer: vehiclePage(expected.vehicleId) }
  });
  try { return await historicalResponse(response, onFailure); }
  finally { await dispose(response); }
}

async function historicalResponse(response, onFailure) {
  const status = response.status();
  let result;
  try {
    const body = await response.json();
    result = {
      code: typeof body?.code === 'string' ? body.code.slice(0, 64) : '',
      isSuccess: typeof body?.isSuccess === 'boolean' ? body.isSuccess : null,
      message: String(body?.message ?? '').slice(0, 200)
    };
  } catch {
    result = { code: 'RESPOSTA_NAO_JSON', isSuccess: false };
  }
  if (status === 401 || status === 403 || status === 408 || status === 429 || status >= 500 ||
      (status >= 300 && status < 400)) {
    onFailure(responseError(response));
  } else if (result.code === 'RESPOSTA_NAO_JSON') {
    if (isLoginDocument(parse(await response.text()))) onFailure(loginError());
    else onFailure(new RemoteError('UNEXPECTED_RESPONSE'));
  }
  return { httpStatus: status, accepted: status >= 200 && status < 300 && result.isSuccess === true, response: result };
}

module.exports = { checkSession, getCurrent, postHistorical, extractVehicle, extractConfirmedHtml,
  vehiclePage, vehicleFilterUrl, RemoteError, transportError };
