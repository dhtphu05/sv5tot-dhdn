import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCityOutcome, inspectCityOutcome, captureCityReview, restoreCityReview, cityReviewFingerprint,
} from '../../src/modules/domainPortal/cityRecognition.outcome';

const actor = { id: 'officer-1', name: 'Cán bộ thẩm định' };
const now = new Date('2026-12-22T18:00:00Z');
const school = { id: 's', originatingReviewStage: 'SCHOOL', status: 'active', staffStatus: 'waiting_student' };
const waiting = { ...school, id: 'w', originatingReviewStage: 'CITY', message: 'Bổ sung bảng điểm' };
const returned = {
  ...waiting, id: 'r', message: 'Thêm xác nhận', status: 'completed', staffStatus: 'student_returned',
  studentExplanation: 'Ý kiến cũ',
  responses: [
    { id: '2', explanationNote: 'Xác nhận mới', respondedAt: '2026-12-21T18:00:00Z', attachedEvidenceIds: ['latest'] },
    { id: '1', explanationNote: 'Ý kiến cũ', respondedAt: '2026-12-20T18:00:00Z' },
  ],
};
const closed = { ...waiting, id: 'c', status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED' };

const student = {
  applicationId: 'doc', reviewStage: 'CITY', status: 'under_review', supplementRequests: [school, closed],
  criteria: [{ id: 'academic', evidenceFiles: [{ id: 'latest' }] }],
  pendingRevision: { criteria: [{ id: 'academic', evidenceFiles: [{ id: 'draft' }] }] },
};
const record = {
  applicationId: 'doc', currentReviewStage: 'CITY', workflowStatus: 'in_review',
  schoolReviewSummary: { criteriaReviewSnapshot: [{ criterionId: 'ethics', status: 'reviewed' }] },
  assignment: { officerId: 'assigned', status: 'in_progress' },
  criteriaReview: [{ criterionId: 'ethics', status: 'not_reviewed', declaredCount: 2, evidenceCount: 3 }],
  workspaceState: {
    reviewStage: 'CITY', supplementRequests: [school, closed], historyEvents: [{ id: 'earlier' }],
    evidenceRecords: { latest: { status: 'suitable' } },
  },
};

test('normal officer decision writes the five criteria, keeps school review, evidence and draft, and waits for publication', () => {
  const before = structuredClone({ record, student });
  assert.equal(inspectCityOutcome(record, student).state, 'ready');
  const next = applyCityOutcome(record, student, actor, now, false);
  assert.deepEqual({ record, student }, before);
  assert.deepEqual(next.record.schoolReviewSummary, record.schoolReviewSummary);
  assert.equal(next.record.workflowStatus, 'ready_for_finalization');
  assert.equal(next.record.assignment.status, 'completed');
  assert.equal(next.record.committeeSummary.queueCategory, 'ready_for_finalization');
  assert.equal(next.record.finalResultSummary.outcome, 'recognized');
  assert.equal(next.record.finalResultSummary.isPublished, false);
  assert.equal(next.record.finalResultSummary.decidedAt, now.toISOString());
  assert.equal(next.record.reviewedCriteriaCount, 5);
  assert.equal(next.record.criteriaReview[0].evidenceCount, 3);
  assert.equal(next.record.criteriaReview.length, 5);
  const ws = next.record.workspaceState;
  assert.deepEqual(ws.evidenceRecords, record.workspaceState.evidenceRecords);
  assert.equal(ws.historyEvents[0].actorName, actor.name);
  assert.equal(ws.historyEvents[1].id, 'earlier');
  for (const id of ['ethics', 'academic', 'physical', 'volunteer', 'integration']) {
    assert.equal(next.record.criteriaReview.find((c: { criterionId: string }) => c.criterionId === id).status, 'reviewed');
    assert.equal(ws.criterionCompletedMap[id], true);
    assert.equal(ws.criterionConclusions[id].stage, 'CITY');
    assert.equal(ws.criterionConclusions[id].conclusion, 'pass');
    assert.equal(ws.criterionConclusions[id].actorId, actor.id);
  }
  assert.deepEqual(next.student, { ...student, status: 'all_reviewed', reviewStage: 'COMMITTEE' });
  assert.deepEqual(next.record.studentApplication.criteria, student.criteria);
  assert.equal(next.record.studentApplication.pendingRevision, undefined);
  assert.equal(inspectCityOutcome(next.record, next.student).state, 'already');
  assert.throws(() => applyCityOutcome(next.record, next.student, actor, now, true));
});

test('confirmation is required for city failures, including legacy summaries, but not for school conclusions', () => {
  const failed = { ethics: { conclusion: 'fail', stage: 'CITY' } };
  for (const change of [
    { workspaceState: { criterionConclusions: failed } },
    { workspaceState: { criteriaJudgments: { ethics: { status: 'unsuitable' } } } },
    { criteriaReview: [{ criterionId: 'ethics', status: 'needs_discussion' }] },
    { criteriaReview: [{ criterionId: 'ethics', status: 'reviewed', noteSummary: 'Không đạt yêu cầu' }] },
  ]) {
    const prior = { ...record, ...change };
    assert.equal(inspectCityOutcome(prior, student).state, 'conflict');
    assert.throws(() => applyCityOutcome(prior, student, actor, now, false));
    const next = applyCityOutcome(prior, student, actor, now, true);
    assert.equal(inspectCityOutcome(next.record, next.student).state, 'already');
  }
  const preliminary = { ...record, currentReviewStage: 'SCHOOL', workspaceState: {
    reviewStage: 'SCHOOL', criterionConclusions: { ethics: { conclusion: 'fail', stage: 'SCHOOL' } },
  }, criteriaReview: [{ criterionId: 'ethics', status: 'needs_discussion' }] };
  assert.equal(inspectCityOutcome(preliminary, student).state, 'ready');
  const legacy = { ...preliminary, schoolReviewSummary: { recommendation: 'recommended' } };
  const applied = applyCityOutcome(legacy, student, actor, now, false);
  assert.deepEqual(applied.record.schoolReviewSummary.criteriaReviewSnapshot, legacy.criteriaReview);
  assert.deepEqual(applied.record.workspaceState.schoolGradeSnapshot.criterionConclusions, legacy.workspaceState.criterionConclusions);
  assert.equal(applied.record.workspaceState.criterionConclusions.ethics.conclusion, 'pass');
  assert.equal(applied.record.schoolReviewSummary.recommendation, 'recommended');
});

test('only explicit confirmation closes open CITY requests, preserving replies, drafts and school requests in both copies', () => {
  const app = { ...student, supplementRequests: [school, closed, waiting, returned] };
  const staff = { ...record, workspaceState: {
    ...record.workspaceState,
    supplementRequests: [school, closed, { ...waiting, requirementId: 'exam' }, { ...waiting, id: 'r', originatingReviewStage: undefined }],
    scopeRecords: {
      exam: { status: 'needs_supplement', requirementId: 'exam' },
      other: { status: 'needs_supplement', requirementId: 'other' },
    },
  }, supplementSummary: { requestCount: 4, activeStatus: 'waiting_student', latestRequest: waiting } };
  const before = structuredClone({ app, staff });
  const inspection = inspectCityOutcome(staff, app);
  assert.equal(inspection.state, 'conflict');
  assert.deepEqual(inspection.requests.find(r => r.id === 'r'), {
    id: 'r', message: returned.message, returned: true, latestResponse: 'Xác nhận mới',
  });
  assert.equal(inspection.requests.find(r => r.id === 'w')?.returned, false);
  assert.equal(inspection.requests.length, 2);
  assert.throws(() => applyCityOutcome(staff, app, actor, now, false));
  const next = applyCityOutcome(staff, app, actor, now, true);
  assert.deepEqual({ app, staff }, before);
  assert.deepEqual(next.student.supplementRequests[3].responses, returned.responses);
  assert.deepEqual(next.record.workspaceState.supplementRequests[3].responses, returned.responses);
  assert.equal(next.record.workspaceState.scopeRecords.exam.status, 'suitable');
  assert.deepEqual(next.record.workspaceState.scopeRecords.other, staff.workspaceState.scopeRecords.other);
  assert.deepEqual(next.student.pendingRevision, student.pendingRevision);
  assert.equal(next.record.supplementSummary.activeStatus, null);
  for (const requests of [next.record.workspaceState.supplementRequests, next.student.supplementRequests]) {
    assert.deepEqual(requests.slice(0, 2), [school, closed]);
    for (const request of requests.slice(2)) {
      assert.equal(request.status, 'completed');
      assert.equal(request.staffStatus, 'closed');
    }
  }
});

test('missing stages must be corroborated before closing requests in a forwarded workspace', () => {
  const unknown = { ...waiting, originatingReviewStage: undefined };
  const prior = { ...student, supplementRequests: [unknown] };
  assert.equal(inspectCityOutcome(record, prior).state, 'protected');
  assert.throws(() => applyCityOutcome(record, prior, actor, now, true));
  const withOfficer = (requestedByRole: string) => ({ ...prior, supplementRequests: [{ ...unknown, requestedByRole }] });
  assert.equal(inspectCityOutcome(record, withOfficer('CITY_OFFICER')).state, 'conflict');
  assert.equal(inspectCityOutcome(record, withOfficer('Cán bộ xét sơ tuyển')).state, 'ready');
});

test('even an explicit confirmation cannot change a published result or a separate council decision', () => {
  for (const protectedRecord of [
    { finalResultSummary: { outcome: 'recognized', isPublished: true } },
    { finalResultSummary: { outcome: 'not_recognized', isPublished: false } },
    { workflowStatus: 'finalized_not_recognized' },
  ]) {
    const staff = { ...record, ...protectedRecord };
    assert.equal(inspectCityOutcome(staff, student).state, 'protected');
    assert.throws(() => applyCityOutcome(staff, student, actor, now, true));
  }
  assert.equal(inspectCityOutcome(record, { ...student, status: 'recognized' }).state, 'protected');
});

test('undo restores only previous review states, keeping submitted files, responses and draft outside the snapshot', () => {
  const request = { ...returned, declarationId: 'decl' };
  const app = { ...student, status: 'supplement_sent', supplementRequests: [school, request] };
  const staff = { ...record, reviewedCriteriaCount: 1, workspaceState: {
    ...record.workspaceState, supplementRequests: [school, request],
    criterionConclusions: { ethics: { stage: 'CITY', conclusion: 'fail' } },
    scopeRecords: { d: { status: 'supplement_returned', declarationId: 'decl', internalNote: 'note' } },
  }, supplementSummary: { requestCount: 2, activeStatus: 'student_returned', latestRequest: request } };
  const snapshot = JSON.parse(JSON.stringify(captureCityReview(staff, app)));
  assert.doesNotMatch(JSON.stringify(snapshot), /attachedEvidenceIds|Xác nhận mới|evidenceFiles|pendingRevision|criteriaReviewSnapshot/);
  const next = applyCityOutcome(staff, app, actor, now, true);
  const edited = { ...next.student, pendingRevision: { files: ['other-draft'] }, criteria: [{ evidenceFiles: ['other'] }] };
  const restored = restoreCityReview(next.record, edited, snapshot);
  assert.equal(restored.record.finalResultSummary, undefined);
  assert.equal(restored.record.reviewedCriteriaCount, 1);
  assert.equal(restored.record.assignment.status, 'in_progress');
  assert.deepEqual(restored.record.workspaceState.criterionConclusions, staff.workspaceState.criterionConclusions);
  assert.equal(restored.record.workspaceState.scopeRecords.d.status, 'supplement_returned');
  assert.equal(restored.record.workspaceState.scopeRecords.d.internalNote, 'note');
  assert.equal(restored.record.workspaceState.historyEvents.length, 3);
  assert.equal(restored.record.supplementSummary.activeStatus, 'student_returned');
  assert.equal(restored.record.supplementSummary.latestRequest.id, 'r');
  assert.equal(restored.student.supplementRequests[1].staffStatus, 'student_returned');
  assert.equal(restored.student.supplementRequests[1].resolutionStatus, undefined);
  assert.deepEqual(restored.student.supplementRequests[1].responses, returned.responses);
  assert.deepEqual(restored.student.criteria, edited.criteria);
  assert.deepEqual(restored.student.pendingRevision, edited.pendingRevision);
  assert.equal(restored.student.status, app.status);
  assert.equal(inspectCityOutcome(restored.record, restored.student).state, 'conflict');
  assert.throws(() => restoreCityReview({ ...next.record, finalResultSummary: { isPublished: true } }, next.student, snapshot));
  assert.throws(() => restoreCityReview(next.record, next.student, { ...snapshot, applicationId: 'other' }));
});

test('review fingerprint ignores cosmetic hydration changes and drafts but detects grades, latest replies and results', () => {
  const original = { ...student, supplementRequests: [school, returned] };
  const stamp = cityReviewFingerprint(record, original);
  assert.equal(cityReviewFingerprint({ ...record, updatedAt: 'Vừa cập nhật' }, {
    ...original, pendingRevision: { id: 'changed' }, supplementRequests: [
      { ...returned, requestedAt: '23/12', responses: [...returned.responses].reverse() }, school,
    ],
  }), stamp);
  assert.notEqual(cityReviewFingerprint(record, { ...original,
    supplementRequests: [school, { ...returned, responses: [{ id: 'new' }] }],
  }), stamp);
  assert.notEqual(cityReviewFingerprint({ ...record,
    workspaceState: { ...record.workspaceState, criterionConclusions: { ethics: { conclusion: 'fail' } } },
  }, original), stamp);
  assert.notEqual(cityReviewFingerprint({ ...record,
    workspaceState: { ...record.workspaceState, scopeRecords: { scope: { status: 'unsuitable' } } },
  }, original), stamp);
  assert.notEqual(cityReviewFingerprint({ ...record, finalResultSummary: { outcome: 'recognized' } }, original), stamp);
  const next = applyCityOutcome(record, student, actor, now, false);
  assert.equal(cityReviewFingerprint(next.record, next.student),
    cityReviewFingerprint(JSON.parse(JSON.stringify(next.record)), JSON.parse(JSON.stringify(next.student))));
});
