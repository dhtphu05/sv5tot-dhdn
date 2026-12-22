import assert from 'node:assert/strict';
import { it } from 'node:test';
import { portalState } from '../../src/modules/domainPortal/domainPortal.state';
import { PrismaSchoolForwardingBatchRepository } from '../../src/modules/schoolReviews/prismaSchoolForwardingBatch.repository';

it('keeps the stored school outcomes when batch forwarding resets the city review', async (t) => {
  const originalRecords = portalState.individualStaffRecords;
  const originalApplications = portalState.studentApplications;
  t.after(() => {
    portalState.individualStaffRecords = originalRecords;
    portalState.studentApplications = originalApplications;
  });

  const schoolCriteria = [
    { criterionId: 'ethics', status: 'reviewed', noteSummary: 'Đạt yêu cầu' },
    { criterionId: 'academic', status: 'needs_discussion', noteSummary: 'Không đạt' },
  ];
  const previouslySaved = [{ criterionId: 'ethics', status: 'not_reviewed' }];
  portalState.individualStaffRecords = [
    { applicationId: 'school-application', currentReviewStage: 'SCHOOL', criteriaReview: schoolCriteria },
    {
      applicationId: 'preserved-application',
      currentReviewStage: 'SCHOOL',
      criteriaReview: schoolCriteria,
      schoolReviewSummary: { criteriaReviewSnapshot: previouslySaved },
    },
    { applicationId: 'city-application', currentReviewStage: 'CITY', criteriaReview: schoolCriteria },
    {
      applicationId: 'city-workspace',
      currentReviewStage: 'SCHOOL',
      criteriaReview: schoolCriteria,
      workspaceState: { reviewStage: 'CITY' },
    },
  ];
  portalState.studentApplications = {
    'school-application': { applicationId: 'school-application', reviewStage: 'SCHOOL' },
  };

  const selectedApplicationIds = portalState.individualStaffRecords.map((record) => record.applicationId);
  const draft = {
    id: 'test-batch',
    seasonId: 'test-season',
    schoolReviewUnitId: 'unit-dut',
    status: 'DRAFT',
    applicationCount: selectedApplicationIds.length,
    selectedApplicationIds,
  };
  const transaction = {
    schoolForwardingBatch: {
      findUnique: async () => draft,
      update: async ({ data }: { data: { status: string } }) => ({ ...draft, ...data }),
    },
    individualApplication: {
      updateMany: async ({ data }: { data: { currentReviewStage: string } }) => {
        assert.equal(data.currentReviewStage, 'CITY_REVIEW');
        return { count: draft.applicationCount };
      },
    },
  };
  const fakePrisma = {
    awardSeason: { findUnique: async () => ({ id: draft.seasonId }) },
    $transaction: async (callback: (tx: typeof transaction) => unknown) => callback(transaction),
  };
  const repository = new PrismaSchoolForwardingBatchRepository();
  t.mock.method(repository as unknown as { getClient: () => Promise<unknown> }, 'getClient', async () => fakePrisma);

  const forwarded = await repository.confirmBatchForwarding(draft.id, draft.schoolReviewUnitId, draft.seasonId, 'officer');

  assert.equal(forwarded.status, 'FORWARDED');
  assert.deepEqual(forwarded.selectedApplicationIds, selectedApplicationIds);
  const [schoolRecord, savedRecord, cityRecord, cityWorkspaceRecord] = portalState.individualStaffRecords;
  assert.deepEqual(schoolRecord.schoolReviewSummary.criteriaReviewSnapshot, schoolCriteria);
  assert.notStrictEqual(schoolRecord.schoolReviewSummary.criteriaReviewSnapshot, schoolCriteria);
  assert.equal(schoolRecord.currentReviewStage, 'CITY');
  assert.deepEqual(schoolRecord.criteriaReview.map((criterion: { status: string }) => criterion.status), ['not_reviewed', 'not_reviewed']);
  assert.equal(portalState.studentApplications['school-application'].reviewStage, 'CITY');
  assert.deepEqual(savedRecord.schoolReviewSummary.criteriaReviewSnapshot, previouslySaved);
  assert.equal(cityRecord.schoolReviewSummary.criteriaReviewSnapshot, undefined);
  assert.equal(cityWorkspaceRecord.schoolReviewSummary.criteriaReviewSnapshot, undefined);
});

