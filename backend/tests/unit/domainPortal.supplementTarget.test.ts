import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPortalSupplementOpen } from '../../src/modules/domainPortal/domainPortal.submission';
import { mergePortalSupplementRequests, schoolRecordForDisplay, schoolRequestsForDisplay, syncWaitingSchoolCopies,
  syncWaitingSchoolSummary } from '../../src/modules/domainPortal/domainPortal.individual.sync';
import { mergeSavedSchoolSupplementRequests } from '../../src/modules/domainPortal/domainPortal.schoolSupplementSync';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';
import { recallSchoolSupplement } from '../../src/modules/schoolReviews/schoolSupplementRecall';
import { deadlineFields, requestAliases, recordSupplement, selectSupplement } from '../../src/modules/domainPortal/domainPortal.supplementTarget';

const target = { id: 'canon', criterionId: 'academic', requirementId: 'academic-gpa', declarationId: 'decl-1',
  status: 'active', staffStatus: 'waiting_student', message: 'trang 1', deadline: '21/11/2001' };
const old = { ...target, id: 'sup-req-1797438456789' };
const db = { id: 'canon', status: 'OPEN', requestReason: target.message, stage: 'SCHOOL',
  criterionOrReqCode: target.requirementId, targetDeclarationId: 'APP__decl-1', requestedAt: new Date(1797438456700),
  deadlineAt: new Date('2099-12-22T16:59:00Z'), responses: [] };

test('hydration and stale workspace saves cannot revive uniquely answered school request copies', () => {
  const replies = [{ id: 'reply', attachedEvidenceIds: ['new-file'] }];
  for (const staffStatus of ['closed', 'resumed_review', 'student_returned']) {
    const done = { ...old, status: 'completed', staffStatus, responses: replies, note: 'saved' };
    const hydrated = mergePortalSupplementRequests([done, target], [target], [db]);
    const saved = mergeSavedSchoolSupplementRequests([old, target], hydrated, [old, target]);
    assert.deepEqual(saved.find(r => r.id === old.id), done);
    const copy = saved.find(r => r.id === target.id);
    assert.equal(copy?.status, 'completed');
    assert.equal(copy?.staffStatus, 'closed');
    assert.deepEqual(mergePortalSupplementRequests(hydrated, [target], [db]), hydrated);
  }
});

