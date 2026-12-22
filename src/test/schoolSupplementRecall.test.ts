import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setExecutionMode, resetExecutionModeOverride } from '../shared/config/executionMode';
import { INITIAL_STUDENT_APPLICATION } from '../demo/fixtures/studentApplication';
import { STAFF_DEMO_USERS, INITIAL_STAFF_APPLICATIONS } from '../staff/fixtures/staffDataset';
import { useOfficerReviewMutations } from '../staff/components/review/useOfficerReviewMutations';
import type { ApplicationReviewWorkspaceState } from '../staff/reviewTypes';
import { getActiveSupplementForScope } from '../staff/reviewSelectors';
import { isStudentVisibleSupplement } from '../components/supplement/supplementHelpers';

const applicationId = 'app/42';
const scope = { criterionId: 'academic', requirementId: 'gpa' } as const;
const selected = { ...scope, id: 'req/1', status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED' };
const pending = { ...scope, id: 'req2', status: 'active', staffStatus: 'waiting_student' };
const workspaceState = {
  applicationId,
  reviewStage: 'SCHOOL',
  supplementRequests: [selected, pending],
  criterionConclusions: { ethics: { conclusion: 'pass' } },
};
const record = { applicationId, currentReviewStage: 'SCHOOL', supplementSummary: { activeStatus: 'waiting_student' } };
const studentApplication = { applicationId, criteria: [], otherAchievements: [{ id: 'latest' }] };

test('student cards hide recalled requests and retain real submissions and pending siblings', () => {
  const submitted = { ...pending, id: 'submitted', staffStatus: 'student_returned', status: 'completed' };
  const history = [selected, { ...pending, status: 'cancelled' }, submitted, pending];
  assert.deepEqual(history.filter(isStudentVisibleSupplement), [submitted, pending]);
  assert.equal(history.length, 4);
});

test('school recall selects the exact requirement even when an active child is first', () => {
  const child = { ...pending, id: 'child', declarationId: 'decl' };
  const workspace = {
    ...workspaceState,
    supplementRequests: [child, { ...pending, id: 'parent', declarationId: '' }],
  } as ApplicationReviewWorkspaceState;
  assert.equal(getActiveSupplementForScope(workspace, scope)?.id, 'parent');
  assert.equal(getActiveSupplementForScope(workspace, child)?.id, 'child');
  assert.equal(getActiveSupplementForScope(workspace, { ...child, declarationId: applicationId + '__decl' })?.id, 'child');
  assert.equal(getActiveSupplementForScope(workspace, { ...child, declarationId: 'other__decl' }), undefined);
  assert.equal(getActiveSupplementForScope(workspace, { criterionId: 'academic' }), undefined);
  assert.equal(getActiveSupplementForScope(workspace, { ...child, criterionId: 'ethics' }), undefined);
  assert.equal(getActiveSupplementForScope(workspace, { ...child, requirementId: 'other' }), undefined);
  assert.equal(getActiveSupplementForScope(workspace)?.id, 'child');
  assert.equal(getActiveSupplementForScope({ ...workspace, reviewStage: 'CITY' }, scope)?.id, 'child');
});

test('school recall excludes replies, closed requests and city requests, and recognizes a legacy open request', () => {
  const workspace = {
    ...workspaceState,
    supplementRequests: [
      selected,
      { ...pending, id: 'returned', staffStatus: 'student_returned' },
      { ...pending, id: 'city', originatingReviewStage: 'CITY' },
      { ...pending, id: 'legacy', status: 'open' },
    ],
  } as ApplicationReviewWorkspaceState;
  assert.equal(getActiveSupplementForScope(workspace, scope)?.id, 'legacy');
});

function renderRecall() {
  const toasts: string[] = [];
  const mutations: unknown[] = [];
  let recall: ReturnType<typeof useOfficerReviewMutations>['handleRevokeSupplement'];
  function TestOfficer() {
    recall = useOfficerReviewMutations({
      applicationRecord: { ...INITIAL_STAFF_APPLICATIONS[0], applicationId },
      workspaceState: workspaceState as ApplicationReviewWorkspaceState,
      studentApp: { ...INITIAL_STUDENT_APPLICATION, applicationId },
      currentUser: STAFF_DEMO_USERS.SCHOOL_OFFICER,
      activeCriterionId: scope.criterionId,
      selectedScope: scope,
      effectiveStage: 'SCHOOL',
      isCompletionAllowed: false,
      effectiveCanMutate: true,
      isSchoolStage: true,
      showToast: (message) => toasts.push(message),
      onMutateWorkspaceState: (update) =>
        mutations.push(update({ applicationId } as ApplicationReviewWorkspaceState, INITIAL_STUDENT_APPLICATION)),
    }).handleRevokeSupplement;
    return null;
  }
  renderToStaticMarkup(createElement(TestOfficer));
  return { recall: () => recall(scope, selected.id), mutations, toasts };
}

test('school recall cancels the selected ID and hydrates the saved workspace without a second PUT', async (t) => {
  setExecutionMode('BACKEND');
  t.after(resetExecutionModeOverride);
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) =>
    Response.json({ success: true, data: init.method === 'PUT'
      ? { supplement: { id: selected.id, status: 'CANCELLED' } }
      : { applicationId, workspaceState, record, studentApplication } })
  );
  const { recall, mutations, toasts } = renderRecall();
  await recall();
  assert.equal(fetch.mock.callCount(), 2);
  const [put, get] = fetch.mock.calls.map(call => call.arguments);
  assert.ok(put[1] && get[1]);
  assert.equal(put[0], '/api/v2/school-reviews/app%2F42/supplements/req%2F1/resolve');
  assert.equal(put[1].method, 'PUT');
  assert.deepEqual(JSON.parse(String(put[1].body)), { status: 'CANCELLED' });
  assert.equal(get[0], '/api/v2/portal/individual/applications/app%2F42/review-workspace');
  assert.equal(get[1].method, 'GET');
  assert.deepEqual(mutations, [{ nextWorkspace: workspaceState, nextStudentApp: studentApplication, savedSchoolRecord: record }]);
  assert.equal(toasts.length, 1);
});

