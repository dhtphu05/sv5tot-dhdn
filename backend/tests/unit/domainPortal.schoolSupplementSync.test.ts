import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mergeSavedSchoolSupplementRequests,
  mergeSchoolReviewStudentApplication,
} from '../../src/modules/domainPortal/domainPortal.schoolSupplementSync';

test('school review saves retain canonical request state and reject fabricated copies', () => {
  const stale = { id: 'canonical', status: 'active', staffStatus: 'waiting_student' };
  const closed = { ...stale, status: 'completed', staffStatus: 'closed', resolutionStatus: 'RESOLVED_SATISFIED' };
  const pending = { id: 'real-other', status: 'active', staffStatus: 'waiting_student' };
  const unknown = { ...stale, id: 'sup-req-1234567890000' };
  assert.deepEqual(
    mergeSavedSchoolSupplementRequests([unknown, stale], [closed, pending], [stale]),
    [closed, pending]
  );
});

test('same-scope requests remain distinct and a student return beats an old waiting copy', () => {
  const base = { declarationId: 'decl-1', status: 'active', staffStatus: 'waiting_student' };
  const returned = { ...base, id: 'original', status: 'completed', staffStatus: 'student_returned', studentExplanation: 'Đã gửi' };
  const followUp = { ...base, id: 'follow-up' };
  assert.deepEqual(
    mergeSavedSchoolSupplementRequests([], [{ ...base, id: 'original' }, followUp], [returned]),
    [returned, followUp]
  );
});

test('a stale staff save cannot replace submitted evidence or a student draft', () => {
  const submitted = [{ id: 'academic', evidenceFiles: [{ id: 'new-upload' }] }];
  const draft = { criteria: [{ id: 'academic', evidenceFiles: [{ id: 'draft-upload' }] }], otherAchievements: [] };
  const app = { criteria: submitted, otherAchievements: [], pendingRevision: draft, applicationId: 'app' };
  const stale = { applicationId: 'app', criteria: [{ id: 'academic', evidenceFiles: [{ id: 'old-upload' }] }], pendingRevision: { criteria: [] } };
  const requests = [{ id: 'live', status: 'active' }];
  const updated = mergeSchoolReviewStudentApplication(app, stale, requests);
  assert.deepEqual(updated.criteria, submitted);
  assert.deepEqual(updated.pendingRevision, draft);
  assert.deepEqual(updated.otherAchievements, []);
  assert.deepEqual(updated.supplementRequests, requests);
});

test('a delayed staff snapshot cannot restore a draft that has already been submitted', () => {
  const app = { criteria: [], otherAchievements: [], applicationId: 'app' };
  const stale = { ...app, pendingRevision: { criteria: [{ id: 'old' }] } };
  assert.equal(mergeSchoolReviewStudentApplication(app, stale, []).pendingRevision, undefined);
});
