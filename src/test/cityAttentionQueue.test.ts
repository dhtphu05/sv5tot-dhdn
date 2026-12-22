import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { INITIAL_STAFF_APPLICATIONS, STAFF_DEMO_USERS } from '../staff/fixtures/staffDataset';
import type { StaffApplicationRecord } from '../staff/types';
import { StaffApplicationQueueRouteView, type StaffApplicationQueueRouteViewProps } from '../widgets/staff-backoffice/StaffQueueAndUtilityViews';
import { buildIndividualApplicationTableColumns } from '../widgets/staff-backoffice/staffTableColumns';

const batch = {
  batchId: 'BATCH-KT', unitId: 'unit-kt', submittedAt: '2026-12-21T11:00:00Z', documentAvailable: false,
};
const record = (id: string, overrides: Partial<StaffApplicationRecord> = {}): StaffApplicationRecord => ({
  ...INITIAL_STAFF_APPLICATIONS[0],
  applicationId: id,
  institution: { id: 'inst-kt', officialName: 'Phân hiệu Kon Tum' },
  currentReviewStage: 'CITY',
  schoolPreliminaryStatus: 'forwarded_to_city',
  workflowStatus: 'unassigned',
  isAging: false,
  finalResultSummary: null,
  officialSchoolForwarding: batch,
  ...overrides,
});
const noop = () => {};
const render = (applications: StaffApplicationRecord[], options: Partial<StaffApplicationQueueRouteViewProps> = {}) =>
  renderToStaticMarkup(createElement(StaffApplicationQueueRouteView, {
    currentUser: STAFF_DEMO_USERS.CITY_OFFICER, activeRouteId: 'attention', isOfficer: true,
    applications, officerAssignedApps: [], institutions: [], searchQuery: '', statusFilter: 'all',
    institutionFilter: 'all', applicationTypeFilter: 'all', selectedRowKey: null, selectedCollectiveId: '',
    onSetSearchQuery: noop, onSetStatusFilter: noop, onSetInstitutionFilter: noop, onSetApplicationTypeFilter: noop,
    onSetSelectedRowKey: noop, onSetSelectedCollectiveId: noop, onOpenApplicationReview: noop,
    applicationTableColumns: buildIndividualApplicationTableColumns({ isManager: options.currentUser?.primaryRole === 'CITY_MANAGER', onOpenApplicationReview: noop }),
    collectiveTableColumns: [], ...options,
  }));

test('attention keeps the existing work criteria only for confirmed pending City cases', () => {
  const pending = ['unassigned', 'assigned_not_started', 'under_review', 'supplement_requested', 'supplement_returned', 'needs_recheck'] as const;
  const html = render([
    ...pending.map((workflowStatus) => record('valid-' + workflowStatus, {
      workflowStatus, isAging: workflowStatus === 'under_review' || workflowStatus === 'supplement_requested',
    })),
    record('skip-in-progress', { workflowStatus: 'under_review', isAging: false }),
    record('skip-waiting', { workflowStatus: 'supplement_requested', isAging: false }),
    record('skip-school', { currentReviewStage: 'SCHOOL' }),
    record('skip-unconfirmed', { officialSchoolForwarding: undefined }),
    record('skip-partial', { officialSchoolForwarding: { ...batch, batchId: '' } }),
    record('skip-done', { workflowStatus: 'review_completed', isAging: true }),
    record('skip-final', { workflowStatus: 'finalized_recognized', isAging: true }),
    record('skip-published', { finalResultSummary: { isPublished: true, outcome: 'recognized' } }),
  ]);
  assert.ok(html.includes('Tất cả trạng thái (6)'));
  for (const status of pending) assert.ok(html.includes('valid-' + status));
  assert.ok(!html.includes('skip-'));
  assert.equal(html.split('BATCH-KT').length - 1, 1);
  assert.ok(!html.includes('Đã kèm văn bản PDF'));
});

test('attention stays on individuals despite a previous collective selection, with filters applied', () => {
  const html = render([
    record('disappear'), record('keep-row', { officialSchoolForwarding: { ...batch, batchId: 'BATCH-OK', documentAvailable: true } }),
  ], { applicationTypeFilter: 'collective', searchQuery: 'keep-row' });
  assert.ok(html.split('keep-row').length >= 4);
  assert.ok(!html.includes('disappear'));
  assert.ok(!html.includes('BATCH-KT'));
  assert.ok(!html.includes('Tập thể Sinh viên 5 tốt'));
});

test('individual applications still include school-stage and unconfirmed rows with the normal tabs', () => {
  const html = render([
    record('keep-school', { currentReviewStage: 'SCHOOL' }), record('keep-unconfirmed', { officialSchoolForwarding: undefined }),
  ], { activeRouteId: 'applications' });
  assert.ok(html.includes('keep-school'));
  assert.ok(html.includes('keep-unconfirmed'));
  assert.ok(html.includes('Tập thể Sinh viên 5 tốt'));
  assert.ok(!html.includes('BATCH-KT'));
});

test('manager sees the same attention scope as the City officer', () => {
  const html = render([record('include-official'), record('skip-unknown', { officialSchoolForwarding: undefined })], {
    currentUser: STAFF_DEMO_USERS.CITY_MANAGER, isOfficer: false,
  });
  assert.ok(html.includes('Tất cả trạng thái (1)'));
  assert.ok(html.includes('include-official'));
  assert.ok(!html.includes('skip-unknown'));
});

test('failed batch verification blocks a partial attention list, while individuals remain available', () => {
  const applications = [record('verified-case'), record('unknown-case', { officialSchoolForwarding: null })];
  for (const currentUser of [STAFF_DEMO_USERS.CITY_MANAGER, STAFF_DEMO_USERS.CITY_OFFICER]) {
    const options = { currentUser, isOfficer: currentUser.primaryRole === 'CITY_OFFICER' };
    const alert = render(applications, options);
    assert.ok(alert.includes('role="alert"'));
    assert.ok(!alert.includes('verified-case'));
    assert.ok(!alert.includes('Xuất Excel'));
    const individuals = render(applications, { ...options, activeRouteId: 'applications' });
    assert.ok(individuals.includes('verified-case'));
    assert.ok(individuals.includes('unknown-case'));
  }
});
