import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getApplicationCriteriaSummary } from '../staff/schoolSelectors';
import type { StaffApplicationRecord } from '../staff/types';
import type { ApplicationReviewWorkspaceState } from '../staff/reviewTypes';

function status(...statuses: string[]) {
  const app = { reviewedCriteriaCount: 5 } as StaffApplicationRecord;
  const workspace = {
    supplementRequests: statuses.map((staffStatus) => ({ criterionId: 'physical', status: 'active', staffStatus })),
  } as ApplicationReviewWorkspaceState;
  return getApplicationCriteriaSummary(app, workspace);
}

test('the school queue shows a submitted supplement is awaiting staff re-review', () => {
  const outcome = status('student_returned');
  assert.equal(outcome.items.find((item) => item.criterionId === 'physical')?.status, 'under_review');
  assert.equal(outcome.statusBadgeText, 'Đạt 4/5 (Đã bổ sung · Chờ xét lại)');
  assert.equal(outcome.allPassed, false);
});

test('a different open request still awaits the student on the same criterion', () => {
  const outcome = status('student_returned', 'waiting_student');
  assert.equal(outcome.items.find((item) => item.criterionId === 'physical')?.status, 'supplement');
  assert.equal(outcome.supplementCount, 1);
});