test('a cancelled canonical row retires its waiting copy without discarding portal history', () => {
  const cancelled = { ...target, status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED', responses: [] };
  const replies = [{ id: 'real-reply' }];
  const hydrated = mergePortalSupplementRequests(
    [old, { ...target, responses: replies }], [cancelled], [{ ...db, status: 'CANCELLED' }]
  );
  const saved = mergeSavedSchoolSupplementRequests([], hydrated, [old, target]);
  assert.equal(saved.length, 2);
  for (const r of saved) {
    assert.equal(r.status, 'completed');
    assert.equal(r.staffStatus, 'closed');
    assert.equal(r.resolutionStatus, 'CANCELLED');
  }
  assert.deepEqual(saved.find(r => r.id === target.id)?.responses, replies);
});

test('a canonical student return remains available to review exactly once', () => {
  const returned = { ...target, status: 'completed', staffStatus: 'student_returned', responses: [{ id: 'new' }] };
  const hydrated = mergePortalSupplementRequests(
    [old, target], [returned], [{ ...db, status: 'RESUBMITTED', responses: returned.responses }]
  );
  assert.deepEqual(hydrated.filter(r => r.staffStatus === 'student_returned'), [returned]);
  assert.equal(hydrated.some(r => r.status === 'active'), false);
});

test('a stale staff save cannot overwrite a cancellation or clear an existing response', () => {
  const cancelled = { ...target, status: 'completed', staffStatus: 'closed',
    resolutionStatus: 'CANCELLED', responses: [{ id: 'reply' }], resolutionNote: 'staff note' };
  const stale = { ...target, resolutionStatus: 'CANCELLED', responses: [] };
  const requests = mergeSavedSchoolSupplementRequests([target], [cancelled], [stale]);
  assert.deepEqual(requests, [cancelled]);
});

test('completed/waiting copies cannot re-open a reviewed school request upon repeated saves', () => {
  const stale = { ...target, status: 'completed', staffStatus: 'waiting_student', studentExplanation: 'sent',
    responses: [] };
  const reviewed = { ...old, status: 'completed', staffStatus: 'resumed_review' };
  const hydrated = mergePortalSupplementRequests([stale, reviewed], [{ ...target, responses: [] }], [db]);
  const put = mergeSavedSchoolSupplementRequests([target], hydrated, [stale, old]);
  assert.deepEqual(mergeSavedSchoolSupplementRequests([old], [stale, old], put), put);
  assert.deepEqual(put.find(r => r.id === target.id), { ...stale, staffStatus: 'closed' });
  const reply = { ...stale, responses: [{ id: 'saved-response', attachedEvidenceIds: ['uploaded'] }] };
  const returned = mergePortalSupplementRequests([reply, reviewed], [{ ...target, responses: [] }], [db]);
  assert.deepEqual(returned.find(r => r.id === target.id), { ...reply, staffStatus: 'student_returned' });
  const cancelled = { ...target, status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED' };
  const reverse = mergePortalSupplementRequests(
    [{ ...old, status: 'completed' }], [cancelled], [{ ...db, status: 'CANCELLED' }]
  );
  assert.equal(reverse.some(r => r.staffStatus === 'waiting_student'), false);
});

test('one active alias pair counts once while both original IDs can still submit', () => {
  const newer = { ...target, id: 'new' };
  const sources = [db, { ...db, id: newer.id, requestedAt: new Date(1797438556700) }];
  const hydrated = mergePortalSupplementRequests([old], [target, newer], sources);
  for (const id of [old.id, target.id]) {
    assert.equal(selectSupplement(id, hydrated, sources, 'SCHOOL').dbId, db.id);
  }
  const workspace = schoolRequestsForDisplay(hydrated);
  assert.deepEqual(workspace.map(r => r.id), [target.id, newer.id]);
  const saved = mergeSavedSchoolSupplementRequests([old], hydrated, [old, target]);
  assert.deepEqual(schoolRequestsForDisplay(saved), workspace);
  const ambiguous = mergePortalSupplementRequests(hydrated, [target, newer], [db, { ...db, id: newer.id }]);
  assert.equal(schoolRequestsForDisplay(ambiguous).length, 3);
  assert.equal(schoolRequestsForDisplay([old, { ...target, legacyRequestId: old.id }]).length, 2);
});

test('hydration touches only visible waiting staff copies, never adding hidden returns or overwriting notes', () => {
  const completed = { ...old, status: 'completed', staffStatus: 'student_returned', studentExplanation: 'saved' };
  const hidden = { ...completed, id: 'student-only' };
  const unrelated = { ...target, id: 'unrelated', note: 'staff-only' };
  const stale = { ...target, status: 'completed', staffStatus: 'waiting_student', note: 'latest note' };
  const hydrated = mergePortalSupplementRequests([completed, hidden], [target], [db]);
  const visible = syncWaitingSchoolCopies([stale, unrelated], hydrated, [db]);
  assert.deepEqual(visible, [{ ...stale, staffStatus: 'closed' }, unrelated]);
  const summary = { activeStatus: 'waiting_student', latestRequest: stale, requestCount: 2 };
  assert.equal(syncWaitingSchoolSummary(summary, [stale, unrelated], visible).latestRequest.id, unrelated.id);
  assert.equal(syncWaitingSchoolSummary(summary, [stale], visible.slice(0, 1)).activeStatus, null);
  assert.equal(syncWaitingSchoolSummary(summary, [stale], [visible[0], { id: 'open', status: 'active' }]).activeStatus,
    'waiting_student');
  const reviewed = { ...old, status: 'completed', staffStatus: 'resumed_review', note: 'staff review' };
  assert.deepEqual(syncWaitingSchoolCopies([reviewed], hydrated, [db]), [reviewed]);
  assert.deepEqual(syncWaitingSchoolCopies([], hydrated, [db]), []);
  const active = mergePortalSupplementRequests([old, hidden], [target], [db]);
  const shown = syncWaitingSchoolCopies([old, unrelated], active, [db]);
  assert.deepEqual(shown.map(r => r.id), [old.id, unrelated.id, target.id]);
  assert.deepEqual(schoolRequestsForDisplay(shown).map(r => r.id), [unrelated.id, target.id]);
  assert.equal(syncWaitingSchoolSummary({ ...summary, requestCount: 3 }, [old, unrelated], shown).requestCount, 2);
  assert.equal(syncWaitingSchoolSummary(summary, [unrelated], [unrelated]), summary);
});

test('a displayed canonical request can be recalled while both IDs are retained for verification', async () => {
  const applicationId = 'APP-TEST-ALIAS';
  const source = { ...db, track: 'INDIVIDUAL', individualApplicationId: applicationId };
  const detail: any = { id: applicationId, applicationCode: applicationId, currentReviewStage: 'SCHOOL_PRELIMINARY',
    supplementRequests: [source] };
  const requests = mergePortalSupplementRequests([old], [target], [source]);
  const student = { applicationId, reviewStage: 'SCHOOL', supplementRequests: requests };
  const staff = { applicationId, currentReviewStage: 'SCHOOL', studentApplication: student,
    workspaceState: { supplementRequests: requests, reviewStage: 'SCHOOL' } };
  portalState.studentApplications[applicationId] = student;
  portalState.individualStaffRecords.push(staff);
  try {
    const resolve = async (id: string) => ({ ...source, id, status: 'CANCELLED' });
    const repo: any = { resolveSupplementRequest: resolve, recordAuditEvent: async () => {} };
    const view = schoolRecordForDisplay(staff);
    assert.equal(view.workspaceState.supplementRequests.length, 1);
    assert.equal(view.studentApplication.supplementRequests.length, 1);
    const id = view.workspaceState.supplementRequests[0].id;
    const result = await recallSchoolSupplement(repo, { userId: 'staff' } as any, detail, id);
    assert.deepEqual(result.cancelledIds.sort(), [target.id, old.id]);
    assert.ok(portalState.studentApplications[applicationId].supplementRequests.every(
      (r: any) => r.resolutionStatus === 'CANCELLED'));
  } finally {
    delete portalState.studentApplications[applicationId];
    portalState.individualStaffRecords = portalState.individualStaffRecords.filter(r => r.applicationId !== applicationId);
  }
});

test('a closed legacy request never masks distinct, ambiguous or unverified open requests', () => {
  const done = { ...old, status: 'completed', staffStatus: 'closed' };
  for (const sources of [
    [], [db, { ...db, id: 'second' }], [{ ...db, stage: 'CITY' }],
    [{ ...db, requestedAt: new Date(1797438556700) }], [{ ...db, requestReason: 'other' }],
    [{ ...db, targetDeclarationId: 'APP__decl-2' }], [{ ...db, responses: [{ id: 'reply' }] }],
    [{ ...db, targetDeclarationId: 'APP__other__decl-1' }], [{ ...db, targetEvidenceLinkId: 'other-file' }],
  ]) {
    assert.deepEqual(mergePortalSupplementRequests([done], [target], sources), [done, target]);
  }
  const reissued = { ...db, id: 'new', requestedAt: new Date(1797438556700) };
  const newer = { ...target, id: reissued.id };
  const hydrated = mergePortalSupplementRequests([done], [target, newer], [db, reissued]);
  assert.deepEqual(hydrated.find(r => r.id === newer.id), newer);
  assert.equal(selectSupplement(newer.id, hydrated, [db, reissued], 'SCHOOL').dbId, newer.id);
  for (const ambiguous of [{ ...done, id: 'sup-req-1797438456788' }, old]) {
    assert.equal(mergePortalSupplementRequests([done, ambiguous], [target], [db]).at(-1)?.status, 'active');
  }
});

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

test('a school decision kept only in the workspace prevents a stale waiting row from returning', () => {
  const done = { ...old, status: 'completed', staffStatus: 'resumed_review' };
  const stale = { ...target, status: 'completed', staffStatus: 'waiting_student' };
  for (const saved of [[stale], [stale, old]]) {
    const hydrated = mergePortalSupplementRequests(saved, [target], [db], [done, { ...old, id: 'other' }]);
    assert.equal(hydrated.find(r => r.id === target.id)?.staffStatus, 'closed');
    assert.equal(hydrated.some(r => r.id === 'other'), false);
    const merged = mergeSavedSchoolSupplementRequests([target, old], hydrated, [done]);
    assert.ok(merged.every(r => r.staffStatus !== 'waiting_student'));
  }
});

test('a separate school request 4.6s later never consumes or blocks the official student response', () => {
  const separate = { ...old, id: 'sup-req-' + (db.requestedAt.getTime() + 4600) };
  for (const row of [separate, { ...separate, status: 'completed', staffStatus: 'closed' }]) {
    const result = selectSupplement(target.id, [row, target], [db], 'SCHOOL');
    assert.deepEqual([...result.ids], [target.id]);
  }
});

const reply = { id: 'r1', respondedAt: '2026-12-19T09:16:00Z', attachedEvidenceIds: ['newest'] };
const source = { ...db, status: 'RESUBMITTED', responses: [reply] };
const returnedCopy = { ...target, staffStatus: 'student_returned', responses: [reply], studentExplanation: 'sent' };
const reviewedCopy = { ...old, status: 'completed', staffStatus: 'resumed_review', completedAt: '19/12/2026 · 06:31' };
const completedSchool = {
  reviewStage: 'SCHOOL', completedAt: '22/12/2026 · 20:27',
  historyEvents: [{ id: 'hist-complete-1797946067444', timestamp: '22/12/2026 · 20:27' }],
  criterionCompletedMap: { ethics: true, academic: true, physical: true, volunteer: true, integration: true },
  criterionConclusions: Object.fromEntries(['ethics','academic','physical','volunteer','integration']
    .map(k => [k, { stage: 'SCHOOL', conclusion: 'pass' }])),
};
const dbReturn = { ...returnedCopy, status: 'completed' };

test('a verified school regrade after a reply survives reload, stale saves and another reload', () => {
  const staff = [reviewedCopy, returnedCopy];
  const hydrated = mergePortalSupplementRequests(staff, [dbReturn], [source], staff, completedSchool);
  const synced = syncWaitingSchoolCopies(staff, hydrated, [source]);
  const saved = mergeSavedSchoolSupplementRequests([old, target], hydrated, synced, staff);
  const reloaded = mergePortalSupplementRequests(JSON.parse(JSON.stringify(saved)), [dbReturn], [source]);
  for (const rows of [hydrated, synced, saved, reloaded]) {
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.staffStatus === 'resumed_review' && r.status === 'completed'));
    assert.deepEqual(rows.find(r => r.id === target.id)?.responses, [reply]);
    assert.equal(rows.find(r => r.id === target.id)?.studentExplanation, 'sent');
  }
  const summary = { activeStatus: 'student_returned', latestRequest: returnedCopy, requestCount: 2 };
  assert.equal(syncWaitingSchoolSummary(summary, staff, synced).activeStatus, null);
  const pending = { ...target, id: 'sibling' };
  assert.equal(syncWaitingSchoolSummary(summary, staff, [...synced, pending]).latestRequest.id, 'sibling');
});

