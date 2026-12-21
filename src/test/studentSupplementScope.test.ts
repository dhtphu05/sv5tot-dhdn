import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SupplementRequest } from '../components/supplement/supplementTypes';
import type { ApplicationRequirement } from '../entities/application/studentApplicationTypes';
import { ExpandedRequirement } from '../components/application/ExpandedRequirement';
import { AddEvidenceModal } from '../components/application/AddEvidenceModal';
import { AddEditDeclarationModal } from '../components/application/AddEditDeclarationModal';
import { CriterionSection } from '../components/application/CriterionSection';
import { SupplementActionBanner } from '../components/tracking/SupplementActionBanner';
import {
  findSupplementRequest,
  formatSupplementDeadline,
  isSupplementDeadlinePassed,
} from '../components/supplement/supplementHelpers';

const request: SupplementRequest = {
  id: 'req1', criterionId: 'integration', requirementId: 'integration-activity',
  criterionName: 'Hội nhập', declarationId: 'APP-TEST__first', scopeLevel: 'declaration',
  requestedAt: '', message: 'Bổ sung tệp', allowedActions: ['addEvidence'], status: 'active',
};
const req: ApplicationRequirement = {
  id: 'integration-activity', criterionId: 'integration', title: 'Hội nhập',
  declarationMultiplicity: 'MULTIPLE', ruleBadge: '', status: 'declared',
  declarations: ['first','second'].map(id => ({ id, value: id, evidenceFiles: [] })),
};
const controls = {
  onOpenRegulation() {}, onInspectEvidence() {}, onOpenAddEvidenceModal() {},
  onOpenEditDeclaration() {}, onOpenAddDeclaration() {},
};
const render = (requirement: ApplicationRequirement, supplementRequest?: SupplementRequest, isSupplementMode = true) =>
  renderToStaticMarkup(createElement(ExpandedRequirement, {
    ...controls, requirement, isSupplementMode, supplementRequests: supplementRequest ? [supplementRequest] : [],
  }));
const single: ApplicationRequirement = { ...req, declarationMultiplicity: 'SINGLE', declarations: req.declarations.slice(0,1) };
test('honours the VN deadline, authoritative ISO and unscheduled open requests', () => {
  const deadlineAt = '2026-12-20T16:59:59.999Z';
  const after = Date.parse(deadlineAt) + 1;
  assert.equal(isSupplementDeadlinePassed({ ...request, deadlineAt, deadline:'21/11/2026' }, after-1),false);
  assert.equal(isSupplementDeadlinePassed({ ...request, deadlineAt }, after),true);
  assert.equal(formatSupplementDeadline({ ...request, deadlineAt, deadline:'21/11/2026' }), '23:59 · 20/12/2026');
  for (const deadline of ['20:00 · 20/12/2026', '20/12/2026 · 20:00']) {
    assert.equal(isSupplementDeadlinePassed({ ...request, deadline }, Date.parse('2026-12-20T13:00:00Z')),false);
    assert.equal(isSupplementDeadlinePassed({ ...request, deadline }, Date.parse('2026-12-20T13:00:01Z')),true);
  }
  assert.equal(isSupplementDeadlinePassed({ ...request, deadline: '20/12/2026' }, after-1), false);
  assert.equal(isSupplementDeadlinePassed({ ...request, deadline: '20/12/2026' }, after), true);
  assert.equal(isSupplementDeadlinePassed(request),false);
});
test('locks unrelated requirements including empty and stale declarations', () => {
  for (const row of [req,single,{...single,declarations:[]}]) {
    for (const target of [undefined,{...request, declarationId:'other'}, {...request, requirementId:'different'},
      {...request,status:'completed' as const},{...request, deadline:'20:00 · 21/11/2020'}]) {
      assert.doesNotMatch(render(row,target),/Quản lý minh chứng|title="Đính kèm minh chứng"|>Chỉnh sửa|Thêm kê khai|Kê khai nội dung này/);
    }
  }
  assert.match(render(single,undefined,false),/title="Đính kèm minh chứng"/);
});
test('only allows actions on the requested declaration and preserves draft controls', () => {
  const html = render(req,request);
  assert.equal(html.match(/>Quản lý minh chứng</g)?.length,1);
  assert.doesNotMatch(html,/>Chỉnh sửa|>Thêm kê khai/);
  assert.doesNotMatch(render(single,{...request,allowedActions:['editDeclaration']}),/title="Đính kèm minh chứng"/);
  assert.match(render(single,{...request,allowedActions:['replaceEvidence']}),/title="Đính kèm minh chứng"/);
  assert.match(render(single,{...request,allowedActions:['editDeclaration']}),/>Chỉnh sửa/);
});
test('matches distinct active declarations and criterion requests ahead of stale copies', () => {
  const second = {...request,id:'req2',declarationId:'second'};
  const criterion = {...request,id:'all',scopeLevel:'criterion' as const,requirementId:undefined,declarationId:undefined};
  const all = [criterion,{...request, deadlineAt:'2010-11-07T01:02:03Z'},second,request];
  assert.equal(findSupplementRequest(all,'integration',req.id,'first'),request);
  assert.equal(findSupplementRequest(all,'integration',req.id,'second'),second);
  assert.equal(findSupplementRequest(all,'integration',req.id),criterion);
  assert.equal(findSupplementRequest(all,'academic',req.id),undefined);
  assert.equal(findSupplementRequest([{...request, resolutionStatus:'CANCELLED'}],'integration',req.id,'first'),undefined);
  const html=renderToStaticMarkup(createElement(CriterionSection,{
    ...controls,
    criterion:{id:'integration',number:5,name:'Hội nhập',shortSummary:'',statusLabel:'',groups:[],requirements:[req]},
    isExpanded:true, expandedRowId:req.id,onToggleExpand(){},onToggleRowExpand(){},
    isSupplementMode:true,supplementRequests:[request,second],
  }));
  assert.equal(html.match(/>Quản lý minh chứng</g)?.length,2);
  assert.match(html,/supp-student-explanation-req1/);
  assert.match(html,/supp-student-explanation-req2/);
});
test('expired request cannot be sent from top banner with draft edits', () => {
  const html = renderToStaticMarkup(createElement(SupplementActionBanner,{
    requests:[{...request,deadlineAt:'2010-11-07T01:02:03Z'}], activeRequestId:request.id,
    changesMap:{[request.id]:{requestId:request.id, criterionId:'integration',requirementId:req.id,
      declarationId:'first',addedEvidenceFiles:[],isDeclarationEdited:true}},
    onSelectRequest(){},onViewSupplement(){},onSendSupplement(){},
  }));
  assert.match(html,/disabled=""/);
  assert.doesNotMatch(html,/vẫn có thể gửi/);
});

