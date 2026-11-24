'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getCurrent, extractVehicle, extractConfirmedHtml, postHistorical, RemoteError,
  vehiclePage, vehicleFilterUrl } = require('../bluefleet');

const expected={vehicleId:18505,placa:'TAI4I82'};
const vehicleSource={data:[{id:18505,licensePlate:'TAI-4I82',informedOdometer:'999.999',vehicleStatusName:'DISPONÍVEL'}]};

function html({plate='TAI-4I82',km='100.079',date='19/11/2026 10:11',duplicatePlate=false,
  duplicateKm=false,missingDate=false}={}) {
  return `<!doctype html><html><head><title>Veículo</title></head><body>
    <header>
      <div class="pr-3 d-inline"><strong>Placa:</strong><span class="text-header-normal">${plate}</span></div>
      ${duplicatePlate?'<div class="pr-3 d-inline"><strong>Placa:</strong><span class="text-header-normal">TAI-4I82</span></div>':''}
      <span>Km Atual</span><span>999.999</span>
    </header>
    <section><h2>Utilização</h2>
      <div class="form-group"><label class="form-label">Km confirmada:</label><br><span class="form-data">${km}</span></div>
      ${duplicateKm?`<div class="form-group"><label class="form-label">Km confirmada:</label><span class="form-data">${km}</span></div>`:''}
      ${missingDate?'':`<div class="form-group"><label class="form-label">Confirmada em:</label><span class="form-data">${date}</span></div>`}
    </section>
    <input id="ConfirmedOdometer" value="777.777">
  </body></html>`;
}

function response({status=200,json=vehicleSource,text=html(),location='',url=vehiclePage(expected.vehicleId)}={}) {
  return {status:()=>status,headers:()=>({location,'content-type':'text/html; charset=utf-8'}),
    json:async()=>json,text:async()=>text,url:()=>url};
}

function contextFor(documents=[html()],identityResponse=null) {
  const calls=[];
  let documentIndex=0;
  const context={request:{
    get:async(url,opts)=>{
      calls.push({method:'GET',url,opts});
      if(url===vehicleFilterUrl(expected.placa))return identityResponse||response({json:vehicleSource,url});
      return response({text:documents[Math.min(documentIndex++,documents.length-1)],url});
    },
    post:async(url,opts)=>{calls.push({method:'POST',url,opts});return response({json:{isSuccess:true,code:'SUCCESS',message:'OK'},url});}
  }};
  return {context,calls};
}

test('usa confirmado do HTML e ignora informado, Km Atual e input oculto',async()=>{
  const fixture=contextFor();
  const current=await getCurrent(fixture.context,expected);
  assert.equal(current.vehicleId,18505);
  assert.equal(current.placa,'TAI4I82');
  assert.equal(current.vehicleStatusName,'DISPONÍVEL');
  assert.equal(current.odometroAtual,100079);
  assert.equal(current.source,'BLUEFLEET_VEHICLE_HTML_CONFIRMED');
  assert.deepEqual(current.confirmacao,{updatedAt:'19/11/2026 10:11',confirmedAt:'2026-11-19T13:11:00.000Z'});
  assert.deepEqual(fixture.calls.map(call=>call.url),[vehicleFilterUrl('TAI4I82'),vehiclePage(18505)]);
  assert.equal(fixture.calls[1].opts.maxRedirects,0);
  assert.equal(fixture.calls[1].opts.headers['Cache-Control'],'no-cache, no-store');
});

test('novo get apos escrita usa HTML atualizado',async()=>{
  const fixture=contextFor([html({km:'100.079'}),html({km:'101.000',date:'24/11/2026 14:00'})]);
  const before=await getCurrent(fixture.context,expected);
  const after=await getCurrent(fixture.context,expected);
  assert.equal(before.odometroAtual,100079);
  assert.equal(after.odometroAtual,101000);
  assert.equal(fixture.calls.filter(call=>call.url===vehiclePage(18505)).length,2);
});

test('bloqueia placa divergente e campos ausentes, duplicados ou invalidos',()=>{
  assert.throws(()=>extractConfirmedHtml(html({plate:'TAI-9A22'}),expected),/Placa do cadastro diverge/);
  assert.throws(()=>extractConfirmedHtml(html({duplicatePlate:true}),expected),/Placa do cabecalho/);
  assert.throws(()=>extractConfirmedHtml(html({duplicateKm:true}),expected),/Km confirmada/);
  assert.throws(()=>extractConfirmedHtml(html({missingDate:true}),expected),/Utilizacao|Confirmada em/);
  assert.throws(()=>extractConfirmedHtml(html({km:'100,079'}),expected),/HTML invalido/);
  assert.throws(()=>extractConfirmedHtml(html({date:'31/02/2026 10:11'}),expected),/data invalida/);
});

test('identidade divergente bloqueia antes do get HTML',async()=>{
  const divergent={data:[{...vehicleSource.data[0],id:999}]};
  const fixture=contextFor([html()],response({json:divergent,url:vehicleFilterUrl(expected.placa)}));
  await assert.rejects(()=>getCurrent(fixture.context,expected),/ID e placa divergem/);
  assert.equal(fixture.calls.length,1);
  assert.throws(()=>extractVehicle({data:[{...vehicleSource.data[0],licensePlate:'TAI-9A23'}]},expected),/forma unica/);
});

test('detecta login expirado por redirect e por HTML de login',async()=>{
  const redirect=contextFor([html()],response({status:302,location:'https://login.bluefleet.com.br/login'}));
  await assert.rejects(()=>getCurrent(redirect.context,expected),RemoteError);
  const loginHtml='<!doctype html><html><head><title>Acesso - Blue Fleet</title></head><body><input name="Email"><input name="Password"></body></html>';
  const login=contextFor([loginHtml]);
  await assert.rejects(()=>getCurrent(login.context,expected),/Sessao Blue Fleet expirada/);
});

test('preserva POST historico com updateLastOdometer true',async()=>{
  const fixture=contextFor();
  const payload={currentOdometer:101000,currentOdometerDate:'2026-11-24T17:00:00.000Z',updateLastOdometer:true};
  const result=await postHistorical(fixture.context,expected,payload);
  assert.equal(result.accepted,true);
  const call=fixture.calls.find(item=>item.method==='POST');
  assert.equal(call.opts.data.updateLastOdometer,true);
  assert.match(call.url,/component\/vehicle\/18505\/odometer\?isVehicleView=true/);
});