test('an old grade cannot absorb a newer, ambiguous or unverified student return', () => {
  const latest = { ...source, responses: [{ ...reply, respondedAt: '2026-12-22T15:00:00Z' }] };
  const original = [reviewedCopy, returnedCopy];
  for (const [sources, workspace] of [
    [[latest], completedSchool],
    [[source], { ...completedSchool, completedAt: undefined }],
    [[source], { ...completedSchool, reviewStage: 'CITY' }],
    [[source], { ...completedSchool, criterionConclusions: {} }],
    [[source], { ...completedSchool, historyEvents: [] }],
    [[source, { ...source, id: 'other' }], completedSchool],
    [[{ ...source, stage: 'CITY' }], completedSchool],
  ] as const) {
    const rows = mergePortalSupplementRequests(original, [{ ...dbReturn, responses: sources[0].responses }],
      [...sources], original, workspace);
    const fresh = mergeSavedSchoolSupplementRequests([], rows, original).find(r => r.id === target.id);
    assert.equal(fresh?.staffStatus, 'student_returned');
    assert.equal(fresh?.status, 'completed');
    assert.deepEqual(fresh?.responses, sources[0].responses);
  }
});

test('a genuine returned pair is shown once, while both IDs and a fresh OPEN request survive', () => {
  const alias = { ...old, status: 'completed', staffStatus: 'student_returned' };
  const sibling = { ...target, id: 'sibling' };
  const rows = mergePortalSupplementRequests([alias, returnedCopy, sibling], [dbReturn, sibling],
    [source, { ...db, id: sibling.id, requestedAt: new Date(1797438499999) }]);
  assert.equal(rows.length, 3);
  assert.deepEqual(schoolRequestsForDisplay(rows).map(r => r.id), [target.id, sibling.id]);
});

