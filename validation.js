'use strict';

const MIN_KM = 1;
const MAX_KM = 9_999_999;

function normalizePlate(value) {
  if (typeof value !== 'string') throw new Error('placa obrigatoria, em texto');
  const plate = value.toUpperCase().replace(/[\s-]/g, '');
  if (!/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(plate)) {
    throw new Error('placa invalida: informe os 7 caracteres, com ou sem hifen');
  }
  return plate;
}

function vehicleId(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error('vehicleId deve ser inteiro positivo');
  }
  return value;
}

function normalizeKm(value) {
  if (!Number.isSafeInteger(value) || value < MIN_KM || value > MAX_KM) {
    throw new Error(`odometro deve ser inteiro entre ${MIN_KM} e ${MAX_KM}`);
  }
  return value;
}

function parseOdometerDisplayed(value) {
  // Blue Fleet exibe milhares como 125.501. Nao assumir ponto decimal.
  if (typeof value !== 'string' || !/^(?:[0-9]+|[1-9][0-9]{0,2}(?:\.[0-9]{3})+)$/.test(value.trim())) {
    throw new Error('informedOdometer ausente ou em formato inesperado');
  }
  const km = Number(value.trim().replace(/\./g, ''));
  return normalizeKm(km);
}

function parseConfirmedOdometer(value) {
  if (value === 0) return 0;
  if (Number.isSafeInteger(value)) return normalizeKm(value);
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*|[1-9][0-9]{0,2}(?:\.[0-9]{3})+)$/.test(value.trim())) {
    throw new Error('odometro confirmado ausente ou em formato inesperado');
  }
  const km = Number(value.trim().replace(/\./g, ''));
  if (km === 0) return 0;
  return normalizeKm(km);
}

function rentalContractId(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    throw new Error('id_contrato_locacao obrigatorio como string de digitos positivos');
  }
  return value;
}

function parseConfirmedUpdatedAt(value) {
  if (typeof value !== 'string') throw new Error('updatedAt confirmado ausente ou invalido');
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) throw new Error('updatedAt confirmado deve usar dd/MM/yyyy HH:mm');
  const [, dd, mm, yyyy, hh, min] = match;
  const parts = { year: Number(yyyy), month: Number(mm), day: Number(dd), hour: Number(hh), minute: Number(min) };
  const nominal = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  const nominalDate = new Date(nominal);
  if (nominalDate.getUTCFullYear() !== parts.year || nominalDate.getUTCMonth() !== parts.month - 1
      || nominalDate.getUTCDate() !== parts.day || parts.hour > 23 || parts.minute > 59) {
    throw new Error('updatedAt confirmado contem data invalida');
  }
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  let epoch = nominal;
  for (let i = 0; i < 3; i += 1) {
    const shown = Object.fromEntries(formatter.formatToParts(new Date(epoch))
      .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
    epoch += nominal - Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour === 24 ? 0 : shown.hour, shown.minute);
  }
  const finalParts = Object.fromEntries(formatter.formatToParts(new Date(epoch))
    .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  if (finalParts.year !== parts.year || finalParts.month !== parts.month || finalParts.day !== parts.day
      || (finalParts.hour === 24 ? 0 : finalParts.hour) !== parts.hour || finalParts.minute !== parts.minute) {
    throw new Error('updatedAt confirmado nao representa horario valido em America/Sao_Paulo');
  }
  return epoch;
}

function parseCurrentQuery(url) {
  const params = url.searchParams;
  const plate = params.get('placa');
  const id = params.get('vehicleId');
  if (!id || !/^[1-9][0-9]{0,9}$/.test(id)) throw new Error('vehicleId obrigatorio na query');
  return { vehicleId: vehicleId(Number(id)), placa: normalizePlate(plate),
    idContratoLocacao: rentalContractId(params.get('id_contrato_locacao')) };
}

function parseUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Corpo JSON invalido');
  if (Object.hasOwn(body, 'updateLastOdometer') || Object.hasOwn(body, 'currentOdometerDate') || Object.hasOwn(body, 'modo')) {
    throw new Error('Nao informe campos internos: o servidor fixa updateLastOdometer=false e data/hora atual');
  }
  const parsed = {
    vehicleId: vehicleId(body.vehicleId),
    placa: normalizePlate(body.placa),
    odometro: normalizeKm(body.odometro),
    idContratoLocacao: rentalContractId(body.id_contrato_locacao)
  };
  if (body.idempotencyKey !== undefined) {
    if (typeof body.idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{7,127}$/.test(body.idempotencyKey)) {
      throw new Error('idempotencyKey deve ter 8 a 128 caracteres (letras, numeros, :, ., _, -)');
    }
    parsed.idempotencyKey = body.idempotencyKey;
  }
  return parsed;
}

function makeHistoricalPayload(km, now = new Date()) {
  normalizeKm(km);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('Data atual invalida');
  return {
    currentOdometer: km,
    currentOdometerDate: now.toISOString(),
    updateLastOdometer: true
  };
}

function getLoginRedirect(status, location) {
  if ([401, 403].includes(status)) return true;
  if (![301, 302, 303, 307, 308].includes(status)) return false;
  try {
    const u = new URL(location || '/', 'https://app.bluefleet.com.br');
    return u.hostname === 'login.bluefleet.com.br' || /signin-oidc|login/i.test(u.pathname);
  } catch { return false; }
}

module.exports = {
  normalizePlate, vehicleId, normalizeKm, parseOdometerDisplayed, parseConfirmedOdometer,
  rentalContractId, parseConfirmedUpdatedAt,
  parseCurrentQuery, parseUpdate, makeHistoricalPayload, getLoginRedirect
};
