'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePlate, parseOdometerDisplayed, parseConfirmedOdometer, parseConfirmedUpdatedAt,
  parseCurrentQuery, parseUpdate,
  makeHistoricalPayload, getLoginRedirect
} = require('../validation');

test('normaliza placa Mercosul com ou sem hifen', () => {
  assert.equal(normalizePlate('SDP-7F68'), 'SDP7F68');
  assert.equal(normalizePlate('sdp7f68'), 'SDP7F68');
  assert.throws(() => normalizePlate('SDP-7F68-extra'));
});
test('converte KM exibido com separador de milhar, sem interpretacao decimal', () => {
  assert.equal(parseOdometerDisplayed('125.501'), 125501);
  assert.equal(parseOdometerDisplayed('944.000'), 944000);
  assert.equal(parseOdometerDisplayed('1.234.567'), 1234567);
  assert.throws(() => parseOdometerDisplayed('125,5'));
  assert.throws(() => parseOdometerDisplayed(null));
});
test('odometro confirmado distingue zero de ausente e interpreta data de Sao Paulo',()=>{
  assert.equal(parseConfirmedOdometer('0'),0);
  assert.equal(parseConfirmedOdometer(0),0);
  assert.equal(parseConfirmedOdometer('3.703.416'),3703416);
  assert.throws(()=>parseConfirmedOdometer(null),/ausente/);
  assert.equal(new Date(parseConfirmedUpdatedAt('19/11/2026 08:20')).toISOString(),'2026-11-19T11:20:00.000Z');
  assert.throws(()=>parseConfirmedUpdatedAt('31/02/2026 08:20'),/data invalida/);
});
test('GET exige ID e placa para validacao cruzada', () => {
  assert.deepEqual(parseCurrentQuery(new URL('http://localhost/odometer/current?vehicleId=14607&placa=SDP-7F68&id_contrato_locacao=880001')),
    {vehicleId: 14607, placa: 'SDP7F68', idContratoLocacao:'880001'});
  assert.throws(() => parseCurrentQuery(new URL('http://localhost/odometer/current?vehicleId=14607')));
  assert.throws(() => parseCurrentQuery(new URL('http://localhost/odometer/current?vehicleId=14607&placa=SDP-7F68&id_contrato_locacao=0')),
    /id_contrato_locacao/);
});
test('nao aceita cliente controlar modo, data ou updateLastOdometer', () => {
  const params = {vehicleId: 14607, placa: 'SDP-7F68', odometro: 125501, id_contrato_locacao:'880001'};
  assert.deepEqual(parseUpdate(params), {vehicleId:14607, placa:'SDP7F68', odometro:125501,idContratoLocacao:'880001'});
  assert.throws(() => parseUpdate({...params, updateLastOdometer:true}));
  assert.throws(() => parseUpdate({...params, currentOdometerDate:'2026-11-18T14:05:00.000Z'}));
  assert.throws(() => parseUpdate({...params, modo:'DIRETO'}));
  assert.throws(() => parseUpdate({...params, odometro:0}));
  assert.throws(() => parseUpdate({...params, vehicleId:'14607'}));
  assert.throws(() => parseUpdate({vehicleId:14607,placa:'SDP-7F68',odometro:125501}),/id_contrato_locacao/);
});
test('data/hora do registro vem do momento da operacao, NAO do abastecimento', () => {
  const payload = makeHistoricalPayload(125501, new Date('2026-11-18T14:05:00.000Z'));
  assert.deepEqual(payload, {
    currentOdometer:125501,
    currentOdometerDate:'2026-11-18T14:05:00.000Z',
    updateLastOdometer:false
  });
});
test('reconhece redirecionamento para login', () => {
  assert.equal(getLoginRedirect(302,'https://login.bluefleet.com.br/connect/authorize'), true);
  assert.equal(getLoginRedirect(401,''),true);
  assert.equal(getLoginRedirect(200,''),false);
});
