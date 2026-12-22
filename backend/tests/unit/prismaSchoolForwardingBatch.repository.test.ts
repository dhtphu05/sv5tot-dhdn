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
