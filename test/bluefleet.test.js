'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getCurrent, extractVehicle, extractConfirmedOdometer, postHistorical, RemoteError,
  vehicleFilterUrl, confirmedOdometerUrl } = require('../bluefleet');

const expected = {vehicleId:14607, placa:'SDP7F68', idContratoLocacao:'880001'};
const vehicleSource = {data:[{id:14607,licensePlate:'SDP-7F68',informedOdometer:'9.999.999',vehicleStatusName:'LOCADO'}]};
const overview = {data:[
  {name:'Manual',originId:'m1',odometer:'554.365',updatedAt:'19/11/2026 08:20',updateType:'Confirmada'},
  {name:'Telemetria',originId:'t1',odometer:'3.703.416',updatedAt:'19/11/2026 09:00',updateType:'Estimada'},
  {name:'OS',originId:'os1',odometer:'535.516',updatedAt:'19/11/2026 09:44',updateType:'Confirmada'}
]};
function fakeResponse({status=200,json=vehicleSource,location=''}) {
  return {status:()=>status,headers:()=>({location}),json:async()=>json};
}
function contextFor(overviewData=overview, vehicleData=vehicleSource) {
  const calls=[];
  return {calls,context:{request:{get:async(url,opts)=>{
    calls.push({url,opts});
    return url===vehicleFilterUrl(expected.placa) ? fakeResponse({json:vehicleData}) : fakeResponse({json:overviewData});
  }}}};
}

test('valida placa/ID e usa overview confirmado, ignorando informado e estimado enorme',async()=>{
  const {context,calls}=contextFor();
  const current=await getCurrent(context,expected);
  assert.equal(current.vehicleId,14607);
  assert.equal(current.odometroAtual,535516);
  assert.equal(current.confirmacao.name,'OS');
  assert.equal(current.source,'BLUEFLEET_CONTRACT_ODOMETER_OVERVIEW');
  assert.deepEqual(calls.map(call=>call.url),[vehicleFilterUrl('SDP7F68'),confirmedOdometerUrl('880001')]);
});

test('confirmacao mais recente pode ser menor que confirmacao antiga',()=>{
  const current=extractConfirmedOdometer({data:[
    {name:'Manual',originId:'a',odometer:'600.000',updatedAt:'18/11/2026 10:00',updateType:'Confirmada'},
    {name:'OS',originId:'b',odometer:'550.000',updatedAt:'19/11/2026 10:00',updateType:'Confirmada'}
  ]},'880001');
  assert.equal(current.odometroAtual,550000);
  assert.equal(current.confirmacao.name,'OS');
});

test('aceita zero confirmado explicito',()=>{
  const current=extractConfirmedOdometer({data:[
    {name:'Entrega',originId:'zero',odometer:0,updatedAt:'19/11/2026 10:00',updateType:'Confirmada'}
  ]},'880001');
  assert.equal(current.odometroAtual,0);
});

test('bloqueia ausencia, data invalida e empate conflitante',()=>{
  assert.throws(()=>extractConfirmedOdometer({data:[
    {name:'Telemetria',originId:'t',odometer:'1.000',updatedAt:'19/11/2026 10:00',updateType:'Estimada'}
  ]},'880001'),/Nenhum odometro confirmado/);
  assert.throws(()=>extractConfirmedOdometer({data:[
    {name:'OS',originId:'x',odometer:'1.000',updatedAt:'31\/02\/2026 10:00',updateType:'Confirmada'}
  ]},'880001'),/data invalida/);
  assert.throws(()=>extractConfirmedOdometer({data:[
    {name:'OS',originId:'x',odometer:'1.000',updatedAt:'19/11/2026 10:00',updateType:'Confirmada'},
    {name:'Manual',originId:'y',odometer:'2.000',updatedAt:'19/11/2026 10:00',updateType:'Confirmada'}
  ]},'880001'),/Empate de data/);
});

test('rejeita identidade divergente antes do overview',async()=>{
  const divergent={data:[{...vehicleSource.data[0],id:999}]};
  const {context,calls}=contextFor(overview,divergent);
  await assert.rejects(()=>getCurrent(context,expected),/ID e placa divergem/);
  assert.equal(calls.length,1);
});

test('rejeita resultado parcial ou placa divergente',()=>{
  assert.throws(()=>extractVehicle({data:[{...vehicleSource.data[0],licensePlate:'SDP-7F69'}]},expected),/forma unica/);
  assert.throws(()=>extractVehicle({data:[vehicleSource.data[0],vehicleSource.data[0]]},expected),/forma unica/);
});

test('bloqueia login redirecionado',async()=>{
  const context={request:{get:async()=>fakeResponse({status:302,location:'https://login.bluefleet.com.br/login'})}};
  await assert.rejects(()=>getCurrent(context,expected),RemoteError);
});

test('envia POST historico homologado sem alterar payload',async()=>{
  const calls=[];
  const context={request:{post:async(url,opts)=>{calls.push({url,opts});return fakeResponse({json:{isSuccess:true,code:'SUCCESS',message:'OK'}});}}};
  const payload={currentOdometer:127342,currentOdometerDate:'2026-11-19T14:05:00.000Z',updateLastOdometer:false};
  const result=await postHistorical(context,expected,payload);
  assert.equal(result.accepted,true);
  assert.equal(calls[0].opts.data.updateLastOdometer,false);
  assert.match(calls[0].url,/component\/vehicle\/14607\/odometer\?isVehicleView=true/);
});
