import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INITIAL_STUDENT_APPLICATION } from '../demo/fixtures/studentApplication';
import { INITIAL_STAFF_APPLICATIONS, STAFF_DEMO_USERS } from '../staff/fixtures/staffDataset';
import { OfficerReviewWorkspace } from '../staff/components/review/OfficerReviewWorkspace';
import { useOfficerReviewMutations } from '../staff/components/review/useOfficerReviewMutations';
import type { ApplicationReviewWorkspaceState } from '../staff/reviewTypes';
import { evaluateApplicationDossierReview, canCompleteApplicationReview } from '../staff/reviewSelectors';
import { getApplicationCriteriaSummary, validateSchoolRecommendationEligibility } from '../staff/schoolSelectors';
import { SchoolForwardingTable } from '../widgets/school-backoffice/SchoolForwardingTable';
import { CRITERIA_LIST } from '../tokens';

const officer = STAFF_DEMO_USERS.SCHOOL_OFFICER;
const app = {
  ...INITIAL_STAFF_APPLICATIONS[0], currentReviewStage: 'SCHOOL' as const,
  schoolReviewUnitId: officer.schoolReviewUnitId, schoolReviewSummary: undefined,
  schoolPreliminaryStatus: 'recommended_forwarding' as const, supplementSummary: { requestCount: 0, activeStatus: null },
  reviewedCriteriaCount: 5, finalResultSummary: null,
};
type Request = ApplicationReviewWorkspaceState['supplementRequests'][number];
const pending: Request = {
  id: 'parent', criterionId: 'volunteer', requirementId: 'volunteer', criterionName: 'Tình nguyện tốt',
  scopeLevel: 'requirement', message: 'Cần xác nhận số ngày', requestedAt: '2026-12-16',
  allowedActions: ['addEvidence'], originatingReviewStage: 'SCHOOL', status: 'active', staffStatus: 'waiting_student',
};
const recalled: Request = { ...pending, id: 'child', requirementId: 'volunteer-activities',
  declarationId: 'decl', status: 'completed', staffStatus: 'closed', resolutionStatus: 'CANCELLED' };
function workspace(...supplementRequests: Request[]): ApplicationReviewWorkspaceState {
  return {
    applicationId: app.applicationId, hasStartedReview: true, reviewStage: 'SCHOOL',
    scopeRecords: {}, historyEvents: [], isCitySupplementWindowClosed: false, completedAt: '2026-12-20',
    criterionCompletedMap: Object.fromEntries(CRITERIA_LIST.map(({ id }) => [id, true])),
    criterionConclusions: Object.fromEntries(CRITERIA_LIST.map(({ id }) => [id, {
      criterionId: id, conclusion: 'pass', stage: 'SCHOOL', actorId: officer.id,
      actorName: officer.fullName, actorRole: 'SCHOOL_OFFICER', concludedAt: '2026-12-20',
    }])), supplementRequests,
  };
}
function detail(ws: ApplicationReviewWorkspaceState) {
  return renderToStaticMarkup(createElement(OfficerReviewWorkspace, {
    currentUser: officer, applicationRecord: app, workspaceState: ws, studentApp: INITIAL_STUDENT_APPLICATION,
    activeOfficerScenarioId: 'B_in_review_primary', onSelectOfficerScenario() {}, onBackToQueue() {},
    onMutateWorkspaceState() {},
  }));
}
function table(ws: ApplicationReviewWorkspaceState) {
  return renderToStaticMarkup(createElement(SchoolForwardingTable, {
    applications: [app], schoolWorkspaces: { [app.applicationId]: ws }, searchQuery: '',
    onSetSearchQuery() {}, institutionFilter: 'all', onSetInstitutionFilter() {}, memberInstitutions: [],
    isUdn: true, batchStatus: 'DRAFT', selectedAppIds: [], onToggleSelectApp() {}, onSelectAllVisible() {},
    onSelectAllPassing5() {}, onDeselectAll() {}, onOpenApplicationReview() {}, statusFilter: 'all',
    onSetStatusFilter() {},
  }));
}