test('only requests actually waiting for the student count, including a legacy staff-only sibling', async () => {
  const { countWaitingSupplements } = await import('../../src/modules/domainPortal/domainPortal.individual.sync');
  const hydrated = mergePortalSupplementRequests([old], [target], [db]);
  assert.equal(countWaitingSupplements(hydrated, [old, target]), 1);
  assert.equal(countWaitingSupplements([returnedCopy], [{ ...target, id: 'separate' }]), 1);
  assert.equal(countWaitingSupplements([returnedCopy], [target]), 0);
  assert.equal(countWaitingSupplements([reviewedCopy, { ...target, resolutionStatus: 'CANCELLED' }]), 0);
});

test('grading the single visible return retires its verified alias even after saving JSON', async () => {
  const { acknowledgeSchoolReturns } = await import('../../src/modules/domainPortal/domainPortal.schoolSupplementSync');
  const prior = { ...old, staffStatus: 'student_returned', status: 'completed' };
  const rows = mergePortalSupplementRequests([prior, returnedCopy], [dbReturn], [source]);
  const workspace = { ...completedSchool, supplementRequests: schoolRequestsForDisplay(rows)
    .map(r => ({ ...r, completedAt: completedSchool.completedAt, staffStatus: 'resumed_review' })) };
  const result = acknowledgeSchoolReturns(mergeSavedSchoolSupplementRequests([], rows), workspace);
  assert.ok(result.every(r => r.staffStatus === 'resumed_review'));
  const hydrated = mergePortalSupplementRequests(JSON.parse(JSON.stringify(result)), [dbReturn], [source]);
  assert.ok(hydrated.every(r => r.staffStatus === 'resumed_review'));
  assert.deepEqual(hydrated.find(r => r.id === target.id)?.responses, [reply]);
});

