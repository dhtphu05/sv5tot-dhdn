import type { PrismaClient } from '@prisma/client';

type OfficialForwarding = {
  batchId: string;
  unitId: string;
  submittedAt: Date;
  documentAvailable: boolean;
};

// Project the file flag once per batch. Never include the PDF in application rows.
export async function readOfficialForwardings(db: Pick<PrismaClient, '$queryRaw'>, seasonId?: string) {
  const rows = await db.$queryRaw`
    WITH sent AS MATERIALIZED (
      SELECT b.id AS "batchId", b."schoolReviewUnitId" AS "unitId", b."seasonId",
        b."submittedAt", b."selectedApplicationIds",
        coalesce(left(b."decisionFileUrl", 40) LIKE 'data:application/pdf;base64,JVBERi%', false) AS "documentAvailable"
      FROM "SchoolForwardingBatch" b
      JOIN "AwardSeason" s ON s.id = b."seasonId" AND s."isActive"
      WHERE (${seasonId ?? ''} = '' OR b."seasonId" = ${seasonId ?? ''}) AND b.status = 'FORWARDED' AND b."submittedAt" IS NOT NULL
        AND nullif(trim(b."decisionFileId"), '') IS NOT NULL
    )
    SELECT b."batchId", b."unitId", b."submittedAt", b."documentAvailable",
      coalesce(a."applicationCode", selection.id) AS "applicationId"
    FROM sent b
    CROSS JOIN LATERAL jsonb_array_elements_text(b."selectedApplicationIds") AS selection(id)
    LEFT JOIN "IndividualApplication" a ON a.id = selection.id OR a."applicationCode" = selection.id
    WHERE a.id IS NULL OR (a."seasonId" = b."seasonId" AND a."schoolReviewUnitId" = b."unitId"
      AND a."forwardingBatchId" = b."batchId" AND a."schoolForwardedAt" IS NOT NULL)
  ` as Array<OfficialForwarding & { applicationId: string }>;
  // Official batches can also contain portal-only applications without a relational row.
  const byCode = new Map(rows.map(({ applicationId, ...batch }) => [applicationId, batch]));
  return (applicationId: string, unitId: string) => {
    const batch = byCode.get(applicationId);
    return batch && batch.unitId === unitId ? batch : undefined;
  };
}
