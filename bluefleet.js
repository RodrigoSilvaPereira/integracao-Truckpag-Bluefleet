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
      if (isLoginDocument(parse(html))) authenticated = false;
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
  const loginInput = root.querySelectorAll('input').some(input => ['Email', 'Password'].includes(input.getAttribute('name')));
  return loginInput || title === 'Acesso - Blue Fleet';
}

function extractConfirmedHtml(html, expected) {
  let root;
  try { root = parse(html); }
  catch (err) { throw new RemoteError(`HTML do cadastro invalido: ${err.message}`, 409); }
  if (isLoginDocument(root)) throw new RemoteError('Sessao Blue Fleet expirada ou acesso negado', 503);

  const plateHeaders = root.querySelectorAll('div.pr-3.d-inline strong')
    .filter(strong => normalizedText(strong) === 'Placa:');
  const plateValues = plateHeaders.flatMap(strong => {
    const container = closestWithClasses(strong, ['pr-3', 'd-inline']);
    return container ? container.querySelectorAll('span.text-header-normal') : [];
  });
  if (plateHeaders.length !== 1 || plateValues.length !== 1 || !normalizedText(plateValues[0])) {
    throw new RemoteError('Placa do cabecalho ausente ou duplicada', 409);
  }
  let renderedPlate;
  try { renderedPlate = normalizePlate(normalizedText(plateValues[0])); }
  catch { throw new RemoteError('Placa do cabecalho invalida', 409); }
  if (renderedPlate !== expected.placa) throw new RemoteError('Placa do cadastro diverge da placa esperada', 409);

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
  if (uniqueBlocks.length !== 1) throw new RemoteError('Bloco Utilizacao confirmado ausente ou duplicado', 409);
  const block = uniqueBlocks[0];
  const field = labelText => {
    const labels = block.querySelectorAll('label.form-label').filter(label => normalizedText(label) === labelText);
    const spans = labels.flatMap(label => {
      const group = closestWithClasses(label, ['form-group']);
      return group ? group.querySelectorAll('span.form-data') : [];
    });
    if (labels.length !== 1 || spans.length !== 1 || !normalizedText(spans[0])) {
      throw new RemoteError(`Campo ${labelText} ausente ou duplicado`, 409);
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
  } catch (err) { throw new RemoteError(`Odometro confirmado no HTML invalido: ${err.message}`, 409); }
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
  const pageResponse = await context.request.get(vehiclePage(expected.vehicleId), {
    timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, failOnStatusCode: false,
    headers: { Accept: 'text/html,application/xhtml+xml', 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' }
  });
  const pageStatus = pageResponse.status();
  if (getLoginRedirect(pageStatus, pageResponse.headers().location || '')) {
    throw new RemoteError('Sessao Blue Fleet expirada ou acesso negado', 503);
  }
  if (pageStatus !== 200) throw new RemoteError(`GET do cadastro do veiculo retornou HTTP ${pageStatus}`, 502);
  let html;
  try { html = await pageResponse.text(); }
  catch { throw new RemoteError('Cadastro do veiculo retornou resposta ilegivel', 409); }
  return { ...identity, ...extractConfirmedHtml(html, expected) };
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

module.exports = { checkSession, getCurrent, postHistorical, extractVehicle, extractConfirmedHtml,
  vehiclePage, vehicleFilterUrl, RemoteError };