test('supplement upload waits for metadata and rejects mismatched, missing or failed storage', async t => {
  const { setExecutionMode, resetExecutionModeOverride } = await import('../shared/config/executionMode');
  const { saveEvidenceFile } = await import('../staff/demoEvidenceStorage');
  setExecutionMode('BACKEND');
  t.after(resetExecutionModeOverride);
  const id = 'test-file';
  const meta = { requireConfirmation: true, applicationId: 'APP-TEST', reqId: 'academic-gpa' };
  const file = new Blob(['%PDF-1.6'], {type:'application/pdf'});
  const save = () => saveEvidenceFile(id,file,'test.pdf','pdf',meta);
  let status = 'failure';
  let indexed = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/upload-intent')) return Response.json({success:true,data:{
      uploadUrl:'https://example.invalid/file',evidenceObjectId:'mock-id'
    }});
    if (init.method === 'PUT') return new Response(null,{status:200});
    if (url.endsWith('/finalize')) return Response.json({success:true,data:{ evidence:{
      id:'mock-id',objectKey:'test-file',bucketName:'bucket',scanStatus:'CLEAN',isFinalized:true
    }}});
    assert.ok(url.endsWith('/portal/evidence/upload'));
    indexed++;
    const data = JSON.parse(String(init.body));
    assert.equal(data.applicationId,meta.applicationId);
    assert.equal(data.requirementOrCriterionId,meta.reqId);
    if (status === 'failure') return Response.json({success:false},{status:422});
    if (status === 'mismatch') data.id = 'wrong-file';
    return Response.json({success:true,data});
  });
  await assert.rejects(save());
  status = 'mismatch';
  await assert.rejects(save());
  status = 'success';
  await save();
  assert.equal(indexed,3);
  await assert.rejects(saveEvidenceFile(id,file,'test.pdf','pdf',{requireConfirmation:true}));
});

test('new declarations are limited to whole-requirement requests granting addDeclaration', () => {
  const empty = {...req,declarations:[]};
  const target = {...request,scopeLevel:'requirement' as const,declarationId:undefined};
  assert.match(render(empty,{...target,allowedActions:['addDeclaration']}),/>Thêm kê khai/);
  assert.doesNotMatch(render(empty,{...target,allowedActions:[]}),/>Thêm kê khai/);
  assert.doesNotMatch(render(req,{...request,allowedActions:['addDeclaration']}),/>Thêm kê khai/);
});


const manageFiles = (isSupplementMode: boolean, draftEvidenceIds?: string[]) =>
  renderToStaticMarkup(createElement(AddEvidenceModal, {
    isOpen: true, isSupplementMode, draftEvidenceIds, declarationTitle:'Điểm',
    existingFiles: ['sent','draft'].map(id => ({
      id, name:id+'.pdf', fileType:'pdf', uploadedAt:'', size:'1KB', status:'ready' as const,
      isNewlyAddedSupplement:id==='sent',
    })),
    onClose(){}, onAddEvidence(){}, onRemoveEvidence(){},
  }));

test('supplements require files from the device in both dialogs while regular drafts can reuse library files', () => {
  const edit = (isSupplementMode: boolean) => renderToStaticMarkup(createElement(AddEditDeclarationModal, {
    isOpen:true, isSupplementMode, requirement:req, onClose(){}, onSaveDeclaration(){},
    criterion:{id:'integration',number:5,name:'Hội nhập',shortSummary:'',statusLabel:'',groups:[],requirements:[req]},
  }));
  for (const dialog of [manageFiles,edit]) {
    assert.match(dialog(false),/Kho cá nhân|Chọn từ Minh chứng của tôi/);
    assert.doesNotMatch(dialog(true),/Kho cá nhân|Chọn từ Minh chứng của tôi/);
    assert.match(dialog(true),/tệp từ thiết bị/);
  }
});

test('supplement removal is limited to server-confirmed drafts on this declaration', () => {
  assert.doesNotMatch(manageFiles(true),/Gỡ minh chứng|Gỡ khỏi bản nháp/);
  assert.doesNotMatch(manageFiles(true,['elsewhere']),/Gỡ minh chứng|Gỡ khỏi bản nháp/);
  const html = manageFiles(true,['draft']);
  assert.match(html,/Gỡ khỏi bản nháp: draft.pdf/);
  assert.doesNotMatch(html,/Gỡ khỏi bản nháp: sent.pdf/);
});