it('validates the real school requests even with a stale counter, preserving pending siblings', async t => {
  const prior = portalState.individualStaffRecords;
  const originalStudents = portalState.studentApplications;
  t.after(() => { portalState.studentApplications = originalStudents; });
  t.after(() => { portalState.individualStaffRecords = prior; });
  const returned = { id: 'reply', staffStatus: 'resumed_review', status: 'completed', originatingReviewStage: 'SCHOOL' };
  const open = { id: 'other', staffStatus: 'waiting_student', status: 'active', originatingReviewStage: 'SCHOOL' };
  const ids = ['reviewed', 'new-open', 'legacy-open', 'unknown', 'fresh-return', 'cancelled', 'history', 'empty-return'];
  portalState.studentApplications = {
    history: { supplementRequests: [{ ...returned, staffStatus: 'student_returned' }] },
  };
  portalState.individualStaffRecords = ids.map(applicationId => ({
    applicationId, schoolReviewUnitId: 'unit-x', currentReviewStage: 'SCHOOL',
    workspaceState: { supplementRequests: applicationId === 'legacy-open' ? [returned, open] :
      ['unknown', 'history'].includes(applicationId) ? [] : ['fresh-return', 'empty-return'].includes(applicationId) ? [{ ...returned, staffStatus: 'student_returned' }] :
      applicationId === 'cancelled' ? [{ ...returned, staffStatus: 'closed', resolutionStatus: 'CANCELLED' }] : [returned] },
  }));
  const repo = new PrismaSchoolForwardingBatchRepository();
  const prisma = {
    awardSeason: { findUnique: async () => ({ id: 'season' }) },
    individualApplication: { findMany: async ({ select }: any) => ids.map(id => ({
      id, applicationCode: id, seasonId: 'season', schoolReviewUnitId: 'unit-x',
      openSupplementCount: id.includes('open') || ['fresh-return', 'history', 'empty-return'].includes(id) ? 0 : 1,
      supplementRequests: select.supplementRequests ? (id === 'unknown' ? [] : [
        { id: returned.id, status: id === 'cancelled' ? 'CANCELLED' : 'RESUBMITTED',
          responses: id === 'empty-return' ? [] : [{ id: 'feedback', respondedAt: '2026-12-21T08:00:00Z' }] },
        ...(id === 'new-open' ? [{ id: 'missing', status: 'OPEN' }] : []),
      ]) : undefined,
    })) },
  };
  t.mock.method(repo as any, 'getClient', async () => prisma);
  const result = await repo.validateApplicationEligibility('unit-x', 'season', ids);
  assert.deepEqual(result.invalidApplicationIds, ['new-open', 'legacy-open', 'unknown', 'fresh-return']);
});

it('preserves verified retired legacy duplicates but blocks an unconfirmed DB open on the same item', async t => {
  const original = portalState.individualStaffRecords;
  t.after(() => { portalState.individualStaffRecords = original; });
  const id = 'legacy-case';
  const row = { id: 'db', status: 'OPEN', stage: 'SCHOOL', requestedAt: new Date(1797438456700),
    requestedByUserId: 'reviewer', criterionOrReqCode: 'abc', requestReason: 'test', responses: [] };
  const old = { id: 'sup-req-1797438456789', originatingReviewStage: 'SCHOOL', requestingOfficerId: 'reviewer',
    requestingReviewUnitId: 'unit-x', requirementId: 'abc', message: 'test', staffStatus: 'resumed_review', status: 'completed' };
  const record = { applicationId: id, schoolReviewUnitId: 'unit-x', currentReviewStage: 'SCHOOL',
    workspaceState: { supplementRequests: [old, { id: 'db', status: 'completed', staffStatus: 'closed' }] } };
  portalState.individualStaffRecords = [record];
  const app = { id, applicationCode: id, openSupplementCount: 0, schoolReviewUnitId: 'unit-x',
    seasonId: 'season', supplementRequests: [row] };
  const repo = new PrismaSchoolForwardingBatchRepository();
  t.mock.method(repo as any, 'getClient', async () => ({
    awardSeason: { findUnique: async () => ({ id: 'season' }) },
    individualApplication: { findMany: async () => [app] },
  }));
  const valid = async () => (await repo.validateApplicationEligibility('unit-x', 'season', [id])).valid;
  assert.equal(await valid(), true);
  app.supplementRequests = [{ ...row, requestedByUserId: 'someone-else' }];
  assert.equal(await valid(), false);
  app.supplementRequests = [row, { ...row, id: 'new' }];
  assert.equal(await valid(), false);
});
