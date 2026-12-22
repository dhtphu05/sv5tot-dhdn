import type { PrismaTransactionScope } from '@prisma/client';
import { readOfficialForwardings } from './domainPortal.officialForwarding';
import type { captureCityReview } from './cityRecognition.outcome';
import { writePersistentRecord } from './domainPortal.dbSync';

export type Officer = { id: string; name: string };
type Request = {
  id: string; status: 'OPEN' | 'RESUBMITTED'; requestReason: string;
  responses: { id: string; explanationNote: string; respondedAt: Date; attachedEvidenceIds: string[] }[];
};
type Grade = {
  criterionCode: string; judgmentStatus: string; reviewerUserId: string; reviewerNameSnapshot: string;
  reviewerNote: string | null; reviewedAt: Date; revisionNumber: number;
};
type Relational = {
  id: string; applicationCode: string; schoolReviewUnitId: string; seasonId: string; submittedToSchoolAt: Date | null;
  currentReviewStage: string; cityWorkflowStatus: string; cityOfficerOverallStatus: string; cityReviewCompletedAt: Date | null;
  finalResult: object | null; committeeDecisions: object[]; supplementRequests: Request[]; cityJudgments: Grade[];
};
type Previous = {
  review: ReturnType<typeof captureCityReview>;
  relational?: ReturnType<typeof previousRelational>;
  fingerprint: string;
};
export type Consent = {
  applicationId: string; seasonId: string; identity: string; actor: Officer; confirmedAt: string; previous?: Previous;
};

export async function readCityContext(db: PrismaTransactionScope, id?: string) {
  const season: { id: string; code: string } = await db.awardSeason.findFirstOrThrow({
    where: { isActive: true }, select: { id: true, code: true },
  });
  const [rows, batches, forwarded, consents] = await Promise.all([
    db.individualApplication.findMany({
      where: id ? { applicationCode: id } : {},
      select: {
        id: true, applicationCode: true, schoolReviewUnitId: true, seasonId: true, submittedToSchoolAt: true,
        currentReviewStage: true, cityWorkflowStatus: true, cityOfficerOverallStatus: true, cityReviewCompletedAt: true,
        finalResult: { select: { id: true } },
        committeeDecisions: { where: { isCurrentActive: true }, select: { id: true } },
        cityJudgments: { orderBy: { criterionCode: 'asc' }, select: {
          criterionCode: true, judgmentStatus: true, reviewerUserId: true, reviewerNameSnapshot: true,
          reviewerNote: true, reviewedAt: true, revisionNumber: true,
        } },
        supplementRequests: {
          where: { stage: 'CITY', status: { in: ['OPEN', 'RESUBMITTED'] } }, orderBy: { id: 'asc' },
          select: { id: true, status: true, requestReason: true, responses: {
            orderBy: { respondedAt: 'desc' }, take: 1,
            select: { id: true, explanationNote: true, respondedAt: true, attachedEvidenceIds: true },
          } },
        },
      },
    }) as Promise<Relational[]>,
    db.schoolForwardingBatch.findMany({
      where: { seasonId: season.id, status: 'FORWARDED' }, select: { schoolReviewUnitId: true },
    }) as Promise<{ schoolReviewUnitId: string }[]>,
    readOfficialForwardings(db as Parameters<typeof readOfficialForwardings>[0], season.id),
    db.$queryRaw`SELECT payload FROM portal_persistent_records WHERE collection = 'city_recognition_pending'
      AND payload->>'seasonId' = ${season.id} AND (${id ?? ''} = '' OR payload->>'applicationId' = ${id ?? ''})` as Promise<{ payload: Consent }[]>,
  ]);
  return { season, rows: new Map(rows.map(r => [r.applicationCode, r])), forwarded,
    sent: new Set(batches.map(b => b.schoolReviewUnitId)),
    consents: new Map(consents.map(r => [r.payload.applicationId, r.payload])) };
}

export type CityContext = Awaited<ReturnType<typeof readCityContext>>;

export function previousRelational(row: Relational) {
  const { id, currentReviewStage, cityWorkflowStatus, cityOfficerOverallStatus, cityReviewCompletedAt, cityJudgments } = row;
  return { id, currentReviewStage, cityWorkflowStatus, cityOfficerOverallStatus, cityReviewCompletedAt, cityJudgments,
    requests: row.supplementRequests.map(({ id, status, responses }) => ({ id, status, responseId: responses[0]?.id })) };
}

