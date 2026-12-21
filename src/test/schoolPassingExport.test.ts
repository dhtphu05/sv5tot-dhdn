import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INITIAL_STAFF_APPLICATIONS,
  STAFF_DEMO_USERS,
} from '../staff/fixtures/staffDataset';
import type {
  StaffApplicationRecord,
  StaffCriterionReviewSummary,
  StaffUser,
} from '../staff/types';
import { buildSchoolPassingExport } from '../staff/export/schoolPassingExport';

const officer: StaffUser = {
  ...STAFF_DEMO_USERS.SCHOOL_OFFICER,
  schoolReviewUnitId: 'unit-ued',
};
const passing: StaffCriterionReviewSummary[] = (
  [['ethics', 1], ['academic', 2], ['physical', 3], ['volunteer', 4], ['integration', 5]] as const
).map(([criterionId, criterionNumber]) => ({
  criterionId,
  criterionNumber,
  criterionName: criterionId,
  status: 'reviewed',
  declaredCount: 1,
  evidenceCount: 1,
}));

function dossier(applicationId: string, overrides: Partial<StaffApplicationRecord> = {}): StaffApplicationRecord {
  const sample = INITIAL_STAFF_APPLICATIONS[0];
  return {
    ...sample,
    applicationId,
    institution: { ...sample.institution, id: 'inst-ued', officialName: 'ĐH Sư phạm' },
    student: { ...sample.student, fullName: 'Nguyễn An', studentCode: '001234' },
    schoolReviewUnitId: 'unit-ued',
    schoolYear: 'Năm học 2025–2026',
    currentReviewStage: 'SCHOOL',
    schoolPreliminaryStatus: 'preliminary_completed',
    schoolReviewSummary: undefined,
    supplementSummary: { requestCount: 0, activeStatus: null },
    reviewedCriteriaCount: 5,
    criteriaReview: passing,
    ...overrides,
  };
}

function workbook(...applications: StaffApplicationRecord[]) {
  return buildSchoolPassingExport({
    applications,
    officer,
    unitName: 'ĐH Sư phạm',
    schoolYear: '2025–2026',
    now: new Date('2026-12-20T18:30:00Z'),
  });
}

test('exports verified five-criterion school results only within the officer unit and active year', () => {
  const result = workbook(
    dossier('APP-INCLUDED'),
    dossier('APP-OTHER-SCHOOL', { schoolReviewUnitId: 'unit-due' }),
    dossier('APP-OTHER-YEAR', { schoolYear: '2024–2025' }),
    dossier('APP-REVIEWED-ONLY', { criteriaReview: passing.slice(0, 4) }),
    dossier('APP-FAILED', { criteriaReview: [...passing.slice(0, 4), { ...passing[4], noteSummary: 'Không đạt' }] }),
    dossier('APP-SUPPLEMENT', { schoolPreliminaryStatus: 'supplement_returned' })
  );
  assert(result);
  assert.equal(result.count, 1);
  assert.match(result.filename, /unit-ued_2025-2026\.xlsx$/);
  assert.deepEqual(Array.from(result.bytes.slice(0, 4)), [80, 75, 3, 4]);
  const text = new TextDecoder().decode(result.bytes);
  assert.match(text, /APP-INCLUDED/);
  assert.match(text, /<t>001234<\/t>/);
  assert.match(text, /Đạt 5\/5/);
  assert.doesNotMatch(text, /APP-(OTHER|REVIEWED-ONLY|FAILED|SUPPLEMENT)/);
});

test('uses the saved School snapshot for forwarded dossiers and excludes City-only results', () => {
  const forwarded = {
    currentReviewStage: 'CITY',
    schoolPreliminaryStatus: 'forwarded_to_city',
  } as const;
  const result = workbook(
    dossier('APP-HISTORICAL', forwarded),
    dossier('APP-SCHOOL-SNAPSHOT', {
      ...forwarded,
      criteriaReview: [],
      schoolReviewSummary: {
        status: 'forwarded_to_city',
        isForwardedToCity: true,
        reviewedCriteriaCount: 5,
        criteriaReviewSnapshot: passing,
      },
    })
  );
  assert(result);
  assert.equal(result.count, 1);
  const text = new TextDecoder().decode(result.bytes);
  assert.match(text, /APP-SCHOOL-SNAPSHOT/);
  assert.doesNotMatch(text, /APP-HISTORICAL/);
});

test('returns no file if the unit has no verified passing dossiers', () => {
  assert.equal(workbook(dossier('APP-UNKNOWN', { criteriaReview: [] })), null);
});
