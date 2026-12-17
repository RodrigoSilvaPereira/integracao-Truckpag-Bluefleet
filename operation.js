'use strict';
const { RemoteError } = require('./bluefleet');
const { normalizePlate, vehicleId, normalizeKm, makeHistoricalPayload } = require('./validation');

function evaluate(current, requested) {
  if (current === requested) return 'ALINHADO_SEM_ESCRITA';
  if (current > requested) return 'REVISAO_BLUEFLEET_MAIOR';
  return 'PRONTO_PARA_REGISTRO_HISTORICO';
}

function expectedFromTask(task) {
  return {
    vehicleId: vehicleId(Number(task.vehicle_id ?? task.vehicleId)),
    placa: normalizePlate(task.placa),
    odometro: normalizeKm(Number(task.km ?? task.odometro)),
    idempotencyKey: String((task.chave_evento ?? task.idempotencyKey) || '')
  };
}

function confirmedReference(current, suffix) {
  return { source: current.source, [`confirmacao${suffix}`]: current.confirmacao };
}

function result(status, data = {}, error = null) {
  const code = status === 'AGUARDANDO_RECONCILIACAO' ? 'OUTCOME_UNCERTAIN'
    : status === 'REVISAO' ? data.code || 'BUSINESS_REJECTION' : data.code;
  return { status, result: data, error, code };
}

function classifyReadError(err) {
  const code = err instanceof RemoteError ? err.code : 'INFRASTRUCTURE_ERROR';
  const phase = err instanceof RemoteError ? err.phase || 'READ' : 'READ';
  if (code === 'IDENTITY_MISMATCH' || code === 'INVALID_VEHICLE_DATA') {
    return result('REVISAO', { requestSent: false, code, phase }, err.message);
  }
  return result('ERRO_TEMPORARIO', { requestSent: false, code, phase }, code);
}

