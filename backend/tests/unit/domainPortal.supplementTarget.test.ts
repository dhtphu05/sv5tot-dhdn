import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPortalSupplementOpen } from '../../src/modules/domainPortal/domainPortal.submission';
import { deadlineFields, requestAliases, recordSupplement, selectSupplement } from '../../src/modules/domainPortal/domainPortal.supplementTarget';

const target = { id: 'canon', criterionId: 'academic', requirementId: 'academic-gpa', declarationId: 'decl-1',
  status: 'active', staffStatus: 'waiting_student', message: 'trang 1', deadline: '21/11/2001' };
const old = { ...target, id: 'sup-req-1797438456789' };
const db = { id: 'canon', status: 'OPEN', requestReason: target.message, stage: 'SCHOOL',
  criterionOrReqCode: target.requirementId, targetDeclarationId: 'APP__decl-1', requestedAt: new Date(1797438456700),
  deadlineAt: new Date('2099-12-22T16:59:00Z'), responses: [] };

test('use the official deadline for a unique legacy copy and require an explicit id', () => {
  assert.deepEqual(deadlineFields(db.deadlineAt), {deadlineAt:'2099-12-22T16:59:00.000Z', deadline:'22/12/2099 · 23:59'});
  const match = selectSupplement(old.id,[old,target],[db],'SCHOOL');
  assert.deepEqual([...match.ids].sort(),[target.id,old.id]);
  assert.equal(match.dbId, 'canon');
  assert.throws(()=>selectSupplement(undefined,[target],[db],'SCHOOL'));
  assert.throws(()=>selectSupplement('canon',[target],[{...db,status:'CANCELLED'}],'SCHOOL'));
  assert.throws(()=>selectSupplement('canon',[target],[{...db,stage:'CITY'}],'SCHOOL'));
  assert.throws(()=>selectSupplement('canon',[target],[{...db,deadlineAt:new Date('2001-01-01')}],'SCHOOL'));
  assert.throws(()=>assertPortalSupplementOpen('20:00 · 21/11/2001'));
});

test('ambiguous or different requests cannot cancel each other',()=>{
  assert.equal(requestAliases([old],[db]).get(old.id),db.id);
  const all = [db,{...db,id:'second'}];
  assert.equal(requestAliases([old],all).size,0);
  assert.throws(()=>selectSupplement(old.id,[old],all,'SCHOOL'));
  assert.equal(requestAliases([old],[{...db,requestReason:'other'}]).size,0);
  assert.equal(requestAliases([old],[{...db,targetDeclarationId:'decl-2'}]).size,0);
  assert.equal(requestAliases([old],[{...db,requestedAt:new Date(1797439456700)}]).size,0);
});

test('transaction checks the deadline and active status and stores only newly sent evidence',async()=>{
  let saved: any;
  const dbReq={...db,individualApplicationId:'APP'};
  const tx:any={supplementRequest:{findFirst:async()=>dbReq,updateMany:async()=>({count:1}),count:async()=>1},
    individualApplication:{updateMany:async()=>({count:1})},supplementResponse:{create:async({data}:any)=>{saved=data}}};
  const info={applicationId:'APP',stage:'SCHOOL',actorId:'student',actorName:'sv',explanation:'ok',dbId:db.id,evidenceIds:['ev-new']};
  await recordSupplement(tx,info);
  assert.deepEqual(saved.attachedEvidenceIds,info.evidenceIds);
  tx.supplementRequest.updateMany=async()=>({count:0});
  await assert.rejects(()=>recordSupplement(tx,info));
  tx.supplementRequest.findFirst=async()=>null;
  await assert.rejects(()=>recordSupplement(tx,info));
  tx.supplementRequest.findFirst=async()=>({...dbReq,deadlineAt:new Date('2001-01-01')});
  await assert.rejects(()=>recordSupplement(tx,info), /hết hạn/);
});
