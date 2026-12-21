import { submissionErrorMessage } from '../student-portal/studentSubmission';
import { findSupplementRequest, isSupplementActionAllowed, isSupplementDeadlinePassed, isMatchingDeclarationId, isMatchingRequirementId } from '../../components/supplement/supplementHelpers';
/**
 * 5TOT ĐHĐN — Student Supplement Response & Change-Tracking Feature Hook (FSD Features Layer)
 * Manages active supplement requests, change tracking (declarations/evidence added/removed),
 * supplement demo scenario switching, and student supplement submission.
 */

import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  StudentApplicationData,
  ApplicationEvidence,
} from '../../demo/fixtures/studentApplication';
import {
  SupplementDemoStateId,
  SUPPLEMENT_DEMO_SCENARIOS,
  SupplementScenarioConfig,
  buildApplicationForSupplementScenario,
  SUPPLEMENT_REQUIRED_ACTIVITIES,
  SUPPLEMENT_SENT_ACTIVITIES,
} from '../../demo/fixtures/supplementScenarios';
import {
  SupplementRequest,
  SupplementChangeRecord,
} from '../../components/supplement/supplementTypes';
import {
  ApplicationSubmissionState,
  TrackingActivity,
} from '../../components/submission/submissionTypes';
import { isBackendMode } from '../../shared/config/executionMode';

interface UseStudentSupplementWorkflowParams {
  initialData?: StudentApplicationData;
  application?: StudentApplicationData;
  initialSubmissionState: ApplicationSubmissionState;
  submissionState: ApplicationSubmissionState;
  setSubmissionState: React.Dispatch<React.SetStateAction<ApplicationSubmissionState>>;
  setApplication: React.Dispatch<React.SetStateAction<StudentApplicationData>>;
  setActivities: React.Dispatch<React.SetStateAction<TrackingActivity[]>>;
  setExpandedCriteria: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setExpandedRowId: React.Dispatch<React.SetStateAction<string | null>>;
  setHighlightedRequirementId: React.Dispatch<React.SetStateAction<string | null>>;
  showToast: (msg: string, durationMs?: number) => void;
  setSubmissionError: (message: string | null) => void;
  onSupplementBusinessResolved?: (
    updatedApp?: StudentApplicationData,
    explanationNote?: string,
    requestId?: string,
    isFullyCompleted?: boolean
  ) => Promise<StudentApplicationData | void> | void;
}

function restoreDraftFiles(
  app: StudentApplicationData | undefined,
  requests: SupplementRequest[],
  changes: Record<string, SupplementChangeRecord>
) {
  const drafts = new Set(app?.draftEvidenceIds);
  if (!drafts.size || !app) return changes;
  const result = { ...changes };
  for (const c of app.criteria) {
    for (const req of [...(c.requirements || []), ...(c.groups || []).flatMap(g => g.requirements || [])]) {
      for (const decl of req.declarations || []) {
        const files = (decl.evidenceFiles || []).filter(file => drafts.has(file.id));
        if (!files.length) continue;
        const target = findSupplementRequest(requests, c.id, req.id, decl.id);
        if (!target || !isSupplementActionAllowed(target.allowedActions, 'addEvidence')) continue;
        const existing = result[target.id];
        const unique = new Map([...(existing?.addedEvidenceFiles || []), ...files].map(f => [f.id, f]));
        result[target.id] = {
          ...(existing || {
            requestId: target.id, criterionId: c.id, requirementId: req.id, declarationId: decl.id,
          }),
          addedEvidenceFiles: [...unique.values()],
        };
      }
    }
  }
  return result;
}

