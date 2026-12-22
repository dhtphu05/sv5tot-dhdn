/**
 * 5TOT Đại học Đà Nẵng — Frontend Domain Portal V2 Collective, Evidence & Audit Routes (Backend V2)
 * Cơ quan quản lý: Đại học Đà Nẵng
 * Đơn vị tổ chức / vận hành nghiệp vụ: Hội Sinh viên Việt Nam Đại học Đà Nẵng
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Router, Request, RequestHandler, Response } from 'express';
import type { SeasonService } from '../seasons/season.service';
import { ApiError } from '../../shared/errors/apiError';
import { asyncHandler } from '../../shared/http/asyncHandler';
import { dbManager } from '../../shared/database/prismaClient';
import {
  assertPortalSubmissionOpen,
  assertPortalSupplementOpen,
  portalSubmissionHandler,
  requirePortalApplicant,
} from './domainPortal.submission';
import { MAX_EVIDENCE_SIZE_BYTES, r2StorageClient } from '../../shared/storage/r2StorageClient';
import {
  ALLOWED_EXTENSIONS,
  STAFF_SEED_ACCOUNTS,
  createEmptyCollectiveRequirements,
  portalState,
  appendPortalAuditLog,
  savePortalStateToDisk,
  resolveSessionActor,
  requireAllowedRoles,
  type StoredEvidenceRecord,
} from './domainPortal.state';
import {
  isNeonDbSyncEnabled,
  hydrateEvidenceRecordFromNeonDb,
  persistEvidenceRecordToNeonDb,
  persistPortalSubmission,
  deleteEvidenceRecordFromNeonDb,
} from './domainPortal.dbSync';

const EXT_TO_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const collectiveSubmissionStates = new Set(['city_unassigned', 'city_supplement_returned']);
const whiteBirdSubmissionStates = new Set(['submitted', 'supplement_returned']);

function assertWhiteBirdReady(application: Record<string, any>): void {
  const { category, requirements = {} } = application;
  const { wb01, wb02, wb03 } = requirements;
  const filled = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  const hasEvidence = (items: unknown) => Array.isArray(items) && items.length > 0;
  const isOfficerNomination = category === 'TRUYEN_LUA';
  const hasReport = isOfficerNomination
    ? (Array.isArray(wb02?.officerTerms) && wb02.officerTerms.length > 0) ||
      filled(wb02?.solutionAndExecution) || filled(wb02?.contextAndObjectives)
    : filled(wb02?.solutionAndExecution) && filled(wb02?.impactAndResults);
  if (!['UOM_MAM', 'TRUYEN_LUA', 'SANG_TAO'].includes(category) ||
      !filled(wb01?.nominatingUnitName) || !filled(wb01?.endorsementSummary) || !hasEvidence(wb01?.evidenceFiles) ||
      !filled(wb02?.reportTitle) || !hasReport || wb02?.commitmentConfirmed !== true || !hasEvidence(wb02?.evidenceFiles) ||
      (category !== 'UOM_MAM' && (!hasEvidence(wb03?.evidenceFiles) || (!isOfficerNomination && !filled(wb03?.awardOrRecognitionSummary))))) {
    throw ApiError.badRequest('Hồ sơ Cánh chim trắng chưa đủ thành phần bắt buộc.', 'WHITE_BIRD_APPLICATION_INCOMPLETE');
  }
}

export function registerCollectiveAndEvidencePortalRoutes(
  router: Router,
  deps: { seasonService: SeasonService; authenticate: RequestHandler }
): void {
  const registerDossierSave = (track: 'COLLECTIVE' | 'WHITE_BIRD') => {
    const isWhiteBird = track === 'WHITE_BIRD';
    const path = isWhiteBird ? '/white-bird/applications/:id' : '/collective/applications/:id';
    const states = isWhiteBird ? whiteBirdSubmissionStates : collectiveSubmissionStates;
    const getRecords = () => isWhiteBird ? portalState.whiteBirdApplications : portalState.collectiveApplications;
    router.put(path, deps.authenticate, portalSubmissionHandler(track, async (req, res) => {
      const { id } = req.params;
      const incoming = req.body?.application || req.body;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw ApiError.badRequest('Dữ liệu hồ sơ không hợp lệ.', 'INVALID_APPLICATION_PAYLOAD');
      }

      const existing = getRecords().find((record) => record.id === id);
      const actor = req.actor!;
      const applicantRole = isWhiteBird || actor.activeRole === 'STUDENT' ? 'STUDENT' : 'COLLECTIVE_PREPARER';
      const isApplicant = actor.activeRole === applicantRole;
      const isSubmission = req.body?.submission === true ||
        (states.has(incoming.status) && (isApplicant || incoming.status !== existing?.status) &&
         (!existing || ['draft', 'returned_for_correction', 'supplement_requested', 'city_supplement_pending'].includes(existing.status)));
      if (isApplicant || isSubmission) {
        const ownerEmail = existing?.preparedByUserEmail || incoming.preparedByUserEmail;
        const ownerId = existing?.preparedByUserId || incoming.preparedByUserId;
        requirePortalApplicant(req, applicantRole, ownerEmail, ownerId);
      }
      if (!isApplicant && !['ADMIN', 'CITY_OFFICER', 'CITY_MANAGER', 'CITY_COMMITTEE'].includes(actor.activeRole)) {
        throw ApiError.forbidden('Bạn không có quyền cập nhật hồ sơ này.');
      }

      const timestamp = new Date().toISOString();
      const merged = { ...existing, ...incoming, id, updatedAt: timestamp };
      if (isSubmission) {
        if (existing && states.has(existing.status) && existing.status === merged.status) {
          res.status(200).json({ success: true, data: existing });
          return;
        }
        const isSupplement = isWhiteBird
          ? existing?.status === 'supplement_requested'
          : existing?.status === 'city_supplement_pending';
        const validState = isSupplement || !existing || existing.status === 'draft' ||
          (!isWhiteBird && existing.status === 'returned_for_correction');
        const nextStatus = isWhiteBird
          ? isSupplement ? 'supplement_returned' : 'submitted'
          : isSupplement ? 'city_supplement_returned' : 'city_unassigned';
        if (!validState || incoming.status !== nextStatus) {
          throw ApiError.conflict('Trạng thái hồ sơ đã thay đổi. Vui lòng tải lại hồ sơ.', 'SUBMISSION_STATE_CHANGED');
        }
        if (isSupplement) {
          assertPortalSupplementOpen(existing?.supplementDeadlineAt || existing?.supplementDeadline);
          for (const request of existing?.supplementRequests || []) {
            if (request.status === 'pending' || request.status === 'active') {
              assertPortalSupplementOpen(request.deadlineAt || request.deadline);
            }
          }
        } else {
          const season = await assertPortalSubmissionOpen(deps.seasonService, track, existing?.seasonId);
          merged.seasonId = season.id;
          merged.academicYear = season.code.replace('-', '–');
        }
        if (isWhiteBird) assertWhiteBirdReady(merged);
        else if (!merged.collectiveName || !merged.institutionName) {
          throw ApiError.badRequest('Thông tin tập thể hoặc cơ sở đào tạo chưa đầy đủ.', 'COLLECTIVE_APPLICATION_INCOMPLETE');
        }
        merged.preparedByUserEmail = existing?.preparedByUserEmail || actor.email;
        merged.preparedByUserId = existing?.preparedByUserId || actor.userId;
        merged.submittedAt = existing?.submittedAt || timestamp;
      } else if (isApplicant) {
        if (existing && (merged.status !== existing.status ||
            !['draft', 'returned_for_correction', 'supplement_requested', 'city_supplement_pending'].includes(existing.status))) {
          throw ApiError.conflict('Phiên bản hồ sơ đã thay đổi. Vui lòng tải lại hồ sơ.', 'SUBMISSION_STATE_CHANGED');
        }
        if (!existing && merged.status !== 'draft') {
          throw ApiError.conflict('Hồ sơ mới phải bắt đầu từ bản nháp.', 'SUBMISSION_STATE_CHANGED');
        }
        merged.preparedByUserEmail = existing?.preparedByUserEmail || actor.email;
        merged.preparedByUserId = existing?.preparedByUserId || actor.userId;
        const season = existing?.seasonId ? null : await deps.seasonService.getActiveSeason();
        merged.seasonId = existing?.seasonId || season?.id;
        if (season) merged.academicYear = season.code.replace('-', '–');
      }

      const publish = () => {
        const records = getRecords();
        const index = records.findIndex((record) => record.id === id);
        if (index < 0) records.unshift(merged);
        else records[index] = merged;
      };
      if (isSubmission || isNeonDbSyncEnabled()) {
        await persistPortalSubmission([{ collection: isWhiteBird ? 'white_bird_application' : 'collective_application', key: id, payload: merged }], publish);
      } else {
        publish();
        savePortalStateToDisk();
      }
      res.status(200).json({ success: true, data: merged });
    }));
  };
  registerDossierSave('COLLECTIVE');
  registerDossierSave('WHITE_BIRD');
  // =========================================================================
  // 3. COLLECTIVE & WHITE BIRD APPLICATIONS LIFECYCLE
  // =========================================================================
  router.get('/white-bird/applications', (_req: Request, res: Response): void => {
    res.status(200).json({
      success: true,
      count: portalState.whiteBirdApplications.length,
      data: portalState.whiteBirdApplications,
    });
  });

  router.get('/collective/applications', (_req: Request, res: Response): void => {
    res.status(200).json({
      success: true,
      count: portalState.collectiveApplications.length,
      data: portalState.collectiveApplications,
    });
  });

  router.get('/collective/applications/:id', (req: Request, res: Response): void => {
    const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
    if (!app) {
      res.status(404).json({
        success: false,
        errorCode: 'COLLECTIVE_NOT_FOUND',
        error: 'Không tìm thấy hồ sơ tập thể',
      });
      return;
    }
    res.status(200).json({ success: true, data: app });
  });

  router.post('/collective/applications', (req: Request, res: Response): void => {
    const {
      collectiveName,
      collectiveType,
      institutionId,
      institutionName,
      schoolReviewUnitId,
      schoolReviewUnitName,
      facultyName,
      academicYear,
      contactPhone,
      preparedByUserId,
      preparedByUserName,
      preparedByUserEmail,
    } = (req.body || {}) as Record<string, string>;

    if (!collectiveName || !collectiveType || !institutionId) {
      res.status(400).json({
        success: false,
        errorCode: 'MISSING_REQUIRED_FIELDS',
        error: 'Thiếu thông tin bắt buộc của tập thể',
      });
      return;
    }

    const id = `COL-2026-DN-${Date.now().toString(36).toUpperCase()}`;
    const created: Record<string, any> = {
      id,
      collectiveName,
      collectiveType,
      institutionId,
      institutionName: institutionName || 'Trường Đại học Bách khoa – ĐHĐN',
      schoolReviewUnitId: schoolReviewUnitId || 'unit-dut',
      schoolReviewUnitName: schoolReviewUnitName || 'Trường Đại học Bách khoa – ĐHĐN',
      facultyName: facultyName || 'Khoa Đào tạo',
      academicYear: academicYear || '2025–2026',
      contactPhone: contactPhone || '',
      preparedByUserId: preparedByUserId || 'prep-user',
      preparedByUserName: preparedByUserName || 'Người lập hồ sơ',
      preparedByUserEmail: preparedByUserEmail || '',
      status: 'draft',
      requirements: createEmptyCollectiveRequirements(),
      requirementJudgments: {},
      evidenceJudgments: {},
      supplementRequests: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    portalState.collectiveApplications.unshift(created);
    appendPortalAuditLog({
      track: 'COLLECTIVE',
      applicationId: id,
      action: 'CREATE_COLLECTIVE_APPLICATION',
      actorId: created.preparedByUserId,
      actorName: created.preparedByUserName,
      actorRole: 'COLLECTIVE_PREPARER',
      details: `Khởi tạo hồ sơ tập thể: ${collectiveName}`,
    });

    res.status(201).json({ success: true, data: created });
  });

  router.put('/collective/applications/:id/basic-info', (req: Request, res: Response): void => {
    const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
    if (!app) {
      res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
      return;
    }
    const { collectiveName, collectiveType, institutionId, institutionName, facultyName, contactPhone } =
      (req.body || {}) as Record<string, string>;
    if (collectiveName) app.collectiveName = collectiveName;
    if (collectiveType) app.collectiveType = collectiveType;
    if (institutionId) app.institutionId = institutionId;
    if (institutionName) app.institutionName = institutionName;
    if (facultyName) app.facultyName = facultyName;
    if (contactPhone) app.contactPhone = contactPhone;
    app.updatedAt = new Date().toISOString();
    savePortalStateToDisk();

    res.status(200).json({ success: true, data: app });
  });

  router.put(
    '/collective/applications/:id/declarations/:requirementId',
    (req: Request, res: Response): void => {
      const { id, requirementId } = req.params;
      const app = portalState.collectiveApplications.find((c) => c.id === id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }

      const key = requirementId.toLowerCase() as 'tt01' | 'tt02' | 'tt03' | 'tt04';
      if (!app.requirements[key]) {
        res.status(400).json({ success: false, error: `Mã tiêu chuẩn không hợp lệ: ${requirementId}` });
        return;
      }

      const payloadData = (req.body?.data || req.body || {}) as Record<string, any>;
      app.requirements[key] = {
        ...app.requirements[key],
        ...payloadData,
      };
      app.updatedAt = new Date().toISOString();

      const actor = resolveSessionActor(req);
      appendPortalAuditLog({
        track: 'COLLECTIVE',
        applicationId: id,
        action: `UPDATE_COLLECTIVE_${requirementId.toUpperCase()}`,
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: `Cập nhật kê khai tiêu chuẩn ${requirementId.toUpperCase()}`,
      });

      res.status(200).json({ success: true, data: app });
    }
  );

  router.put(
    '/collective/applications/:id/members/:requirementId',
    (req: Request, res: Response): void => {
      const { id, requirementId } = req.params;
      const app = portalState.collectiveApplications.find((c) => c.id === id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }

      const members = Array.isArray(req.body?.members) ? req.body.members : [];
      const reqUpper = requirementId.toUpperCase();
      if (reqUpper === 'TT02') {
        app.requirements.tt02 = {
          ...app.requirements.tt02,
          structuredMembers: members,
          totalMembers: members.length,
          participatingCount: members.filter((m: Record<string, any>) => m.isParticipatingMovement !== false).length,
        };
      } else if (reqUpper === 'TT03') {
        app.requirements.tt03 = {
          ...app.requirements.tt03,
          structuredRecognizedMembers: members,
          recognizedCount: members.length,
        };
      } else {
        res.status(400).json({ success: false, error: 'Chỉ hỗ trợ TT02 hoặc TT03' });
        return;
      }
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();
      res.status(200).json({ success: true, data: app });
    }
  );

  router.post('/collective/applications/:id/submit', deps.authenticate, portalSubmissionHandler('COLLECTIVE', async (req, res) => {
    const { id } = req.params;
    const app = portalState.collectiveApplications.find((record) => record.id === id);
    if (!app) throw ApiError.notFound('hồ sơ tập thể', 'COLLECTIVE_NOT_FOUND');
    const actor = requirePortalApplicant(req, req.actor?.activeRole === 'STUDENT' ? 'STUDENT' : 'COLLECTIVE_PREPARER', app.preparedByUserEmail, app.preparedByUserId);
    if (app.status === 'city_unassigned') {
      res.status(200).json({ success: true, data: app });
      return;
    }
    if (app.status !== 'draft' && app.status !== 'returned_for_correction') {
      throw ApiError.conflict('Trạng thái hồ sơ không cho phép nộp.', 'SUBMISSION_STATE_CHANGED');
    }
    if (!app.collectiveName || !app.institutionName) {
      throw ApiError.badRequest('Thông tin tập thể hoặc cơ sở đào tạo chưa đầy đủ.', 'COLLECTIVE_APPLICATION_INCOMPLETE');
    }
    const season = await assertPortalSubmissionOpen(deps.seasonService, 'COLLECTIVE', app.seasonId);
    const timestamp = new Date().toISOString();
    const submitted = { ...app, seasonId: season.id, status: 'city_unassigned', submittedAt: app.submittedAt || timestamp, updatedAt: timestamp };
    await persistPortalSubmission([{ collection: 'collective_application', key: id, payload: submitted }], () => {
      portalState.collectiveApplications = portalState.collectiveApplications.map((record) => record.id === id ? submitted : record);
    });
    appendPortalAuditLog({
      track: 'COLLECTIVE',
      applicationId: id,
      action: 'SUBMIT_COLLECTIVE_TO_CITY',
      actorId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.activeRole,
      details: 'Nộp trực tiếp hồ sơ tập thể lên Hội Sinh viên Đại học Đà Nẵng',
    });
    res.status(200).json({
      success: true,
      message: 'Đã nộp hồ sơ tập thể trực tiếp lên Hội Sinh viên Đại học Đà Nẵng.',
      destination: 'Hội Sinh viên Việt Nam Đại học Đà Nẵng',
      data: submitted,
    });
  }));

  router.post(
    '/collective/applications/:id/assign',
    requireAllowedRoles('CITY_MANAGER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const { id } = req.params;
      const { officerId, assignmentNote } = (req.body || {}) as {
        officerId?: string;
        assignmentNote?: string;
      };
      const app = portalState.collectiveApplications.find((c) => c.id === id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }

      const isReassignment = Boolean(app.assignedOfficerId);
      const officerAcc =
        STAFF_SEED_ACCOUNTS.find((s) => s.id === officerId) ||
        STAFF_SEED_ACCOUNTS.find((s) => s.role === 'CITY_OFFICER');
      app.status = 'city_assigned';
      app.assignedOfficerId = officerAcc?.id || 'staff-off-nam';
      app.assignedOfficerName =
        officerAcc?.fullName || 'Cán bộ xét duyệt cấp Đại học Đà Nẵng';
      app.assignmentNote = assignmentNote || '';
      app.updatedAt = new Date().toISOString();

      const actor = resolveSessionActor(req);
      appendPortalAuditLog({
        track: 'COLLECTIVE',
        applicationId: id,
        action: isReassignment ? 'REASSIGN_COLLECTIVE_OFFICER' : 'ASSIGN_COLLECTIVE_OFFICER',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: `Phân công cán bộ ${app.assignedOfficerName} thẩm định hồ sơ tập thể`,
      });

      res.status(200).json({
        success: true,
        message: `Đã phân công hồ sơ cho cán bộ ${app.assignedOfficerName}.`,
        isReassignment,
        data: app,
      });
    }
  );

  router.post(
    '/collective/applications/:id/review/start',
    requireAllowedRoles('CITY_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      app.status = 'city_in_review';
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();
      res.status(200).json({ success: true, data: app });
    }
  );

  router.post(
    '/collective/applications/:id/review/requirement',
    requireAllowedRoles('CITY_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      const { requirementId, judgment, notes } = (req.body || {}) as {
        requirementId?: string;
        judgment?: string;
        notes?: string;
      };
      if (!requirementId || !judgment) {
        res.status(400).json({ success: false, error: 'Thiếu requirementId hoặc judgment' });
        return;
      }
      app.requirementJudgments[requirementId] = {
        judgment,
        notes: notes || '',
        updatedAt: new Date().toISOString(),
      };
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();
      res.status(200).json({ success: true, data: app });
    }
  );

  router.post(
    '/collective/applications/:id/review/evidence',
    requireAllowedRoles('CITY_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      const { requirementId, evidenceId, status, notes } = (req.body || {}) as {
        requirementId?: string;
        evidenceId?: string;
        status?: string;
        notes?: string;
      };
      if (!requirementId || !evidenceId || !status) {
        res.status(400).json({ success: false, error: 'Thiếu thông tin đánh giá minh chứng' });
        return;
      }
      app.evidenceJudgments[evidenceId] = {
        requirementId,
        status,
        notes: notes || '',
        updatedAt: new Date().toISOString(),
      };
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();
      res.status(200).json({ success: true, data: app });
    }
  );

  router.post(
    '/collective/applications/:id/review/supplement-request',
    requireAllowedRoles('CITY_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      const { requirementId, reason, deadline, scopeType } = (req.body || {}) as {
        requirementId?: string;
        reason?: string;
        deadline?: string;
        scopeType?: string;
      };
      if (!requirementId || !reason) {
        res.status(400).json({
          success: false,
          error: 'Vui lòng cung cấp tiêu chuẩn cần bổ sung và nội dung hướng dẫn.',
        });
        return;
      }
      app.status = 'city_supplement_pending';
      app.supplementRequests.push({
        id: `col-supp-${Date.now()}`,
        requirementId,
        reason,
        deadline,
        scopeType: scopeType || 'REQUIREMENT',
        status: 'pending',
        requestedAt: new Date().toISOString(),
      });
      app.updatedAt = new Date().toISOString();

      const actor = resolveSessionActor(req);
      appendPortalAuditLog({
        track: 'COLLECTIVE',
        applicationId: app.id,
        action: 'REQUEST_COLLECTIVE_SUPPLEMENT',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        details: `Yêu cầu bổ sung tiêu chuẩn ${requirementId}: ${reason}`,
      });

      res.status(200).json({ success: true, data: app });
    }
  );

  router.post('/collective/applications/:id/supplement', deps.authenticate, portalSubmissionHandler('COLLECTIVE', async (req, res) => {
    const app = portalState.collectiveApplications.find((record) => record.id === req.params.id);
    if (!app) throw ApiError.notFound('hồ sơ tập thể', 'COLLECTIVE_NOT_FOUND');
    const actor = requirePortalApplicant(req, req.actor?.activeRole === 'STUDENT' ? 'STUDENT' : 'COLLECTIVE_PREPARER', app.preparedByUserEmail, app.preparedByUserId);
    const { requirementId, files, notes } = req.body || {};
    const key = String(requirementId || '').toLowerCase();
    if (!['tt01', 'tt02', 'tt03', 'tt04'].includes(key)) {
      throw ApiError.badRequest('Thiếu tiêu chuẩn bổ sung hợp lệ.', 'INVALID_SUPPLEMENT_REQUIREMENT');
    }
    if (app.status !== 'city_supplement_pending') {
      throw ApiError.conflict('Hồ sơ không có yêu cầu bổ sung đang mở.', 'SUPPLEMENT_NOT_OPEN');
    }
    const requests = app.supplementRequests || [];
    const pending = requests.filter((request: Record<string, any>) =>
      request.status === 'pending' && (!request.requirementId || request.requirementId.toLowerCase() === key)
    );
    if (pending.length === 0) {
      throw ApiError.conflict('Tiêu chuẩn không có yêu cầu bổ sung đang mở.', 'SUPPLEMENT_NOT_OPEN');
    }
    for (const request of pending) assertPortalSupplementOpen(request.deadlineAt || request.deadline);
    const timestamp = new Date().toISOString();
    const nextRequests = requests.map((request: Record<string, any>) => pending.includes(request)
      ? { ...request, status: 'returned', respondedAt: timestamp }
      : request);
    const savedFiles = app.requirements?.[key]?.evidenceFiles || [];
    const evidenceFiles = Array.isArray(files)
      ? Array.from(new Map([...savedFiles, ...files].map((file) => [file.id, file])).values())
      : savedFiles;
    const submitted = {
      ...app,
      requirements: { ...app.requirements, [key]: { ...app.requirements?.[key], evidenceFiles } },
      supplementRequests: nextRequests,
      status: nextRequests.some((request: Record<string, any>) => request.status === 'pending')
        ? 'city_supplement_pending'
        : 'city_supplement_returned',
      updatedAt: timestamp,
    };
    await persistPortalSubmission([{ collection: 'collective_application', key: app.id, payload: submitted }], () => {
      portalState.collectiveApplications = portalState.collectiveApplications.map((record) => record.id === app.id ? submitted : record);
    });
    appendPortalAuditLog({
      track: 'COLLECTIVE',
      applicationId: app.id,
      action: 'SUBMIT_COLLECTIVE_SUPPLEMENT',
      actorId: actor.userId,
      actorName: actor.fullName,
      actorRole: actor.activeRole,
      details: `Nộp bổ sung cho tiêu chuẩn ${requirementId}: ${notes || ''}`,
    });
    res.status(200).json({ success: true, data: submitted });
  }));

  router.post(
    '/collective/applications/:id/review/complete',
    requireAllowedRoles('CITY_OFFICER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      const { summaryNote } = (req.body || {}) as { summaryNote?: string };
      app.status = 'city_review_completed';
      app.reviewSummaryNote = summaryNote || '';
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();

      res.status(200).json({
        success: true,
        message: 'Đã hoàn tất thẩm định hồ sơ tập thể và chuyển Hội đồng xét chọn.',
        data: app,
      });
    }
  );

  router.post(
    '/collective/applications/:id/review/reopen',
    requireAllowedRoles('CITY_OFFICER', 'CITY_MANAGER', 'ADMIN'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      app.status = 'city_in_review';
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();
      res.status(200).json({
        success: true,
        message: 'Đã mở lại thẩm định hồ sơ tập thể.',
        data: app,
      });
    }
  );

  router.post(
    '/collective/applications/:id/committee/decision',
    requireAllowedRoles('CITY_COMMITTEE'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      const { outcome, notes } = (req.body || {}) as { outcome?: string; notes?: string };
      if (outcome !== 'recognized' && outcome !== 'not_recognized') {
        res.status(400).json({
          success: false,
          error: 'Kết luận Hội đồng phải là recognized hoặc not_recognized.',
        });
        return;
      }

      const actor = resolveSessionActor(req);
      app.status = 'finalized';
      app.committeeDecision = {
        outcome,
        notes: notes || '',
        decidedAt: new Date().toISOString(),
        decidedBy: actor.name,
      };
      app.updatedAt = new Date().toISOString();

      appendPortalAuditLog({
        track: 'COLLECTIVE',
        applicationId: app.id,
        action: 'COMMITTEE_COLLECTIVE_DECISION',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: 'CITY_COMMITTEE',
        details: `Hội đồng kết luận hồ sơ tập thể: ${outcome}`,
      });

      res.status(200).json({
        success: true,
        message: 'Đã ghi nhận quyết định Hội đồng cho hồ sơ tập thể.',
        data: app,
      });
    }
  );

  router.post(
    '/collective/applications/:id/committee/publish',
    requireAllowedRoles('CITY_COMMITTEE'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      const { decisionNumber, decisionDate } = (req.body || {}) as {
        decisionNumber?: string;
        decisionDate?: string;
      };

      const actor = resolveSessionActor(req);
      app.status = 'published';
      app.finalResult = {
        outcome: app.committeeDecision?.outcome || 'recognized',
        decisionNumber: decisionNumber || '112/QĐ-HSV-ĐHĐN',
        decisionDate: decisionDate || new Date().toLocaleDateString('vi-VN'),
        publishedAt: new Date().toISOString(),
        publishedBy: actor.name,
      };
      app.updatedAt = new Date().toISOString();

      appendPortalAuditLog({
        track: 'COLLECTIVE',
        applicationId: app.id,
        action: 'PUBLISH_COLLECTIVE_RESULT',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: 'CITY_COMMITTEE',
        details: `Công bố kết quả Tập thể Sinh viên 5 Tốt (${app.finalResult.decisionNumber})`,
      });

      res.status(200).json({
        success: true,
        message: 'Đã công bố kết quả chính thức cho tập thể.',
        data: app,
      });
    }
  );

  router.post(
    '/collective/applications/:id/committee/reopen',
    requireAllowedRoles('CITY_COMMITTEE'),
    (req: Request, res: Response): void => {
      const app = portalState.collectiveApplications.find((c) => c.id === req.params.id);
      if (!app) {
        res.status(404).json({ success: false, error: 'Không tìm thấy hồ sơ tập thể' });
        return;
      }
      app.status = 'city_review_completed';
      app.updatedAt = new Date().toISOString();
      savePortalStateToDisk();
      res.status(200).json({
        success: true,
        message: 'Đã mở lại kết luận Hội đồng cho hồ sơ tập thể.',
        data: app,
      });
    }
  );

  // =========================================================================
  // 4. EVIDENCE UPLOAD / RETRIEVAL & AUDIT LOGS
  // =========================================================================
  router.post('/evidence/upload', deps.authenticate, asyncHandler(async (req: Request, res: Response) => {
    const {
      id: clientEvidenceId,
      ownerTrack,
      applicationId,
      requirementOrCriterionId,
      fileName,
      fileType,
      fileSizeBytes,
      base64Content,
      fileUrl,
      r2ObjectKey: clientR2ObjectKey,
      r2Bucket: clientR2Bucket,
      remoteEvidenceId,
    } = (req.body || {}) as {
      id?: string;
      ownerTrack?: 'INDIVIDUAL' | 'COLLECTIVE';
      applicationId?: string;
      requirementOrCriterionId?: string;
      fileName?: string;
      fileType?: string;
      fileSizeBytes?: number;
      base64Content?: string;
      fileUrl?: string;
      r2ObjectKey?: string;
      r2Bucket?: string;
      remoteEvidenceId?: string;
    };

    if (!ownerTrack || !applicationId || !requirementOrCriterionId || !fileName) {
      res.status(400).json({
        success: false,
        errorCode: 'MISSING_EVIDENCE_METADATA',
        error: 'Thiếu thông tin hồ sơ, tiêu chí hoặc tên tệp minh chứng.',
      });
      return;
    }

    const ext = (fileName.split('.').pop() || fileType || 'pdf')
      .toLowerCase()
      .replace(/^\./, '');

    if (!ALLOWED_EXTENSIONS.has(ext)) {
      res.status(400).json({
        success: false,
        errorCode: 'UNSUPPORTED_FILE_TYPE',
        error: `Định dạng tệp .${ext} không được hỗ trợ.`,
      });
      return;
    }

    const numericSize = Number(fileSizeBytes) || 1024;
    if (numericSize > MAX_EVIDENCE_SIZE_BYTES) {
      res.status(413).json({
        success: false,
        code: 'FILE_TOO_LARGE',
        errorCode: 'FILE_TOO_LARGE',
        error: 'Dung lượng tệp vượt quá giới hạn tối đa 100 MB.',
      });
      return;
    }

    const sizeKb = Math.max(1, Math.round(numericSize / 1024));
    const sizeLabel = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)} MB` : `${sizeKb} KB`;
    const evidenceId =
      clientEvidenceId && typeof clientEvidenceId === 'string' && clientEvidenceId.trim()
        ? clientEvidenceId.trim()
        : `ev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const normalizedTrack = ownerTrack === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'COLLECTIVE';
    let resolvedR2ObjectKey =
      typeof clientR2ObjectKey === 'string' && clientR2ObjectKey.trim()
        ? clientR2ObjectKey.trim()
        : undefined;
    let resolvedR2Bucket =
      typeof clientR2Bucket === 'string' && clientR2Bucket.trim()
        ? clientR2Bucket.trim()
        : undefined;

    const onlineDbMode = isNeonDbSyncEnabled();
    let verifiedInCloudR2 = false;
    if (!base64Content && remoteEvidenceId && resolvedR2ObjectKey && onlineDbMode && r2StorageClient.isConfigured()) {
      const prisma = await dbManager.getClient();
      const finalized = await prisma.evidenceObject.findFirst({
        where: {
          id: remoteEvidenceId,
          objectKey: resolvedR2ObjectKey,
          ownerUserId: req.actor!.userId,
          ...(ownerTrack === 'INDIVIDUAL' ? { individualAppId: applicationId } : { collectiveAppId: applicationId }),
          isFinalized: true,
          scanStatus: 'CLEAN',
          deletedAt: null,
        },
        select: { bucketName: true },
      });
      verifiedInCloudR2 = Boolean(finalized);
      resolvedR2Bucket = finalized?.bucketName;
    }
    if (!verifiedInCloudR2 && (typeof base64Content !== 'string' || !base64Content.trim())) {
      throw ApiError.badRequest('Máy chủ chưa nhận được nội dung tệp minh chứng. Vui lòng tải lại tệp.', 'EVIDENCE_CONTENT_MISSING');
    }

    // The fallback upload derives its own object key rather than overwriting an existing object.
    if (base64Content && r2StorageClient.isConfigured() && onlineDbMode) {
      try {
        const cleanBase64 = base64Content.includes(',')
          ? base64Content.slice(base64Content.indexOf(',') + 1)
          : base64Content;
        const bodyBuffer = Buffer.from(cleanBase64, 'base64');
        const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const targetObjectKey = `evidence/${normalizedTrack.toLowerCase()}/${applicationId}/${evidenceId}-${sanitizedFileName}`;
        const mimeType = EXT_TO_MIME[ext] || 'application/pdf';
        const uploaded = await r2StorageClient.putObjectBuffer({
          objectKey: targetObjectKey,
          mimeType,
          body: bodyBuffer,
        });
        resolvedR2ObjectKey = uploaded.objectKey;
        resolvedR2Bucket = uploaded.bucketName;
        verifiedInCloudR2 = true;
      } catch (err) {
        verifiedInCloudR2 = false;
        console.warn(
          '[R2 Evidence Upload] Direct R2 upload fallback to PostgreSQL point-record:',
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    if (!verifiedInCloudR2) {
      resolvedR2ObjectKey = undefined;
      resolvedR2Bucket = undefined;
    }
    const publicTestPath = path.resolve(process.cwd(), 'public/minhchung_test', path.basename(fileName));
    const resolvedViewUrl =
      fileUrl ||
      (fs.existsSync(publicTestPath)
        ? `/minhchung_test/${encodeURIComponent(path.basename(fileName))}`
        : `/api/v2/portal/evidence/${encodeURIComponent(evidenceId)}`);

    const metadataRecord: StoredEvidenceRecord = {
      id: evidenceId,
      ownerTrack: normalizedTrack,
      applicationId,
      requirementOrCriterionId,
      name: fileName,
      fileType: ext,
      size: sizeLabel,
      uploadedAt: new Date().toLocaleDateString('vi-VN'),
      status: 'achieved',
      url: resolvedViewUrl,
      ...(resolvedR2ObjectKey ? { r2ObjectKey: resolvedR2ObjectKey } : {}),
      ...(resolvedR2Bucket ? { r2Bucket: resolvedR2Bucket } : {}),
      ...(remoteEvidenceId ? { remoteEvidenceId } : {}),
    };

    if (onlineDbMode) {
      const dbRecord: StoredEvidenceRecord = verifiedInCloudR2
        ? metadataRecord
        : { ...metadataRecord, base64Content };
      await persistEvidenceRecordToNeonDb(dbRecord);
      // Keep large fallback binaries in PostgreSQL instead of the portal's memory.
      portalState.evidenceIndex.set(evidenceId, metadataRecord);
    } else {
      portalState.evidenceIndex.set(evidenceId, {
        ...metadataRecord,
        base64Content: verifiedInCloudR2 ? undefined : base64Content,
      });
    }

    if (metadataRecord.ownerTrack === 'COLLECTIVE') {
      const colApp = portalState.collectiveApplications.find((c) => c.id === applicationId);
      const reqKey = requirementOrCriterionId.toLowerCase() as 'tt01' | 'tt02' | 'tt03' | 'tt04';
      const collectiveFiles = colApp?.requirements?.[reqKey]?.evidenceFiles || [];
      if (colApp && colApp.requirements?.[reqKey] &&
          !collectiveFiles.some((file: Record<string, any>) => file.id === metadataRecord.id)) {
        colApp.requirements[reqKey].evidenceFiles = [
          ...collectiveFiles,
          {
            id: metadataRecord.id,
            name: metadataRecord.name,
            fileType: metadataRecord.fileType,
            size: metadataRecord.size,
            uploadedAt: metadataRecord.uploadedAt,
            status: metadataRecord.status,
            url: metadataRecord.url,
          },
        ];
      }

      const wbApp = portalState.whiteBirdApplications.find((w) => w.id === applicationId);
      const wbReqKey = requirementOrCriterionId.toLowerCase() as 'wb01' | 'wb02' | 'wb03';
      if (wbApp && wbApp.requirements?.[wbReqKey]) {
        const existing = Array.isArray(wbApp.requirements[wbReqKey].evidenceFiles)
          ? wbApp.requirements[wbReqKey].evidenceFiles
          : [];
        if (!existing.some((f: Record<string, any>) => f.id === metadataRecord.id)) {
          wbApp.requirements[wbReqKey].evidenceFiles = [
            ...existing,
            {
              id: metadataRecord.id,
              name: metadataRecord.name,
              fileType: metadataRecord.fileType,
              size: metadataRecord.size,
              uploadedAt: metadataRecord.uploadedAt,
              status: 'ready',
              url: metadataRecord.url,
            },
          ];
        }
      }
    }

    const actor = resolveSessionActor(req);
    appendPortalAuditLog({
      track: metadataRecord.ownerTrack,
      applicationId,
      action: 'UPLOAD_EVIDENCE_FILE',
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      details: `Tải lên minh chứng "${metadataRecord.name}" (${metadataRecord.size}) cho ${requirementOrCriterionId}`,
    });
    savePortalStateToDisk();

    res.status(201).json({
      success: true,
      data: metadataRecord,
    });
  }));

  router.get('/evidence/:id', asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const targetId = req.params.id;
    let record = portalState.evidenceIndex.get(targetId);
    if (!record) {
      for (const item of portalState.evidenceIndex.values()) {
        if (item.name === targetId) {
          record = item;
          break;
        }
      }
    }
    if (!record || (!record.r2ObjectKey && !record.base64Content)) {
      const hydrated = await hydrateEvidenceRecordFromNeonDb(record?.id || targetId, true);
      if (hydrated) {
        record = hydrated;
      }
    }
    if (!record) {
      res.status(404).json({
        success: false,
        errorCode: 'EVIDENCE_NOT_FOUND',
        error: `Không tìm thấy tệp minh chứng ${targetId}`,
      });
      return;
    }

    const mimeType = EXT_TO_MIME[record.fileType] || 'application/pdf';

    if (r2StorageClient.isConfigured() && isNeonDbSyncEnabled()) {
      if (record.r2ObjectKey) {
        try {
          const inspected = await r2StorageClient.inspectUploadedObject(record.r2ObjectKey);
          if (!inspected || inspected.exists) {
            const presignedGet = await r2StorageClient.createPresignedGetUrl({
              objectKey: record.r2ObjectKey,
              fileName: record.name,
              mimeType,
            });
            res.status(200).json({
              success: true,
              data: {
                ...record,
                url: presignedGet.viewUrl,
                viewUrl: presignedGet.viewUrl,
              },
            });
            return;
          }
        } catch {
          // Fall through to DB / local disk recovery
        }
      }

      // Object does not exist in R2 yet — try hydrating base64Content from Neon DB or local disk buffer and auto-migrating to R2
      if (!record.base64Content) {
        const hydratedWithB64 = await hydrateEvidenceRecordFromNeonDb(record.id, true);
        if (hydratedWithB64?.base64Content) {
          record = hydratedWithB64;
        } else {
          const candidateLocalIds = [record.remoteEvidenceId, record.id].filter(Boolean) as string[];
          for (const localId of candidateLocalIds) {
            const localBinPath = path.resolve(process.cwd(), '.data/r2-local-objects', `${localId}.bin`);
            if (fs.existsSync(localBinPath)) {
              try {
                const buf = fs.readFileSync(localBinPath);
                record = { ...record, base64Content: buf.toString('base64') };
                break;
              } catch {
                // ignore
              }
            }
          }
        }
      }

      if (record.base64Content) {
        try {
          const cleanBase64 = record.base64Content.includes(',')
            ? record.base64Content.slice(record.base64Content.indexOf(',') + 1)
            : record.base64Content;
          const bodyBuffer = Buffer.from(cleanBase64, 'base64');
          const sanitizedFileName = record.name.replace(/[^a-zA-Z0-9._-]/g, '_');
          const targetObjectKey =
            record.r2ObjectKey ||
            `evidence/${(record.ownerTrack || 'INDIVIDUAL').toLowerCase()}/${record.applicationId || 'APP-2026-DN-00142'}/${record.id}-${sanitizedFileName}`;
          const uploaded = await r2StorageClient.putObjectBuffer({
            objectKey: targetObjectKey,
            mimeType,
            body: bodyBuffer,
          });
          const updatedMeta: StoredEvidenceRecord = {
            ...record,
            r2ObjectKey: uploaded.objectKey,
            r2Bucket: uploaded.bucketName,
            base64Content: undefined,
          };
          await persistEvidenceRecordToNeonDb(updatedMeta);
          portalState.evidenceIndex.set(record.id, updatedMeta);

          const presignedGet = await r2StorageClient.createPresignedGetUrl({
            objectKey: uploaded.objectKey,
            fileName: record.name,
            mimeType,
          });
          res.status(200).json({
            success: true,
            data: {
              ...updatedMeta,
              url: presignedGet.viewUrl,
              viewUrl: presignedGet.viewUrl,
            },
          });
          return;
        } catch {
          // Fall through and return record with base64Content directly
          res.status(200).json({ success: true, data: record });
          return;
        }
      }

      // Neither R2 nor DB has binary bytes for this legacy record
      res.status(200).json({
        success: true,
        data: {
          ...record,
          url: undefined,
          viewUrl: undefined,
          missingCloudBinary: true,
        },
      });
      return;
    }

    res.status(200).json({ success: true, data: record });
  }));

  router.delete('/evidence/:id', (req: Request, res: Response): void => {
    const { id } = req.params;
    const ownerTrack = (req.query.ownerTrack as string) || 'COLLECTIVE';
    const applicationId = req.query.applicationId as string | undefined;
    const existing = portalState.evidenceIndex.get(id);
    if (existing?.r2ObjectKey && r2StorageClient.isConfigured() && isNeonDbSyncEnabled()) {
      void r2StorageClient.deleteObject(existing.r2ObjectKey).catch(() => {});
    }
    portalState.evidenceIndex.delete(id);
    void deleteEvidenceRecordFromNeonDb(id);
    savePortalStateToDisk();

    const actor = resolveSessionActor(req);
    appendPortalAuditLog({
      track: ownerTrack === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'COLLECTIVE',
      applicationId,
      action: 'DELETE_EVIDENCE_FILE',
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      details: `Xóa tệp minh chứng ${id}`,
    });

    res.status(200).json({ success: true });
  });

  router.get('/audit-logs', (req: Request, res: Response): void => {
    const applicationId = req.query.applicationId as string | undefined;
    const track = req.query.track as string | undefined;

    const filtered = portalState.auditLogs.filter((entry) => {
      if (applicationId && entry.applicationId !== applicationId) return false;
      if (track && entry.track !== track) return false;
      return true;
    });

    res.status(200).json({
      success: true,
      count: filtered.length,
      data: filtered,
    });
  });
}
