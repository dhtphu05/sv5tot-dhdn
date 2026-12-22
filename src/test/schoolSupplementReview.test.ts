import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INITIAL_STUDENT_APPLICATION } from '../demo/fixtures/studentApplication';
import {
  buildCompleteApplicationMutation,
  buildContinueAfterSupplementMutation,
  buildRecordCriterionConclusionMutation,
  buildReopenApplicationReviewMutation,
  buildSendSupplementMutation,
  buildUpdateScopeStatusMutation,
} from '../entities/review/officerReviewMutators';
import { resetExecutionModeOverride, setExecutionMode } from '../shared/config/executionMode';
import { useOfficerReviewMutations } from '../staff/components/review/useOfficerReviewMutations';
import { INITIAL_STAFF_APPLICATIONS, STAFF_DEMO_USERS } from '../staff/fixtures/staffDataset';
import type { ApplicationReviewWorkspaceState } from '../staff/reviewTypes';
import { getApplicationCriteriaSummary } from '../staff/schoolSelectors';

const officer = STAFF_DEMO_USERS.SCHOOL_OFFICER;
const scope = { criterionId: 'academic', requirementId: 'gpa' } as const;
const applicationId = 'school-app';
const returned = {
  ...scope, id: 'returned', criterionName: 'Học tập', scopeLevel: 'requirement', message: 'Bổ sung',
  requestedAt: '2026-12-18', allowedActions: ['addEvidence'], originatingReviewStage: 'SCHOOL',
  status: 'completed', staffStatus: 'student_returned', respondedAt: '2026-12-19', studentExplanation: 'Đã gửi',
  responses: [{ explanationNote: 'Đã gửi', attachedEvidenceIds: ['new-file'] }],
} satisfies ApplicationReviewWorkspaceState['supplementRequests'][number] & { responses: unknown[] };
const waiting = { ...returned, id: 'waiting', status: 'active', staffStatus: 'waiting_student',
  respondedAt: undefined, studentExplanation: undefined, responses: [] } as const;
const untouched = [
  waiting,
  { ...returned, id: 'city', originatingReviewStage: 'CITY' as const },
  { ...returned, id: 'closed', staffStatus: 'closed' as const },
  { ...returned, id: 'cancelled', resolutionStatus: 'CANCELLED' },
];
const workspace: ApplicationReviewWorkspaceState = {
  applicationId, reviewStage: 'SCHOOL', scopeRecords: {}, hasStartedReview: true, historyEvents: [],
  isCitySupplementWindowClosed: false, criterionCompletedMap: {}, supplementRequests: [
    returned, ...untouched, { ...returned, id: 'other', requirementId: 'other' },
    { ...returned, id: 'child', declarationId: 'decl' },
    { ...returned, id: 'foreign', declarationId: 'another-app__decl' },
  ],
};

test('school reassessment and resume target only replies for the exact requirement or declaration', () => {
  const resumed = buildContinueAfterSupplementMutation(workspace, scope, officer).nextWorkspace;
  assert.equal(resumed.supplementRequests[0].staffStatus, 'resumed_review');
  assert.deepEqual(resumed.supplementRequests.slice(1), workspace.supplementRequests.slice(1));
  const graded = buildUpdateScopeStatusMutation(resumed, scope, 'suitable', officer).nextWorkspace;
  assert.deepEqual(graded.supplementRequests.slice(1), workspace.supplementRequests.slice(1));
  assert.ok(graded.supplementRequests[0].completedAt);
  const decl = { ...scope, declarationId: applicationId + '__decl' };
  const failed = buildUpdateScopeStatusMutation(workspace, decl, 'unsuitable', officer).nextWorkspace;
  assert.deepEqual(failed.supplementRequests.filter(r => r.completedAt).map(r => r.id), ['child']);
  const cleared = buildUpdateScopeStatusMutation(workspace, scope, 'not_reviewed', officer).nextWorkspace;
  assert.deepEqual(cleared.supplementRequests, workspace.supplementRequests);
});

test('school conclusions, completing and reopening preserve pending, city and closed requests', () => {
  const source = { ...workspace, supplementRequests: [returned, ...untouched] };
  const verdict = buildRecordCriterionConclusionMutation(source, 'academic', 'pass', undefined, officer, 'SCHOOL').nextWorkspace;
  const complete = buildCompleteApplicationMutation(source, officer, true).nextWorkspace;
  const reopened = buildReopenApplicationReviewMutation(complete, officer, true).nextWorkspace;
  for (const ws of [verdict, complete, reopened]) {
    assert.deepEqual(ws.supplementRequests.slice(1), untouched);
    assert.deepEqual(ws.supplementRequests[0], {
      ...returned, staffStatus: 'resumed_review', completedAt: ws.supplementRequests[0].completedAt,
    });
    assert.ok(ws.supplementRequests[0].completedAt);
    assert.equal(getApplicationCriteriaSummary(INITIAL_STAFF_APPLICATIONS[0], ws).allPassed, false);
  }
});