async function executeTask(options) {
  const { task, bluefleet, beforePost, mutex, audit = null, now = () => new Date() } = options;
  let expected;
  try { expected = expectedFromTask(task); }
  catch (err) { return result('REVISAO', { requestSent: false }, err.message); }
  if (!expected.idempotencyKey) return result('REVISAO', { requestSent: false }, 'chave_evento ausente');

  return mutex.runExclusive(async () => {
    let prior;
    try { prior = audit ? await audit.get(expected.idempotencyKey) : null; }
    catch (err) { return result('ERRO_TEMPORARIO', {}, `Falha ao consultar auditoria: ${err.message}`); }
    if (prior) {
      return result('AGUARDANDO_RECONCILIACAO', {
        requestSent: prior.requestSent ?? 'POSSIVEL',
        requestAccepted: prior.requestAccepted ?? null,
        verifiedCurrent: false,
        kmBefore: prior.kmBefore ?? null,
        kmAfter: prior.kmAfter ?? null,
        historicalRecordVerified: false,
        auditState: prior.state || 'DESCONHECIDO'
      }, 'Chave possui tentativa anterior; reconciliar sem novo POST');
    }

    // A consulta de uma chave previamente protegida independe do navegador.
    if (!bluefleet) return classifyReadError(new RemoteError('NOT_STARTED'));
    let current;
    try { current = await bluefleet.getCurrent(expected); }
    catch (err) { return classifyReadError(err); }

    let identityMatches = false;
    try {
      identityMatches = Number(current.vehicleId) === expected.vehicleId
        && normalizePlate(current.placa) === expected.placa;
    } catch { identityMatches = false; }
    if (!identityMatches) {
      return result('REVISAO', { requestSent: false, code: 'IDENTITY_MISMATCH', kmAfter: current.odometroAtual }, 'ID ou placa divergem na BlueFleet');
    }
    const beforeReference = confirmedReference(current, 'Antes');
    const decision = evaluate(current.odometroAtual, expected.odometro);
    if (decision === 'ALINHADO_SEM_ESCRITA') {
      return result('JA_ALINHADO', { requestSent: false, kmBefore: current.odometroAtual,
        kmAfter: expected.odometro, ...beforeReference });
    }
    if (decision === 'REVISAO_BLUEFLEET_MAIOR') {
      return result('REVISAO', { requestSent: false, kmBefore: current.odometroAtual,
        kmAfter: current.odometroAtual, ...beforeReference }, 'BlueFleet possui KM confirmado maior; reducao bloqueada');
    }
    const normalizedStatus = String(current.vehicleStatusName || current.situacao || '').toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    if (!normalizedStatus || normalizedStatus === 'VENDIDO') {
      return result('REVISAO', { requestSent: false, kmBefore: current.odometroAtual,
        kmAfter: current.odometroAtual, ...beforeReference }, `Status impede escrita: ${normalizedStatus || 'VAZIO'}`);
    }

    // Ainda nao chamamos iniciar_post. A partir da chamada, qualquer duvida reconcilia.
    try { bluefleet.assertAvailable?.(); }
    catch (err) { return classifyReadError(err); }
    let marked;
    try { marked = await beforePost(current.odometroAtual, expected, current); }
    catch (err) {
      return result('AGUARDANDO_RECONCILIACAO', {
        requestSent: 'POSSIVEL', requestAccepted: null, verifiedCurrent: false,
        kmBefore: current.odometroAtual, kmAfter: null, historicalRecordVerified: false, ...beforeReference
      }, `Confirmacao de iniciar_post inconclusiva: ${err.message}`);
    }
    if (marked !== true) return result('ERRO_TEMPORARIO', {}, 'Reserva invalida ou vencida; POST nao iniciado');

    const payload = makeHistoricalPayload(expected.odometro, now());
    let sent;
    try {
      if (options.allowSend && !options.allowSend()) throw new Error('Envio bloqueado apos marcador');
      options.phase?.('POST');
      sent = await bluefleet.postHistorical(expected, payload);
    }
    catch (err) {
      return result('AGUARDANDO_RECONCILIACAO', {
        requestSent: 'POSSIVEL', kmBefore: current.odometroAtual, kmAfter: null,
        historicalRecordVerified: false, ...beforeReference
      }, `Resultado do POST incerto: ${err.message}`);
    }
    const invalidPreviousHistory = sent?.accepted === false
      && sent.httpStatus === 400
      && sent.response?.isSuccess === false
      && sent.response?.code === 'INVALID_PREVIOUS_ODOMETER_HISTORY';
    if (invalidPreviousHistory) {
      const message = String(sent.response.message ?? '');
      return result('REVISAO', {
        requestSent: true, requestAccepted: false, verifiedCurrent: false,
        kmBefore: current.odometroAtual, kmAfter: null, historicalRecordVerified: false,
        bluefleet: sent, ...beforeReference
      }, `BlueFleet HTTP 400 ${sent.response.code}; mensagem: ${message}`);
    }
    if (!sent?.accepted) {
      return result('AGUARDANDO_RECONCILIACAO', {
        requestSent: true, requestAccepted: false, verifiedCurrent: false,
        kmBefore: current.odometroAtual, kmAfter: null, historicalRecordVerified: false,
        bluefleet: sent || null, ...beforeReference
      }, 'POST nao teve aceitacao conclusiva; nao reenviar');
    }

    let verified;
    options.phase?.('VERIFY');
    try { verified = await bluefleet.getCurrent(expected, true); }
    catch (err) {
      return result('AGUARDANDO_RECONCILIACAO', {
        requestSent: true, requestAccepted: true, verifiedCurrent: false,
        kmBefore: current.odometroAtual, kmAfter: null, historicalRecordVerified: false,
        bluefleet: sent, ...beforeReference
      }, `POST aceito, mas GET de verificacao falhou: ${err.message}`);
    }
    if (verified.odometroAtual !== expected.odometro) {
      return result('AGUARDANDO_RECONCILIACAO', {
        requestSent: true, requestAccepted: true, verifiedCurrent: false,
        kmBefore: current.odometroAtual, kmAfter: verified.odometroAtual,
        historicalRecordVerified: false, bluefleet: sent, ...beforeReference,
        ...confirmedReference(verified, 'Depois')
      }, 'POST aceito, mas KM vigente nao foi confirmado exatamente');
    }
    return result('AJUSTADO', {
      requestSent: true, requestAccepted: true, verifiedCurrent: true,
      kmBefore: current.odometroAtual, kmAfter: verified.odometroAtual,
      historicalRecordVerified: false, bluefleet: sent, ...beforeReference,
      ...confirmedReference(verified, 'Depois')
    });
  });
}

module.exports = { executeTask, evaluate, expectedFromTask };
