'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {handle,configure}=require('../server');
const {Mutex}=require('../mutex');

async function withServer(fn) {
  const server=http.createServer((req,res)=>handle(req,res));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {return await fn(`http://127.0.0.1:${server.address().port}`);}
  finally {await new Promise(resolve=>server.close(resolve));}
}
test('health responde no-store e modo somente leitura por padrao',async()=>{
  await withServer(async base=>{
    const response=await fetch(`${base}/health`);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const json=await response.json();
    assert.equal(json.mode,'SOMENTE_LEITURA');
    assert.equal(json.version,'3.0.0');
  });
});
test('write e bloqueada por padrao sem consultar nem alterar Blue Fleet',async()=>{
  await withServer(async base=>{
    const response=await fetch(`${base}/odometer/update`,{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({vehicleId:14607,placa:'SDP-7F68',odometro:127342,
        id_contrato_locacao:'880001',idempotencyKey:'truckpag:29645794'})
    });
    assert.equal(response.status,403);
    const result=await response.json();
    assert.equal(result.ok,false);
    assert.match(result.error,/Escrita desabilitada/);
  });
});
test('endpoint manual usa auditoria compartilhada e nao reenvia tentativa incerta',async()=>{
  configure({
    config:{escrita_habilitada:true,api:{host:'127.0.0.1',porta:8787}},
    context:{},mutex:new Mutex(),
    audit:{get:key=>({idempotencyKey:key,state:'POST_STARTED'}),record:async()=>{throw new Error('nao deve gravar');}}
  });
  try {
    await withServer(async base=>{
      const response=await fetch(`${base}/odometer/update`,{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({vehicleId:14607,placa:'SDP-7F68',odometro:127342,
          id_contrato_locacao:'880001',idempotencyKey:'kma1:manual00000001'})
      });
      assert.equal(response.status,202);
      const result=await response.json();
      assert.equal(result.status,'AGUARDANDO_RECONCILIACAO');
      assert.equal(result.auditState,'POST_STARTED');
    });
  } finally {configure();}
});
