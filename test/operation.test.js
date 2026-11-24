'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { executeTask } = require('../operation');
const { Mutex } = require('../mutex');
const { fixtureBlueFleet } = require('../fixture');

const task = { id: '1', chave_evento: 'kma1:test00000001', vehicle_id: 900000001,
  placa: 'TST1A01', km: 127342, reserva_token: '00000000-0000-4000-8000-000000000001',
  evidencias:{id_contrato_locacao:'9000000001'} };

async function run(overrides = {}, beforePost = async () => true) {
  const state = { vehicle_id: task.vehicle_id, placa: task.placa, situacao: 'LOCADO',
    confirmado_atual: 125501, post_aceito: true, km_apos_post: task.km, ...overrides };
  const bluefleet = fixtureBlueFleet(state);
  return { outcome: await executeTask({ task, bluefleet, mutex: new Mutex(), beforePost }), bluefleet };
}

test('fixture ajusta KM menor com a chave do evento', async () => {
  const { outcome, bluefleet } = await run();
  assert.equal(outcome.status, 'AJUSTADO');
  assert.equal(outcome.result.kmAfter, task.km);
  assert.equal(outcome.result.historicalRecordVerified, false);
  assert.equal(outcome.result.source,'BLUEFLEET_VEHICLE_HTML_CONFIRMED');
  assert.equal(outcome.result.confirmacaoDepois.updatedAt,'19/11/2026 10:00');
  assert.equal(bluefleet.posts, 1);
});
test('KM igual nao marca nem envia POST', async () => {
  let marked = 0;
  const { outcome, bluefleet } = await run({ confirmado_atual: task.km }, async () => { marked += 1; return true; });
  assert.equal(outcome.status, 'JA_ALINHADO');
  assert.equal(marked, 0);
  assert.equal(bluefleet.posts, 0);
});
test('KM maior vira revisao sem reducao', async () => {
  const { outcome, bluefleet } = await run({ confirmado_atual: 130000 });
  assert.equal(outcome.status, 'REVISAO');
  assert.equal(bluefleet.posts, 0);
});
test('ID divergente vira revisao sem POST', async () => {
  const { outcome, bluefleet } = await run({ vehicle_id: 900000002 });
  assert.equal(outcome.status, 'REVISAO');
  assert.equal(bluefleet.posts, 0);
});
test('tarefa sem contrato e processada normalmente',async()=>{
  const invalidTask={...task,evidencias:{}};
  const state={vehicle_id:task.vehicle_id,placa:task.placa,situacao:'DISPONÍVEL',
    confirmado_atual:125501,post_aceito:true,km_apos_post:task.km};
  const bluefleet=fixtureBlueFleet(state);
  const outcome=await executeTask({task:invalidTask,mutex:new Mutex(),bluefleet,beforePost:async()=>true});
  assert.equal(outcome.status,'AJUSTADO');
  assert.equal(bluefleet.posts,1);
});
test('DISPONIVEL e permitido; VENDIDO ou situacao ausente bloqueiam',async()=>{
  assert.equal((await run({situacao:'DISPONÍVEL'})).outcome.status,'AJUSTADO');
  const sold=await run({situacao:'VENDIDO'});
  assert.equal(sold.outcome.status,'REVISAO');
  assert.equal(sold.bluefleet.posts,0);
  const absent=await run({situacao:''});
  assert.equal(absent.outcome.status,'REVISAO');
  assert.equal(absent.bluefleet.posts,0);
});
test('confirmado zero e referencia valida para considerar atualizacao',async()=>{
  const {outcome,bluefleet}=await run({confirmado_atual:0});
  assert.equal(outcome.status,'AJUSTADO');
  assert.equal(outcome.result.kmBefore,0);
  assert.equal(bluefleet.posts,1);
});
test('POST incerto bloqueia em reconciliacao', async () => {
  const { outcome, bluefleet } = await run({ falha_apos_post: true });
  assert.equal(outcome.status, 'AGUARDANDO_RECONCILIACAO');
  assert.equal(bluefleet.posts, 1);
});
test('confirmacao iniciar_post falsa impede POST', async () => {
  const { outcome, bluefleet } = await run({}, async () => false);
  assert.equal(outcome.status, 'ERRO_TEMPORARIO');
  assert.equal(bluefleet.posts, 0);
});
test('auditoria incerta e consultada dentro do mutex e bloqueia reenvio', async () => {
  let insideMutex = false;
  let beforeCalls = 0;
  let postCalls = 0;
  const mutex = { runExclusive: async fn => {
    insideMutex = true;
    try { return await fn(); } finally { insideMutex = false; }
  } };
  const audit = { get: key => {
    assert.equal(insideMutex, true);
    assert.equal(key, task.chave_evento);
    return { state: 'POST_STARTED', kmBefore: 125501 };
  } };
  const bluefleet = {
    getCurrent: async () => { throw new Error('GET nao deve ser chamado'); },
    postHistorical: async () => { postCalls += 1; }
  };
  const outcome = await executeTask({ task, bluefleet, mutex, audit,
    beforePost: async () => { beforeCalls += 1; return true; } });
  assert.equal(outcome.status, 'AGUARDANDO_RECONCILIACAO');
  assert.equal(outcome.result.auditState, 'POST_STARTED');
  assert.equal(beforeCalls, 0);
  assert.equal(postCalls, 0);
});
test('erro de iniciar_post e tratado como marcador possivelmente persistido', async () => {
  const { outcome, bluefleet } = await run({}, async () => { throw new Error('timeout no commit'); });
  assert.equal(outcome.status, 'AGUARDANDO_RECONCILIACAO');
  assert.equal(outcome.result.requestSent, 'POSSIVEL');
  assert.match(outcome.error, /inconclusiva/);
  assert.equal(bluefleet.posts, 0);
});
test('duas tarefas da mesma placa no mesmo dia permanecem independentes',async()=>{
  const state={vehicle_id:task.vehicle_id,placa:task.placa,situacao:'LOCADO',
    confirmado_atual:120000,post_aceito:true,km_apos_post:125000};
  const bluefleet=fixtureBlueFleet(state);
  const first={...task,km:125000,leitura_em:'2026-11-19T08:00:00-03:00'};
  const second={...task,id:'2',chave_evento:'kma1:test00000002',km:127342,
    leitura_em:'2026-11-19T09:00:00-03:00'};
  const one=await executeTask({task:first,bluefleet,mutex:new Mutex(),beforePost:async()=>true});
  state.km_apos_post=127342;
  const two=await executeTask({task:second,bluefleet,mutex:new Mutex(),beforePost:async()=>true});
  assert.equal(one.status,'AJUSTADO');
  assert.equal(two.status,'AJUSTADO');
  assert.equal(bluefleet.posts,2);
});