export async function saveConsent(tx: PrismaTransactionScope, seasonId: string, id: string, consent?: Consent) {
  const key = seasonId + ':' + id;
  if (consent) await writePersistentRecord(tx, 'city_recognition_pending', key, JSON.stringify(consent));
  else await tx.$executeRaw`DELETE FROM portal_persistent_records WHERE collection = 'city_recognition_pending' AND record_key = ${key}`;
}

const criteria = ['ETHICS', 'ACADEMIC', 'PHYSICAL', 'VOLUNTEER', 'INTEGRATION'];

export async function recordGrades(tx: PrismaTransactionScope, row: Relational, actor: Officer, now: Date) {
  for (const request of row.supplementRequests) {
    await tx.supplementRequest.update({
      where: { id: request.id, status: request.status, stage: 'CITY', individualApplicationId: row.id },
      data: { status: request.status === 'OPEN' ? 'CANCELLED' : 'RESOLVED_SATISFIED',
        resolvedByUserId: actor.id, resolvedAt: now, resolutionNote: 'Đã hoàn tất xét cấp ĐHĐN.' },
    });
  }
  const grade = { judgmentStatus: 'SUITABLE', reviewerUserId: actor.id, reviewerNameSnapshot: actor.name,
    reviewerNote: 'Đạt', reviewedAt: now };
  for (const criterionCode of criteria) {
    const key = { individualApplicationId: row.id, criterionCode };
    await tx.cityCriterionReviewJudgment.upsert({
      where: { individualApplicationId_criterionCode: key },
      update: { ...grade, revisionNumber: { increment: 1 } }, create: { ...key, ...grade, flaggedEvidenceLinkIds: [] },
    });
  }
  await tx.individualApplication.update({ where: { id: row.id }, data: {
    currentReviewStage: 'COMMITTEE_FINALIZATION', cityWorkflowStatus: 'COMMITTEE_PENDING',
    cityOfficerOverallStatus: 'SUITABLE', cityReviewCompletedAt: now, version: { increment: 1 },
    openSupplementCount: await tx.supplementRequest.count({ where: { individualApplicationId: row.id, status: 'OPEN' } }),
  } });
}

export async function revertGrades(tx: PrismaTransactionScope, row: Relational, consent: Consent) {
  const previous = consent.previous?.relational;
  if (!previous || previous.id !== row.id || row.supplementRequests.length ||
    row.cityWorkflowStatus !== 'COMMITTEE_PENDING' || row.currentReviewStage !== 'COMMITTEE_FINALIZATION' ||
    row.cityReviewCompletedAt?.toISOString() !== consent.confirmedAt ||
    !criteria.every(code => row.cityJudgments.some(g => g.criterionCode === code && g.judgmentStatus === 'SUITABLE' &&
      g.reviewerUserId === consent.actor.id && g.reviewedAt.toISOString() === consent.confirmedAt))) {
    throw new Error('Changed review');
  }
  for (const request of previous.requests) {
    const current = await tx.supplementRequest.findUniqueOrThrow({ where: { id: request.id },
      select: { responses: { take: 1, orderBy: { respondedAt: 'desc' }, select: { id: true } } } });
    if (current.responses[0]?.id !== request.responseId) throw new Error('New response');
    await tx.supplementRequest.update({
      where: { id: request.id, individualApplicationId: row.id, stage: 'CITY', resolvedAt: new Date(consent.confirmedAt),
        status: request.status === 'OPEN' ? 'CANCELLED' : 'RESOLVED_SATISFIED', resolvedByUserId: consent.actor.id },
      data: { status: request.status, resolutionNote: null, resolvedAt: null, resolvedByUserId: null },
    });
  }
  for (const criterionCode of criteria) {
    const previousGrade = previous.cityJudgments.find(g => g.criterionCode === criterionCode);
    const where = { individualApplicationId_criterionCode: { individualApplicationId: row.id, criterionCode } };
    if (previousGrade) await tx.cityCriterionReviewJudgment.update({ where, data: previousGrade });
    else await tx.cityCriterionReviewJudgment.delete({ where });
  }
  const { currentReviewStage, cityWorkflowStatus, cityOfficerOverallStatus, cityReviewCompletedAt } = previous;
  await tx.individualApplication.update({ where: { id: row.id }, data: {
    currentReviewStage, cityWorkflowStatus, cityOfficerOverallStatus, cityReviewCompletedAt, version: { increment: 1 },
    openSupplementCount: await tx.supplementRequest.count({ where: { individualApplicationId: row.id, status: 'OPEN' } }),
  } });
}