test('a rejected, mismatched or stale school recall never reports success or replaces local state', async (t) => {
  setExecutionMode('BACKEND');
  t.after(resetExecutionModeOverride);
  const responses = [
    Response.json({ success: false, error: 'Đã phản hồi' }, { status: 409 }),
    Response.json({ data: { supplement: { id: pending.id, status: 'CANCELLED' } } }),
    Response.json({ data: { supplement: { id: selected.id, status: 'OPEN' } } }),
    Response.json({ data: { supplement: { id: selected.id, status: 'CANCELLED' } } }),
    Response.json({ data: { applicationId, record, workspaceState, studentApplication: { ...studentApplication, applicationId: 'other' } } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const { recall, mutations, toasts } = renderRecall();
  await assert.rejects(recall, /Đã phản hồi/);
  await assert.rejects(recall);
  await assert.rejects(recall);
  await assert.rejects(recall);
  assert.equal(responses.length, 0);
  assert.deepEqual(mutations, []);
  assert.deepEqual(toasts, []);
});

test('school recall checks the saved state of both IDs in a verified legacy pair', async (t) => {
  setExecutionMode('BACKEND');
  t.after(resetExecutionModeOverride);
  const alias = { ...selected, id: 'req-alias' };
  const supplement = { id: alias.id, status: 'CANCELLED', cancelledIds: [alias.id, selected.id] };
  const stale = { ...workspaceState, supplementRequests: [selected, { ...pending, id: alias.id }] };
  const saved = { ...workspaceState, supplementRequests: [selected, alias, pending] };
  const responses = [
    Response.json({ data: { supplement } }),
    Response.json({ data: { record, studentApplication, workspaceState: stale } }),
    Response.json({ data: { supplement } }),
    Response.json({ data: { record, studentApplication, workspaceState: saved } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const { recall, mutations, toasts } = renderRecall();
  await assert.rejects(recall);
  assert.equal(toasts.length, 0);
  await recall();
  assert.deepEqual(mutations, [{ nextWorkspace: saved, nextStudentApp: studentApplication, savedSchoolRecord: record }]);
  assert.equal(toasts.length, 1);
});
