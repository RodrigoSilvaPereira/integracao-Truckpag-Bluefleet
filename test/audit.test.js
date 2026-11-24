'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {AuditStore}=require('../audit');

test('auditoria retoma chaves de idempotencia apos reinicio', async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'bf-v2-audit-'));
  try {
    const a=new AuditStore(dir);
    await a.init();
    await a.record({idempotencyKey:'truckpag:12345678',vehicleId:14607,placa:'SDP7F68',odometro:127342,state:'POST_STARTED'});
    await a.record({idempotencyKey:'truckpag:12345678',vehicleId:14607,placa:'SDP7F68',odometro:127342,state:'POST_ACCEPTED_CURRENT_UNVERIFIED'});
    const b=new AuditStore(dir);
    await b.init();
    assert.equal(b.get('truckpag:12345678').state,'POST_ACCEPTED_CURRENT_UNVERIFIED');
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});