test('a later response supersedes a saved reviewed copy and cannot be hidden on reload', () => {
  const reviewed = { ...dbReturn, status: 'completed', staffStatus: 'resumed_review' };
  const latest = { ...reply, id: 'reply-2', respondedAt: '2026-12-23T07:00:00Z' };
  const responses = [reply, latest];
  const staff = [reviewedCopy, reviewed];
  const dbRows = [{ ...source, responses }];
  const rows = mergePortalSupplementRequests(staff, [{ ...dbReturn, responses }], dbRows, staff, completedSchool);
  const synced = syncWaitingSchoolCopies(staff, rows, dbRows);
  for (const list of [rows, synced, mergeSavedSchoolSupplementRequests([], rows, staff)]) {
    const current = list.find(r => r.id === target.id);
    assert.equal(current?.staffStatus, 'student_returned');
    assert.deepEqual(current?.responses, responses);
  }
});

test('legacy approval cannot be borrowed from another unit, officer or inconsistent saved target', () => {
  const request = { ...source, requestedByUserId: 'officer' };
  const workspace = { ...completedSchool, reviewUnitId: 'school' };
  for (const mismatch of [{ requestingOfficerId: 'other' }, { requestingReviewUnitId: 'other' },
    { requirementId: 'different-target' }]) {
    const staff = [reviewedCopy, returnedCopy];
    const rows = mergePortalSupplementRequests([{ ...reviewedCopy, ...mismatch }, returnedCopy],
      [dbReturn], [request], staff, workspace);
    assert.equal(rows.find(r => r.id === target.id)?.staffStatus, 'student_returned');
  }
});

