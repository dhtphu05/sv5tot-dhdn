import type { Router } from 'express';
import type { IInstitutionRepository } from '../institutions/institution.repository';
import type { InstitutionDto } from '../institutions/institution.types';
import type { SeasonService } from '../seasons/season.service';
import type { SessionService } from '../sessions/session.service';
import { dbManager } from '../../shared/database/prismaClient';
import { asyncHandler } from '../../shared/http/asyncHandler';
import { createAuthMiddleware } from '../../shared/middleware/authMiddleware';
import { requireRole } from '../../shared/middleware/requireRole';
import { MAX_PAGE_LIMIT } from '../../shared/query/pagination';
import { buildUnitProgress, type RelationalUnitProgress } from './domainPortal.unitProgress';
import { portalState } from './domainPortal.state';

export interface UnitProgressDependencies {
  institutionRepo: IInstitutionRepository;
  seasonService: SeasonService;
  sessionService: SessionService;
  readUnitProgressRelational?: (seasonId: string) => Promise<RelationalUnitProgress>;
}

const dossierFields = { id: true, applicationCode: true, institutionId: true, finalResult: { select: { isPublished: true, outcome: true } } } as const;
async function readRelationalForSeason(seasonId: string): Promise<RelationalUnitProgress> {
  const prisma = await dbManager.getClient();
  const [individual, collective, confirmed] = await Promise.all([
    prisma.individualApplication.findMany({
      where: { seasonId },
      select: { ...dossierFields, applicantUserId: true, currentReviewStage: true,
        schoolPreliminaryStatus: true, cityWorkflowStatus: true, submittedToSchoolAt: true, schoolForwardedAt: true, openSupplementCount: true },
    }),
    prisma.collectiveApplication.findMany({
      where: { seasonId },
      select: { ...dossierFields, workflowStatus: true, submittedToCityAt: true },
    }),
    prisma.schoolForwardingBatch.findMany({
      where: { seasonId, status: 'FORWARDED' },
      select: { selectedApplicationIds: true },
    }),
  ]);
  const confirmedApplicationIds = new Set<string>();
  for (const { selectedApplicationIds } of confirmed) {
    for (const id of Array.isArray(selectedApplicationIds) ? selectedApplicationIds : []) {
      if (typeof id === 'string' && id) confirmedApplicationIds.add(id);
    }
  }
  return { individual, collective, confirmedApplicationIds };
}

async function listMemberInstitutions(repository: IInstitutionRepository): Promise<InstitutionDto[]> {
  const institutions: InstitutionDto[] = [];
  let cursor: string | undefined;
  do {
    const page = await repository.list({ group: 'UD_MEMBER_UNIVERSITY', isActive: true, limit: MAX_PAGE_LIMIT, cursor });
    institutions.push(...page.data);
    cursor = page.pagination.nextCursor;
  } while (cursor);
  return institutions;
}

export function registerUnitProgressRoutes(router: Router, deps: UnitProgressDependencies): void {
  router.get('/staff/unit-progress',
    createAuthMiddleware(deps.sessionService, { requireSignedToken: true }),
    requireRole('CITY_OFFICER', 'CITY_MANAGER', 'CITY_COMMITTEE', 'ADMIN'),
    asyncHandler(async (_request, response) => {
      const season = await deps.seasonService.getActiveSeason();
      const [institutions, relational] = await Promise.all([
        listMemberInstitutions(deps.institutionRepo),
        (deps.readUnitProgressRelational || readRelationalForSeason)(season.id),
      ]);
      response.set('Cache-Control', 'private, no-store');
      response.json({ success: true, data: buildUnitProgress(season, institutions, relational, portalState) });
    }),
  );
}
