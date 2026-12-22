import { CommitteeResultsView, type CommitteeResultsViewProps } from '../staff/components/committee/views/CommitteeResultsView';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { publishedResultNotification } from '../components/notifications/notificationResolver';
import { StudentHomeHeroBanner, type StudentHomeHeroBannerProps } from '../widgets/student-home/StudentHomeHeroBanner';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPublishCommitteeResults } from '../entities/committee/committeeWorkflowMutators';
import { buildDefaultCommitteeCase } from '../staff/fixtures/committeeFixtures';
import type { StaffApplicationRecord, StaffUser } from '../staff/types';

test('a new decision arriving after confirmation opens stays out of the displayed publication cohort', () => {
  const apps = ['selected', 'late', 'previous'].map(applicationId => ({
    applicationId,
    student: { fullName: applicationId },
    workflowStatus: applicationId === 'previous' ? 'finalized_recognized' : 'ready_for_finalization',
    finalResultSummary: { isPublished: applicationId === 'previous', outcome: 'recognized' },
  } as StaffApplicationRecord));
  const cases = Object.fromEntries(apps.map(app => [app.applicationId, buildDefaultCommitteeCase(app)]));
  const { nextApps, nextCases } = applyPublishCommitteeResults(cases, apps, { fullName: 'Test' } as StaffUser, {
    decisionNumber: 'actual',
    decisions: [{ applicationId: 'selected', outcome: 'recognized' }],
  });
  assert.equal(nextApps[0].finalResultSummary?.isPublished, true);
  assert.equal(nextApps[0].finalResultSummary?.decisionNumber, 'actual');
  assert.equal(nextCases.selected.isPublished, true);
  assert.equal(nextCases.late, cases.late);
  assert.equal(nextCases.previous, cases.previous);
  assert.equal(nextApps[1], apps[1]);
  assert.equal(nextApps[2], apps[2]);
});

test('the student home and App notification stay in the waiting state until publication', () => {
  const applicationId = 'candidate';
  const waiting = { applicationId, status: 'all_reviewed' };
  assert.equal(publishedResultNotification(waiting), null);
  const render = (submissionState: string) => renderToStaticMarkup(createElement(StudentHomeHeroBanner, {
    storeState: {
      hasApplication: true, application: waiting, submissionState,
      finalResult: { status: 'recognized' },
    },
    activeSupplements: [],
  } as unknown as StudentHomeHeroBannerProps));
  assert.match(render('all_reviewed'), /Chờ công bố kết quả chính thức/);
  assert.doesNotMatch(render('all_reviewed'), /Chúc mừng/);
  assert.match(render('result_published'), /Chúc mừng/);
  const published = publishedResultNotification({ applicationId, status: 'recognized', decisionCode: 'actual' });
  assert.equal(published?.type, 'result_published');
  assert.match(published!.message, /actual/);
  assert.doesNotMatch(publishedResultNotification({ applicationId, status: 'not_recognized' })!.title, /Chúc mừng/);
});

test('the individual publication action is absent from the collective results tab', () => {
  const render = (resultsTrack: 'individual' | 'collective') =>
    renderToStaticMarkup(createElement(CommitteeResultsView, {
      resultsTrack, renderCommitteeScenarioStrip: () => null,
      filteredResultApps: [], filteredResultCollectives: [], institutions: [],
      summaryMetrics: { totalInCommitteeScope: 1, decidedCount: 1 },
      publicationReadiness: { canPublish: true, isResultSetFinalized: true },
      finalizationCheck: { allowed: true }, searchQuery: '',
    } as unknown as CommitteeResultsViewProps));
  assert.match(render('individual'), /Công bố kết quả/);
  assert.doesNotMatch(render('collective'), /Công bố kết quả/);
});