for (const status of ['active', 'open'] as const) {
  test('a whole-criterion ' + status + ' request overrides readiness even with five saved passes', () => {
    const ws = workspace(recalled, { ...pending, status } as Request);
    const dossier = evaluateApplicationDossierReview(ws, INITIAL_STUDENT_APPLICATION);
    assert.equal(dossier.criteriaResults.volunteer.reviewProgress, 'needs_supplement');
    assert.equal(dossier.passedCriteriaCount, 5);
    assert.equal(dossier.overallEligibility, 'undetermined');
    assert.equal(canCompleteApplicationReview(ws, INITIAL_STUDENT_APPLICATION).allowed, false);
    assert.equal(validateSchoolRecommendationEligibility(app, ws).canRecommend, false);
    assert.equal(getApplicationCriteriaSummary(app, ws).allPassed, false);
    const html = detail(ws);
    assert.ok(html.includes(pending.message));
    assert.ok(html.includes('Xem và thu hồi'));
    assert.ok(!html.includes('Đủ điều kiện 5/5'));
    assert.ok(!html.includes('Đã hoàn tất xét sơ tuyển'));
    assert.ok(!table(ws).includes('aria-label="Chọn sinh viên'));
  });
}

test('school officer can still grade other criteria while waiting', () => {
  const writes: unknown[] = [];
  const messages: string[] = [];
  let actions!: ReturnType<typeof useOfficerReviewMutations>;
  function Officer() {
    actions = useOfficerReviewMutations({
      currentUser: officer, applicationRecord: app, workspaceState: workspace(pending),
      studentApp: INITIAL_STUDENT_APPLICATION, activeCriterionId: 'academic',
      selectedScope: { criterionId: 'volunteer', requirementId: 'volunteer' },
      effectiveCanMutate: true, effectiveStage: 'SCHOOL', isSchoolStage: true, isCompletionAllowed: false,
      showToast: m => messages.push(m), onMutateWorkspaceState: update => writes.push(update),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Officer));
  actions.handleRecordCriterionConclusion('volunteer', 'pass');
  actions.handleCompleteCriterion('volunteer');
  assert.equal(writes.length, 0);
  assert.ok(messages.every(m => m.includes('bổ sung')));
  actions.handleRecordCriterionConclusion('academic', 'pass');
  assert.equal(writes.length, 1);
});

test('a returned response requires review, cannot be recalled and must not be confused with waiting', () => {
  const ws = workspace({ ...pending, status: 'completed', staffStatus: 'student_returned', respondedAt: '2026-12-21' });
  const dossier = evaluateApplicationDossierReview(ws, INITIAL_STUDENT_APPLICATION);
  assert.equal(dossier.criteriaResults.volunteer.reviewProgress, 'supplement_returned');
  assert.ok(canCompleteApplicationReview(ws, INITIAL_STUDENT_APPLICATION).blockerMessage?.includes('xét lại'));
  assert.ok(!detail(ws).includes('Xem và thu hồi'));
  assert.ok(!table(ws).includes('aria-label="Chọn sinh viên'));
  assert.equal(getApplicationCriteriaSummary(app, ws).allPassed, false);
});

test('closed, reviewed and other-stage requests leave all five saved grades ready', () => {
  const ws = workspace(recalled, { ...pending, originatingReviewStage: 'CITY' },
    { ...pending, id: 'reviewed', staffStatus: 'resumed_review', completedAt: '2026-12-20' });
  assert.equal(canCompleteApplicationReview(ws, INITIAL_STUDENT_APPLICATION).allowed, true);
  assert.equal(getApplicationCriteriaSummary(app, ws).allPassed, true);
  assert.ok(table(ws).includes('aria-label="Chọn sinh viên'));
  assert.ok(detail(ws).includes('Đủ điều kiện 5/5'));
});
