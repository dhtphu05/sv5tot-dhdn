/**
 * 5TOT Đại học Đà Nẵng — Frontend Domain Portal V2 Router (Backend V2)
 * Cơ quan quản lý: Đại học Đà Nẵng
 * Đơn vị tổ chức / vận hành nghiệp vụ: Hội Sinh viên Việt Nam Đại học Đà Nẵng
 *
 * Thin orchestrator mounting domain-specific sub-routers for `/api/v2/portal/*`
 * (`src/entities/services/backendAdapter.ts`) with Zero-Trust JWT sessions issued
 * by `SessionService` and RBAC enforcement:
 * - `domainPortal.auth.routes.ts`: Authentication & session lifecycle
 * - `domainPortal.individual.student.routes.ts`: Student-facing Individual Application flows
 * - `domainPortal.individual.review.routes.ts`: School review, Officer workspace, Committee decisions
 * - `domainPortal.collective.routes.ts`: Collective 5 Tốt, White Bird Award, Evidence & Audit Logs
 */

import { Router } from 'express';
import type { IIdentityRepository } from '../identity/identity.repository';
import type { IEmailService } from '../../shared/email/email.types';
import { createAuthMiddleware } from '../../shared/middleware/authMiddleware';
import {
  resetDomainPortalState,
  clearDomainPortalStateForSeed,
  appendPortalAuditLog,
  type PortalAuditLogRecord,
} from './domainPortal.state';
import { ensurePortalStateHydratedFromNeonDb, isNeonDbSyncEnabled } from './domainPortal.dbSync';
import { ApiError } from '../../shared/errors/apiError';
import { asyncHandler } from '../../shared/http/asyncHandler';
import { registerAuthPortalRoutes } from './domainPortal.auth.routes';
import { registerIndividualStudentPortalRoutes } from './domainPortal.individual.student.routes';
import { registerIndividualReviewPortalRoutes } from './domainPortal.individual.review.routes';
import { registerCollectiveAndEvidencePortalRoutes } from './domainPortal.collective.routes';
import { registerCityRecognitionRoutes } from './cityRecognition.routes';
import { registerUnitProgressRoutes, type UnitProgressDependencies } from './domainPortal.unitProgress.routes';

export {
  resetDomainPortalState,
  clearDomainPortalStateForSeed,
  appendPortalAuditLog,
  type PortalAuditLogRecord,
};

export interface DomainPortalRouterDeps extends UnitProgressDependencies {
  identityRepo: IIdentityRepository;
  emailService?: IEmailService;
}

export function createDomainPortalRouter(deps: DomainPortalRouterDeps): Router {
  const router = Router();

  router.use(asyncHandler(async (_req, _res, next) => {
    if (isNeonDbSyncEnabled() && !(await ensurePortalStateHydratedFromNeonDb())) {
      throw ApiError.serviceUnavailable('Hệ thống chưa tải được dữ liệu hồ sơ. Vui lòng thử lại.', 'PORTAL_STORAGE_UNAVAILABLE');
    }
    next();
  }));

  registerAuthPortalRoutes(router, deps);
  const authenticate = createAuthMiddleware(deps.sessionService);
  registerIndividualStudentPortalRoutes(router, { ...deps, authenticate });
  registerIndividualReviewPortalRoutes(router, createAuthMiddleware(deps.sessionService, {
    requireSignedToken: true, validateSession: true,
  }));
  registerCollectiveAndEvidencePortalRoutes(router, { ...deps, authenticate });
  registerUnitProgressRoutes(router, deps);
  registerCityRecognitionRoutes(router, deps.sessionService);

  return router;
}