test('repaired return restores only its verified school grade and never masks a waiting sibling', async () => {
  const { reviewedSchoolCriteria } = await import('../../src/modules/domainPortal/domainPortal.individual.sync');
  const previous = [reviewedCopy, returnedCopy];
  const next = mergePortalSupplementRequests(previous, [dbReturn], [source], previous, completedSchool);
  const academic = { criterionId: 'academic', status: 'supplement_returned', noteSummary: 'saved', evidenceCount: 41 };
  const other = { ...academic, criterionId: 'ethics' };
  const criteria = [academic, other];
  assert.deepEqual(reviewedSchoolCriteria(criteria, completedSchool, previous, next), [{ ...academic, status: 'reviewed' }, other]);
  assert.deepEqual(reviewedSchoolCriteria(criteria, completedSchool, previous, [...next, { ...target, id: 'another' }]), criteria);
});

test('a school officer can see a missing open request and confirm its recall without reviving history', () => {
  const workspaceState = { supplementRequests: [target] };
  const parent = { ...target, id: 'parent', requirementId: 'academic', declarationId: undefined };
  const historical = { ...target, id: 'old', status: 'completed', staffStatus: 'student_returned' };
  const otherStage = { ...parent, id: 'outside', originatingReviewStage: 'CITY' };
  for (const request of [parent, { ...parent, status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED' }]) {
    const record = { currentReviewStage: 'SCHOOL', workspaceState,
      studentApplication: { supplementRequests: [request, historical, otherStage] } };
    const view = schoolRecordForDisplay(record);
    assert.deepEqual(view.workspaceState.supplementRequests, [target, request]);
    assert.deepEqual(workspaceState.supplementRequests, [target]);
    assert.deepEqual(schoolRecordForDisplay({ ...record, currentReviewStage: 'CITY' }).workspaceState, workspaceState);
  }
});

test('a new student response remains pending regardless of which saved snapshot is loaded first', () => {
  const reviewed = { ...target, status: 'completed', staffStatus: 'resumed_review', responses: [
    { id: 'first', respondedAt: '2026-12-14T00:00:00Z' },
  ] };
  const returned = { ...reviewed, staffStatus: 'student_returned', responses: [
    ...reviewed.responses, { id: 'next', respondedAt: '2026-12-22T00:00:00Z', attachedEvidenceIds: ['new-file'] },
  ] };
  for (const pair of [[reviewed, returned], [returned, reviewed]]) {
    const [merged] = mergeSavedSchoolSupplementRequests([], [pair[0]], [pair[1]]);
    assert.equal(merged.staffStatus, 'student_returned');
    assert.deepEqual(merged.responses, returned.responses);
  }
  assert.deepEqual(mergeSavedSchoolSupplementRequests([], [reviewed], [{ ...reviewed, staffStatus: 'student_returned' }]), [reviewed]);
});