export function useStudentSupplementWorkflow({
  initialData,
  application,
  initialSubmissionState,
  submissionState,
  setSubmissionState,
  setApplication,
  setActivities,
  setExpandedCriteria,
  setExpandedRowId,
  setHighlightedRequirementId,
  showToast,
  setSubmissionError,
  onSupplementBusinessResolved,
}: UseStudentSupplementWorkflowParams) {
  const heroSuppScenario = SUPPLEMENT_DEMO_SCENARIOS.hero_evidence_only;
  const isDemoPersona =
    !isBackendMode() &&
    (!initialData?.student?.studentId ||
      initialData.student.studentId === '102220123');

  const incomingRequests =
    Array.isArray(initialData?.supplementRequests) &&
    initialData.supplementRequests.length > 0
      ? initialData.supplementRequests
      : isDemoPersona && initialSubmissionState === 'supplement_required'
      ? heroSuppScenario.requests
      : [];

  const [supplementScenarioId, setSupplementScenarioId] =
    useState<SupplementDemoStateId>('hero_evidence_only');
  const [supplementRequests, setSupplementRequests] = useState<SupplementRequest[]>(
    incomingRequests
  );
  const [activeSupplementRequestId, setActiveSupplementRequestId] = useState<string | null>(
    incomingRequests.find((r) => r.status === 'active')?.id || null
  );
  const [localChanges, setSupplementChangesMap] = useState<
    Record<string, SupplementChangeRecord>
  >(
    isDemoPersona &&
      (!initialData?.supplementRequests ||
        initialData.supplementRequests.length === 0) &&
      initialSubmissionState === 'supplement_required'
      ? heroSuppScenario.initialChanges || {}
      : {}
  );
  const supplementChangesMap = useMemo(
    () => restoreDraftFiles(application, supplementRequests, localChanges),
    [application, supplementRequests, localChanges]
  );
  const [isSupplementWindowClosed, setIsSupplementWindowClosed] = useState(false);
  const [isSupplementConfirmOpen, setIsSupplementConfirmOpen] = useState(false);
  const [isSupplementSubmitting, setIsSupplementSubmitting] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    if (Array.isArray(initialData?.supplementRequests) &&
      (isBackendMode() || initialData.supplementRequests.length > 0)) {
      setSupplementRequests(initialData.supplementRequests);
      setActiveSupplementRequestId((prev) =>
        prev && initialData.supplementRequests!.some((r) => r.id === prev && r.status === 'active')
          ? prev
          : initialData.supplementRequests!.find((r) => r.status === 'active')?.id || null
      );
    }
  }, [initialData?.supplementRequests]);

  const activeSupplementRequest = useMemo(() => {
    if (!supplementRequests.length) return null;
    return (
      supplementRequests.find((r) => r.id === activeSupplementRequestId) ||
      supplementRequests.find((r) => r.status === 'active') ||
      supplementRequests[0]
    );
  }, [supplementRequests, activeSupplementRequestId]);

  const requestForDeclaration = (reqId: string, declId: string) => {
    if (submissionState !== 'supplement_required') return;
    const criterion = application?.criteria.find((c) =>
      c.requirements?.some((r) => r.id === reqId) ||
      c.groups?.some((g) => g.requirements.some((r) => r.id === reqId))
    );
    if (criterion) return findSupplementRequest(supplementRequests, criterion.id, reqId, declId);
  };

  const recordSupplementDeclarationEdit = (
    reqId: string,
    existingDeclId: string,
    value: string,
    detail?: string
  ) => {
    const request = requestForDeclaration(reqId, existingDeclId);
    if (!request) return;
    setSupplementChangesMap((prev) => {
      const existingRecord = prev[request.id] || {
        requestId: request.id,
        criterionId: request.criterionId,
        requirementId: reqId,
        declarationId: existingDeclId,
        addedEvidenceFiles: [],
      };
      return {
        ...prev,
        [request.id]: {
          ...existingRecord,
          isDeclarationEdited: true,
          editedDeclarationTitle: value,
          editedDetail: detail,
        },
      };
    });
  };

  const recordSupplementEvidenceAdded = (
    reqId: string,
    declId: string,
    taggedFiles: ApplicationEvidence[]
  ) => {
    const request = requestForDeclaration(reqId, declId);
    if (!request) return;
    setSupplementChangesMap((prev) => {
      const existingRecord = prev[request.id] || {
        requestId: request.id,
        criterionId: request.criterionId,
        requirementId: reqId,
        declarationId: declId,
        addedEvidenceFiles: [],
      };
      const newItems = taggedFiles.map((f) => ({
        id: f.id,
        name: f.name,
        size: f.size,
        fileType: f.fileType,
        uploadedAt: f.uploadedAt,
      }));
      return {
        ...prev,
        [request.id]: {
          ...existingRecord,
          addedEvidenceFiles: [...existingRecord.addedEvidenceFiles, ...newItems],
        },
      };
    });
  };

  const recordSupplementEvidenceRemoved = (reqId: string, declId: string, fileId: string) => {
    const request = requestForDeclaration(reqId, declId);
    if (!request) return;
    setSupplementChangesMap((prev) => {
      const rec = prev[request.id];
      if (!rec) return prev;
      return {
        ...prev,
        [request.id]: {
          ...rec,
          addedEvidenceFiles: rec.addedEvidenceFiles.filter(
            (f) => f.id !== fileId
          ),
        },
      };
    });
  };

  const recordSupplementExplanation = (
    requestId: string,
    explanation: string
  ) => {
    setSupplementChangesMap((prev) => {
      const existingRecord = prev[requestId] || {
        requestId,
        criterionId: activeSupplementRequest?.criterionId || '',
        requirementId: activeSupplementRequest?.requirementId || '',
        declarationId: activeSupplementRequest?.declarationId || '',
        addedEvidenceFiles: [],
      };
      return {
        ...prev,
        [requestId]: {
          ...existingRecord,
          explanationNote: explanation,
        },
      };
    });
  };

  const handleApplySupplementScenario = (config: SupplementScenarioConfig) => {
    setSupplementScenarioId(config.id);
    setIsSupplementSubmitting(false);
    setSubmissionState(config.submissionState);
    setSupplementRequests(config.requests);
    setActiveSupplementRequestId(config.requests[0]?.id || null);
    setSupplementChangesMap(config.initialChanges || {});
    setIsSupplementWindowClosed(!!config.isWindowClosed);
    setApplication(buildApplicationForSupplementScenario(config));
    setActivities(
      config.submissionState === 'supplement_sent'
        ? SUPPLEMENT_SENT_ACTIVITIES
        : SUPPLEMENT_REQUIRED_ACTIVITIES
    );

    const firstReq = config.requests[0];
    if (firstReq) {
      setExpandedCriteria({
        ethics: firstReq.criterionId === 'ethics',
        academic: firstReq.criterionId === 'academic',
        physical: firstReq.criterionId === 'physical',
        volunteer: firstReq.criterionId === 'volunteer',
        integration: firstReq.criterionId === 'integration',
      });
      setExpandedRowId(firstReq.requirementId || null);
    }
  };

  const handleConfirmSendSupplement = async (requestId?: string, explanationNote?: string) => {
    if (sending.current) return;
    const targetReq = supplementRequests.find((r) => r.id === requestId);
    if (targetReq?.status !== 'active') {
      setSubmissionError('Yêu cầu này không còn mở. Vui lòng tải lại hồ sơ.');
      return;
    }
    if (isSupplementWindowClosed || (isBackendMode() && isSupplementDeadlinePassed(targetReq))) {
      setSubmissionError('Đã hết hạn gửi bổ sung. Vui lòng liên hệ cán bộ để kiểm tra thời hạn.');
      return;
    }

    const changeRec = supplementChangesMap[targetReq.id];
    const finalExplanation = explanationNote ?? changeRec?.explanationNote;

    // Only demo mode synthesizes a completed request. Production uses the server response.
    const updatedRequests = isBackendMode() ? supplementRequests : supplementRequests.map((r) =>
      r.id === targetReq.id
        ? {
            ...r,
            status: 'completed' as const,
            studentExplanation: finalExplanation || r.studentExplanation,
          }
        : r
    );
    const allCompleted = !updatedRequests.some((r) => r.status === 'active');

    const buildUpdatedApp = (prevApp: StudentApplicationData): StudentApplicationData => {
      const nextCriteria = prevApp.criteria.map((c) => {
        if (c.id !== targetReq.criterionId) return c;
        const updateReqs = (reqs: typeof c.requirements) =>
          reqs.map((r) => {
            const isTargetReq =
              !targetReq.requirementId ||
              isMatchingRequirementId(targetReq.requirementId, r.id) ||
              (targetReq.declarationId &&
                r.declarations.some((d) =>
                  isMatchingDeclarationId(targetReq.declarationId, d.id)
                ));
            if (!isTargetReq) return r;
            const updatedDecls = r.declarations.map((d) => {
              if (
                targetReq.declarationId &&
                !isMatchingDeclarationId(targetReq.declarationId, d.id)
              )
                return d;
              const existingFiles = d.evidenceFiles || [];
              const existingIds = new Set(existingFiles.map((ef) => ef.id || ef.name));
              const newFiles = (changeRec?.addedEvidenceFiles || [])
                .filter((f) => !existingIds.has(f.id || f.name))
                .map((f) => ({
                  id: f.id,
                  name: f.name,
                  size: f.size,
                  fileType: f.fileType,
                  uploadedAt: f.uploadedAt,
                  status: 'declared' as const,
                  isNewlyAddedSupplement: true,
                }));
              return {
                ...d,
                value: changeRec?.isDeclarationEdited && changeRec.editedDeclarationTitle
                  ? changeRec.editedDeclarationTitle
                  : d.value,
                detail: changeRec?.isDeclarationEdited && changeRec.editedDetail
                  ? changeRec.editedDetail
                  : d.detail,
                evidenceFiles: [...existingFiles, ...newFiles],
              };
            });
            return {
              ...r,
              declarations: updatedDecls,
              reviewStatus: 'Đã bổ sung — Chờ xét lại',
            };
          });
        return {
          ...c,
          requirements: updateReqs(c.requirements),
          groups: c.groups.map((g) => ({ ...g, requirements: updateReqs(g.requirements) })),
        };
      });

      return {
        ...prevApp,
        status: allCompleted ? 'supplement_sent' : prevApp.status,
        supplementRequests: updatedRequests,
        criteria: nextCriteria,
      };
    };

    sending.current = true;
    setIsSupplementSubmitting(true);
    setSubmissionError(null);
    let confirmed: StudentApplicationData | void;
    try {
      const outgoing = isBackendMode() || !application ? application : buildUpdatedApp(application);
      confirmed = await onSupplementBusinessResolved?.(outgoing, finalExplanation, targetReq.id, allCompleted);
      if (isBackendMode() && !confirmed) throw new Error('Chưa nhận được xác nhận từ máy chủ.');
    } catch (error) {
      setSubmissionError(submissionErrorMessage(error));
      return;
    } finally {
      sending.current = false;
      setIsSupplementSubmitting(false);
    }

    setIsSupplementConfirmOpen(false);
    const requests: SupplementRequest[] = confirmed ? confirmed.supplementRequests! : updatedRequests;
    setSupplementRequests(requests);
    setApplication(confirmed || buildUpdatedApp);
    const remainingActive = requests.filter((r) => r.status === 'active');
    if (remainingActive.length === 0) {
      setActivities(SUPPLEMENT_SENT_ACTIVITIES);
      setSubmissionState('supplement_sent');
      setActiveSupplementRequestId(null);
      showToast(
        'Đã gửi toàn bộ thông tin bổ sung thành công. Hồ sơ đang chờ cán bộ xét lại.',
        4000
      );
    } else {
      setSubmissionState('supplement_required');
      const nextActive = remainingActive[0];
      setActiveSupplementRequestId(nextActive.id);
      setExpandedCriteria((prev) => ({
        ...prev,
        [nextActive.criterionId]: true,
      }));
      setExpandedRowId(nextActive.requirementId || null);
      setHighlightedRequirementId(nextActive.requirementId || null);
      showToast(
        `Đã gửi bổ sung cho mục này. Còn ${remainingActive.length} nội dung cần bổ sung tiếp.`,
        4000
      );
    }
  };

  const handleViewSupplementRequest = (requestId?: string) => {
    const req =
      supplementRequests.find((r) => r.id === requestId) || activeSupplementRequest;
    const targetCritId = req?.criterionId || 'volunteer';
    const targetReqId = req?.requirementId || 'volunteer-activities';
    const targetDeclId = req?.declarationId;

    setExpandedCriteria((prev) => ({ ...prev, [targetCritId]: true }));
    setExpandedRowId(targetReqId);
    setHighlightedRequirementId(targetReqId);
    setTimeout(() => {
      const declEl = targetDeclId
        ? document.getElementById(`decl-item-${targetDeclId}`)
        : null;
      const reqEl = document.getElementById(`req-row-${targetReqId}`);
      if (declEl) {
        declEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (reqEl) {
        reqEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      document
        .getElementById('supplement-request-heading')
        ?.focus({ preventScroll: true });
    }, 100);
  };

  return {
    heroSuppScenario,
    supplementScenarioId,
    setSupplementScenarioId,
    supplementRequests,
    setSupplementRequests,
    activeSupplementRequestId,
    setActiveSupplementRequestId,
    supplementChangesMap,
    setSupplementChangesMap,
    isSupplementWindowClosed,
    setIsSupplementWindowClosed,
    isSupplementConfirmOpen,
    setIsSupplementConfirmOpen,
    isSupplementSubmitting,
    activeSupplementRequest,
    recordSupplementDeclarationEdit,
    recordSupplementEvidenceAdded,
    recordSupplementEvidenceRemoved,
    recordSupplementExplanation,
    handleApplySupplementScenario,
    handleConfirmSendSupplement,
    handleViewSupplementRequest,
  };
}