test('school creation uses one copy of an ID already returned by the server', () => {
  const result = buildSendSupplementMutation(workspace, {
    scope, message: 'Bổ sung', allowedActions: ['addEvidence'], requestedDueDate: '',
  }, { ...INITIAL_STUDENT_APPLICATION, supplementRequests: [waiting] }, officer, 'SCHOOL', true, undefined, waiting.id);
  assert.equal(result.nextWorkspace.supplementRequests.filter(r => r.id === waiting.id).length, 1);
  assert.equal(result.nextStudentApp, undefined);
});

test('a delayed creation result never reopens a school request the student has already answered', () => {
  const result = buildSendSupplementMutation(workspace, {
    scope, message: 'Bổ sung', allowedActions: ['addEvidence'], requestedDueDate: '',
  }, { ...INITIAL_STUDENT_APPLICATION, supplementRequests: [returned] }, officer, 'SCHOOL', true, undefined, returned.id);
  assert.deepEqual(result.nextWorkspace, workspace);
  assert.equal(result.studentSupplementCreated, undefined);
});

test('a returned pair can be concluded again after reopening without losing replies or 5/5', () => {
  const alias = { ...returned, id: 'sup-req-1797636587562', staffStatus: 'resumed_review' as const, completedAt: 'earlier' };
  const pendingReview = { ...returned, status: 'active' as const };
  const source = { ...workspace, supplementRequests: [alias, pendingReview] };
  const graded = buildRecordCriterionConclusionMutation(source, 'academic', 'pass', undefined, officer, 'SCHOOL').nextWorkspace;
  const complete = buildCompleteApplicationMutation(graded, officer, true).nextWorkspace;
  const reopened = buildReopenApplicationReviewMutation(complete, officer, true).nextWorkspace;
  const repeated = buildCompleteApplicationMutation(reopened, officer, true).nextWorkspace;
  assert.deepEqual(repeated.supplementRequests, complete.supplementRequests);
  assert.deepEqual(repeated.supplementRequests[0], alias);
  assert.deepEqual(repeated.supplementRequests[1], {
    ...returned, staffStatus: 'resumed_review', completedAt: graded.supplementRequests[1].completedAt,
  });
  assert.equal(getApplicationCriteriaSummary(INITIAL_STAFF_APPLICATIONS[0], repeated).allPassed, true);
});

test('school scope grade waits for the server and reports rejected resolutions without changing the workspace', async t => {
  setExecutionMode('BACKEND');
  t.after(resetExecutionModeOverride);
  const toasts: string[] = [];
  const writes: ApplicationReviewWorkspaceState[] = [];
  let grade!: ReturnType<typeof useOfficerReviewMutations>['handleUpdateScopeStatus'];
  function Officer({ ws = workspace }: { ws?: ApplicationReviewWorkspaceState }) {
    grade = useOfficerReviewMutations({
      currentUser: officer, applicationRecord: { ...INITIAL_STAFF_APPLICATIONS[0], applicationId },
      workspaceState: ws, studentApp: INITIAL_STUDENT_APPLICATION, activeCriterionId: 'academic',
      selectedScope: scope, effectiveCanMutate: true, effectiveStage: 'SCHOOL', isSchoolStage: true,
      isCompletionAllowed: false, showToast: msg => toasts.push(msg),
      onMutateWorkspaceState: update => writes.push(update(workspace, INITIAL_STUDENT_APPLICATION).nextWorkspace),
    }).handleUpdateScopeStatus;
    return null;
  }
  const responses = [
    Response.json({ success: false, error: 'Xung đột' }, { status: 409 }),
    Response.json({ data: { supplement: { id: waiting.id, status: 'RESOLVED_SATISFIED' } } }),
    Response.json({ data: { supplement: { id: returned.id, status: 'RESOLVED_UNSATISFIED' } } }),
    Response.json({ data: { supplement: { id: returned.id, status: 'RESOLVED_SATISFIED' } } }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, _init: RequestInit) => responses.shift());
  renderToStaticMarkup(createElement(Officer, { ws: { ...workspace, applicationId: 'different' } }));
  await grade(scope, 'suitable');
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(writes.length, 0);
  renderToStaticMarkup(createElement(Officer, {}));
  for (let i = 0; i < 3; i++) await grade(scope, 'suitable');
  assert.equal(writes.length, 0);
  assert.equal(toasts.length, 4);
  const saving = grade(scope, 'suitable');
  assert.equal(writes.length, 0);
  await saving;
  assert.equal(writes.length, 1);
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), Array(4).fill(
    '/api/v2/school-reviews/school-app/supplements/returned/resolve'
  ));
});

test('continuing a database-only response still allows a school verdict on that response', () => {
  const fromDb = { ...returned, respondedAt: undefined };
  const resumed = buildContinueAfterSupplementMutation({ ...workspace, supplementRequests: [fromDb] }, scope, officer).nextWorkspace;
  const verdict = buildUpdateScopeStatusMutation(resumed, scope, 'suitable', officer).nextWorkspace;
  assert.ok(verdict.supplementRequests[0].completedAt);
  assert.deepEqual(Reflect.get(verdict.supplementRequests[0], 'responses'), returned.responses);
});