function confirmedCurrent(km) {
  return {vehicleId:task.vehicle_id,placa:task.placa,vehicleStatusName:'LOCADO',odometroAtual:km,
    source:'BLUEFLEET_VEHICLE_HTML_CONFIRMED',
    confirmacao:{updatedAt:'19/11/2026 08:20',confirmedAt:'2026-11-19T11:20:00.000Z'}};
}

async function runPostResult(sent, kmAfter=125501, selectedTask=task, audit=null, beforePost=async()=>true) {
  let reads=0;
  let posts=0;
  const bluefleet={
    getCurrent:async()=>confirmedCurrent(reads++===0?125501:kmAfter),
    postHistorical:async()=>{posts+=1;return sent;}
  };
  const outcome=await executeTask({task:selectedTask,bluefleet,mutex:new Mutex(),audit,beforePost});
  return {outcome,posts,reads};
}

test('rejeicao INVALID_PREVIOUS_ODOMETER_HISTORY exata encerra em REVISAO',async()=>{
  const sent={accepted:false,httpStatus:400,response:{isSuccess:false,
    code:'INVALID_PREVIOUS_ODOMETER_HISTORY',message:'Hodometro anterior invalido'}};
  const {outcome,posts,reads}=await runPostResult(sent);
  assert.equal(outcome.status,'REVISAO');
  assert.deepEqual(outcome.result,{requestSent:true,requestAccepted:false,verifiedCurrent:false,
    kmBefore:125501,kmAfter:null,historicalRecordVerified:false,bluefleet:sent,
    source:'BLUEFLEET_VEHICLE_HTML_CONFIRMED',
    confirmacaoAntes:confirmedCurrent(0).confirmacao});
  assert.match(outcome.error,/HTTP 400 INVALID_PREVIOUS_ODOMETER_HISTORY.*Hodometro anterior invalido/);
  assert.equal(posts,1);
  assert.equal(reads,1);
});

test('variacoes da rejeicao nao entram na excecao estrita',async()=>{
  const variants=[
    {accepted:false,httpStatus:409,response:{isSuccess:false,code:'INVALID_PREVIOUS_ODOMETER_HISTORY',message:'x'}},
    {accepted:false,httpStatus:400,response:{isSuccess:false,code:'OUTRO',message:'x'}},
    {accepted:false,httpStatus:400,response:{code:'INVALID_PREVIOUS_ODOMETER_HISTORY',message:'x'}},
    {accepted:false,httpStatus:400,response:{isSuccess:true,code:'INVALID_PREVIOUS_ODOMETER_HISTORY',message:'x'}},
    {accepted:true,httpStatus:400,response:{isSuccess:false,code:'INVALID_PREVIOUS_ODOMETER_HISTORY',message:'x'}}
  ];
  for (const sent of variants) {
    const {outcome,posts}=await runPostResult(sent);
    assert.equal(outcome.status,'AGUARDANDO_RECONCILIACAO');
    assert.equal(posts,1);
  }
});

test('REVISAO encerra a chave recusada e outra chave da mesma placa pode avancar',async()=>{
  const entries=new Map();
  const audit={get:key=>entries.get(key)||null};
  const mark=async(km,expected)=>{entries.set(expected.idempotencyKey,{state:'POST_STARTED',kmBefore:km});return true;};
  const rejected={accepted:false,httpStatus:400,response:{isSuccess:false,
    code:'INVALID_PREVIOUS_ODOMETER_HISTORY',message:'Anterior invalido'}};
  const first=await runPostResult(rejected,125501,task,audit,mark);
  entries.set(task.chave_evento,{state:first.outcome.status,...first.outcome.result});
  const replay=await runPostResult(rejected,125501,task,audit,mark);
  const nextTask={...task,id:'3',chave_evento:'kma1:test00000003',km:128000};
  const next=await runPostResult({accepted:true,httpStatus:200,response:{isSuccess:true,code:'SUCCESS',message:'OK'}},
    128000,nextTask,audit,mark);
  assert.equal(first.outcome.status,'REVISAO');
  assert.equal(replay.outcome.status,'AGUARDANDO_RECONCILIACAO');
  assert.equal(replay.posts,0);
  assert.equal(next.outcome.status,'AJUSTADO');
  assert.equal(first.posts+next.posts,2);
});
