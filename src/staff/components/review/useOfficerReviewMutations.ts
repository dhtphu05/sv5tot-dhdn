import { isMatchingDeclarationId, isMatchingRequirementId } from '../../../components/supplement/supplementHelpers';
import { parseFlexibleDateTime } from '../../../utils/dateUtils';
import { apiRequest } from '../../../shared/api/httpClient';
import { isBackendMode } from '../../../shared/config/executionMode';
/**
 * 5TOT ĐHĐN — Officer Review Mutations Hook
 * Extracted mutation handlers for OfficerReviewWorkspace:
 * - Start review session
 * - Update scope status
 * - Update evidence status & notes
 * - Save internal notes & consideration reasons
 * - Send supplement requests
 * - Continue review after supplement
 * - Complete criterion & complete application
 */

import { useCallback, useRef } from 'react';
import { isReturnedSchoolSupplement, isWaitingSchoolSupplement } from '../../reviewSelectors';
import { CriterionDefinition } from '../../../tokens';
import { StaffApplicationRecord, StaffUser } from '../../types';
import { ReviewStage } from '../../schoolReviewTypes';
import {
  ApplicationReviewWorkspaceState,
  SelectedReviewScope,
  StaffEvidenceReviewRecord,
  StaffEvidenceReviewStatus,
  StaffItemReviewStatus,
  CriterionConclusionOutcome,
} from '../../reviewTypes';
import {
  StudentApplicationData,
} from '../../../demo/fixtures/studentApplication';
import { SupplementRequestFormPayload } from './SupplementRequestFormModal';
import {
  buildStartReviewMutation,
  buildUpdateScopeStatusMutation,
  buildUpdateEvidenceStatusMutation,
  buildSaveInternalNoteMutation,
  buildSaveConsiderationReasonMutation,
  buildSendSupplementMutation,
  buildContinueAfterSupplementMutation,
  buildCompleteCriterionMutation,
  buildCompleteApplicationMutation,
  buildRecordCriterionConclusionMutation,
  buildRevokeCriterionConclusionMutation,
  buildReopenApplicationReviewMutation,
} from '../../../entities/review/officerReviewMutators';

export interface UseOfficerReviewMutationsProps {
  currentUser: StaffUser;
  applicationRecord: StaffApplicationRecord | null | undefined;
  workspaceState: ApplicationReviewWorkspaceState;
  studentApp: StudentApplicationData;
  activeCriterionId: CriterionDefinition['id'];
  selectedScope: SelectedReviewScope;
  effectiveCanMutate: boolean;
  effectiveStage: ReviewStage;
  isSchoolStage: boolean;
  schoolReviewUnitName?: string;
  isCompletionAllowed: boolean;
  onMutateWorkspaceState: (
    updater: (
      prevWorkspace: ApplicationReviewWorkspaceState,
      prevStudentApp: StudentApplicationData
    ) => any,
    onPersisted?: (saved: boolean) => void
  ) => void;
  showToast: (msg: string) => void;
}

export function useOfficerReviewMutations({
  currentUser,
  applicationRecord,
  workspaceState,
  studentApp,
  activeCriterionId,
  selectedScope,
  effectiveCanMutate,
  effectiveStage,
  isSchoolStage,
  schoolReviewUnitName,
  isCompletionAllowed,
  onMutateWorkspaceState,
  showToast,
}: UseOfficerReviewMutationsProps) {
  const handleStartReview = useCallback(() => {
    onMutateWorkspaceState((prevWs, prevStudentApp) =>
      buildStartReviewMutation(
        prevWs,
        prevStudentApp,
        currentUser,
        isSchoolStage
      )
    );
    showToast(
      isSchoolStage
        ? 'Đã bắt đầu phiên xét sơ tuyển. Các thao tác đánh giá chuyên môn cấp Trường đã sẵn sàng.'
        : 'Đã bắt đầu phiên xét hồ sơ. Các thao tác đánh giá chuyên môn đã sẵn sàng.'
    );
  }, [currentUser, isSchoolStage, onMutateWorkspaceState, showToast]);

  const latest = useRef({ workspaceState, effectiveCanMutate, onMutateWorkspaceState });
  latest.current = { workspaceState, effectiveCanMutate, onMutateWorkspaceState };
  const handleUpdateScopeStatus = useCallback(
    async (scope: SelectedReviewScope, nextStatus: StaffItemReviewStatus) => {
      if (!effectiveCanMutate) return;

      const targetAppId = applicationRecord?.applicationId || studentApp.applicationId;
      if (isSchoolStage && isBackendMode() && (!targetAppId || targetAppId !== workspaceState.applicationId ||
          (workspaceState.reviewStage && workspaceState.reviewStage !== 'SCHOOL'))) {
        showToast('Hồ sơ đang mở đã thay đổi. Vui lòng tải lại hồ sơ.');
        return;
      }
      if (targetAppId && (nextStatus === 'suitable' || nextStatus === 'unsuitable')) {
        const matches = (workspaceState.supplementRequests || []).filter((r) => {
          if (isSchoolStage) return isBackendMode() && isReturnedSchoolSupplement(workspaceState, r, scope);
          const isTarget =
            isMatchingDeclarationId(r.declarationId, scope.declarationId) ||
            (!scope.declarationId &&
              (isMatchingRequirementId(r.requirementId, scope.requirementId) ||
                r.criterionId === scope.criterionId));
          return (
            isTarget &&
            (r.status === 'active' ||
              r.staffStatus === 'waiting_student' ||
              r.staffStatus === 'student_returned' ||
              (r.status as string) === 'responded')
          );
        });
        const status = nextStatus === 'suitable' ? 'RESOLVED_SATISFIED' : 'RESOLVED_UNSATISFIED';
        const resolutionNote = nextStatus === 'suitable'
          ? 'Cán bộ đã thẩm định bổ sung đạt yêu cầu.'
          : 'Cán bộ thẩm định bổ sung chưa đạt.';
        for (const id of new Set(matches.map(r => r.id))) {
          const pending = apiRequest<{ data: { supplement: { id: string; status: string } } }>(
            `/api/v2/school-reviews/${encodeURIComponent(targetAppId)}/supplements/${encodeURIComponent(id)}/resolve`,
            { method: 'PUT', body: { status, resolutionNote } }
          );
          if (!isSchoolStage) {
            void pending.catch(err => console.warn('Backend resolve supplement notice:', err));
            continue;
          }
          try {
            const saved = (await pending)?.data?.supplement;
            // A verified legacy ID can resolve to the server's original request ID.
            if (saved?.status !== status || !saved.id || (saved.id !== id && !/^sup-req-\d{13}$/.test(id))) {
              throw new Error('Máy chủ chưa xác nhận kết quả xét bổ sung. Vui lòng tải lại hồ sơ.');
            }
          } catch (error) {
            showToast(error instanceof Error ? error.message : 'Không thể lưu kết quả xét bổ sung.');
            return;
          }
          if (!latest.current.effectiveCanMutate || latest.current.workspaceState.applicationId !== targetAppId) return;
        }
      }
      latest.current.onMutateWorkspaceState(
        (prevWs) => buildUpdateScopeStatusMutation(
          prevWs, scope, nextStatus, currentUser, applicationRecord?.workflowStatus
        ),
        (saved) => {
          if (isSchoolStage && !saved) showToast('Máy chủ chưa lưu kết quả xét. Vui lòng tải lại hồ sơ.');
        }
      );
    },
    [
      effectiveCanMutate,
      workspaceState,
      showToast,
      currentUser,
      applicationRecord,
      studentApp.applicationId,
      isSchoolStage,
    ]
  );

  const handleRevokeSupplement = useCallback(
    async (scope: SelectedReviewScope, requestId: string) => {
      if (!effectiveCanMutate) throw new Error('Bạn không có quyền thu hồi yêu cầu này.');
      if (!isSchoolStage || !isBackendMode()) {
        handleUpdateScopeStatus(scope, 'not_reviewed');
      } else {
        const appId = applicationRecord?.applicationId || studentApp.applicationId;
        if (!appId || !requestId) throw new Error('Thiếu mã hồ sơ hoặc mã yêu cầu bổ sung.');
        const result = await apiRequest<{
          data: { supplement: { id: string; status: string; cancelledIds?: string[] } };
        }>(
          `/api/v2/school-reviews/${encodeURIComponent(appId)}/supplements/${encodeURIComponent(requestId)}/resolve`,
          { method: 'PUT', body: { status: 'CANCELLED' } }
        );
        const supplement = result?.data?.supplement;
        const cancelledIds = supplement?.cancelledIds ?? [supplement?.id];
        if (supplement?.status !== 'CANCELLED' || !cancelledIds.includes(requestId)) {
          throw new Error('Máy chủ chưa xác nhận thu hồi yêu cầu này.');
        }

        const { data } = await apiRequest<{
          data: {
            record: StaffApplicationRecord;
            workspaceState: ApplicationReviewWorkspaceState;
            studentApplication: StudentApplicationData;
          };
        }>(`/api/v2/portal/individual/applications/${encodeURIComponent(appId)}/review-workspace`);
        if (
          data?.record?.applicationId !== appId ||
          data.workspaceState?.applicationId !== appId ||
          data.studentApplication?.applicationId !== appId ||
          cancelledIds.some(id =>
            data.workspaceState.supplementRequests?.find(r => r.id === id)?.staffStatus !== 'closed'
          )
        ) {
          throw new Error('Dữ liệu sau khi thu hồi chưa đồng bộ. Vui lòng tải lại hồ sơ.');
        }
        onMutateWorkspaceState(() => ({
          nextWorkspace: data.workspaceState,
          nextStudentApp: data.studentApplication,
          savedSchoolRecord: data.record,
        }));
      }
      showToast('Đã thu hồi yêu cầu bổ sung cho mục này.');
    },
    [
      effectiveCanMutate, isSchoolStage, handleUpdateScopeStatus, applicationRecord,
      studentApp.applicationId, onMutateWorkspaceState, showToast,
    ]
  );

  const handleUpdateEvidenceStatus = useCallback(
    (
      evidenceId: string,
      nextStatus: StaffEvidenceReviewStatus,
      noteText?: string,
      unsuitableReason?: string,
      considerationReason?: string
    ) => {
      if (!effectiveCanMutate) return;
      onMutateWorkspaceState((prevWs) =>
        buildUpdateEvidenceStatusMutation(
          prevWs,
          evidenceId,
          nextStatus,
          activeCriterionId,
          selectedScope,
          currentUser,
          applicationRecord?.workflowStatus,
          noteText,
          unsuitableReason,
          considerationReason
        )
      );
      showToast('Đã lưu kết quả kiểm tra cho minh chứng này.');
    },
    [
      effectiveCanMutate,
      onMutateWorkspaceState,
      activeCriterionId,
      selectedScope,
      currentUser,
      applicationRecord?.workflowStatus,
      showToast,
    ]
  );

  const handleSaveEvidenceNote = useCallback(
    (evidenceId: string, noteText: string) => {
      if (!effectiveCanMutate) return;
      onMutateWorkspaceState((prevWs) => {
        const existing = prevWs.evidenceRecords?.[evidenceId];
        const nextEvidenceRecord: StaffEvidenceReviewRecord = {
          evidenceId,
          applicationId: prevWs.applicationId,
          criterionId: activeCriterionId,
          requirementId: selectedScope.requirementId,
          declarationId: selectedScope.declarationId,
          reviewerId: currentUser.id,
          reviewerName: currentUser.fullName,
          status: existing?.status || 'viewed',
          internalNote: noteText,
          unsuitableReason: existing?.unsuitableReason,
          considerationReason: existing?.considerationReason,
          reviewedAt: '17/10/2026 · 15:15',
        };
        return {
          nextWorkspace: {
            ...prevWs,
            evidenceRecords: {
              ...(prevWs.evidenceRecords || {}),
              [evidenceId]: nextEvidenceRecord,
            },
          },
        };
      });
    },
    [
      effectiveCanMutate,
      onMutateWorkspaceState,
      activeCriterionId,
      selectedScope,
      currentUser,
    ]
  );

  const handleSaveInternalNote = useCallback(
    (scope: SelectedReviewScope, noteText: string): boolean => {
      if (!effectiveCanMutate) return false;
      onMutateWorkspaceState((prevWs) =>
        buildSaveInternalNoteMutation(
          prevWs,
          scope,
          noteText,
          currentUser,
          applicationRecord?.workflowStatus
        )
      );
      return true;
    },
    [effectiveCanMutate, onMutateWorkspaceState, currentUser, applicationRecord]
  );

  const handleSaveConsiderationReason = useCallback(
    (scope: SelectedReviewScope, reasonText: string) => {
      if (!effectiveCanMutate) return;
      onMutateWorkspaceState((prevWs) =>
        buildSaveConsiderationReasonMutation(
          prevWs,
          scope,
          reasonText,
          currentUser
        )
      );
      showToast(
        'Đã ghi nhận nội dung Cần xem xét thêm để trình Quản lý / Hội đồng.'
      );
    },
    [effectiveCanMutate, onMutateWorkspaceState, currentUser, showToast]
  );

  const handleConfirmSendSupplement = useCallback(
    async (payload: SupplementRequestFormPayload): Promise<boolean> => {
      if (!effectiveCanMutate) return false;

      // Authoritative Wire to Backend V2 School Reviews API
      const targetAppId = applicationRecord?.applicationId || studentApp.applicationId;

      let createdSupplementId: string | undefined = undefined;

      if (targetAppId) {
        let parsedDeadline: string | undefined = undefined;
        if (payload.requestedDueDate) {
          const d = parseFlexibleDateTime(payload.requestedDueDate);
          if (d) {
            parsedDeadline = d.toISOString();
          }
        }

        const ACTION_LABELS: Record<string, string> = {
          addEvidence: 'Bổ sung minh chứng mới',
          editDeclaration: 'Chỉnh sửa thông tin kê khai',
          replaceEvidence: 'Thay thế minh chứng hiện tại',
          addDeclaration: 'Kê khai thêm thông tin / hoạt động mới',
          explanation: 'Giải trình / xác nhận nội dung',
        };
        const friendlyActions = Array.isArray(payload.allowedActions)
          ? payload.allowedActions.map((a) => ACTION_LABELS[a] || a).join(', ')
          : 'Bổ sung minh chứng mới';

        const supplementPayload = {
          criterionOrReqCode: payload.scope.requirementId || payload.scope.criterionId,
          scopeType: payload.scope.declarationId ? 'DECLARATION_ITEM' : 'CRITERION_OR_REQUIREMENT',
          targetDeclarationId: payload.scope.declarationId || undefined,
          criterionName: payload.criterionName,
          requirementTitle: payload.requirementTitle,
          declarationTitle: payload.declarationTitle,
          requestReason: payload.message,
          requiredAction: friendlyActions,
          allowedActions: payload.allowedActions || ['addEvidence'],
          deadlineAt: parsedDeadline,
        };

        try {
          const result = await apiRequest<{ data: { supplement: { id: string } } }>(
            `/api/v2/school-reviews/${encodeURIComponent(targetAppId)}/supplements`,
            {
              method: 'POST',
              body: supplementPayload,
            }
          );
          if (!result?.data?.supplement?.id) {
            throw new Error('Máy chủ chưa trả về mã yêu cầu bổ sung.');
          }
          createdSupplementId = result.data.supplement.id;
        } catch (err: any) {
          const msg = err?.message || 'Lỗi gửi yêu cầu bổ sung đến máy chủ.';
          console.error('Backend V2 School Review supplement request notice:', err);
          showToast(`Lỗi gửi yêu cầu bổ sung: ${msg}`);
          throw err;
        }
      }

      onMutateWorkspaceState((prevWs) =>
        buildSendSupplementMutation(
          prevWs,
          payload,
          studentApp,
          currentUser,
          effectiveStage,
          isSchoolStage,
          schoolReviewUnitName,
          createdSupplementId
        )
      );

      showToast(
        'Đã gửi yêu cầu bổ sung và gửi email thông báo qua Resend đến sinh viên!'
      );
      return true;
    },
    [
      effectiveCanMutate,
      studentApp,
      onMutateWorkspaceState,
      currentUser,
      effectiveStage,
      isSchoolStage,
      schoolReviewUnitName,
      showToast,
      applicationRecord,
    ]
  );

  const handleContinueReviewAfterSupplement = useCallback(
    (scope: SelectedReviewScope) => {
      if (!effectiveCanMutate) return;
      onMutateWorkspaceState((prevWs) =>
        buildContinueAfterSupplementMutation(prevWs, scope, currentUser)
      );
      showToast(
        'Đã chuyển nội dung sang trạng thái Đang xét. Vui lòng kiểm tra và nhấn "Hoàn tất xét nội dung" khi hoàn tất.'
      );
    },
    [effectiveCanMutate, onMutateWorkspaceState, currentUser, showToast]
  );

  const canConclude = useCallback((critId: CriterionDefinition['id']) => {
    if (!effectiveCanMutate) return false;
    if (isSchoolStage && workspaceState.supplementRequests?.some(r =>
      r.criterionId === critId && isWaitingSchoolSupplement(workspaceState, r))) {
      showToast('Vui lòng chờ sinh viên bổ sung hoặc thu hồi yêu cầu trước khi kết luận tiêu chí.');
      return false;
    }
    return true;
  }, [effectiveCanMutate, isSchoolStage, workspaceState, showToast]);

  const handleCompleteCriterion = useCallback(
    (critId: CriterionDefinition['id']) => {
      if (!canConclude(critId)) return;
      onMutateWorkspaceState((prevWs) =>
        buildCompleteCriterionMutation(prevWs, critId, currentUser)
      );
      showToast(`Đã đánh dấu hoàn tất kiểm tra Tiêu chí ${critId}.`);
    },
    [canConclude, onMutateWorkspaceState, currentUser, showToast]
  );

  const handleConfirmCompleteApplicationReview = useCallback((): boolean => {
    if (!effectiveCanMutate || !isCompletionAllowed) return false;
    const successMessage = isSchoolStage
      ? 'Đã hoàn tất xét sơ tuyển cấp Trường. Hồ sơ đã được cập nhật sang danh sách Chờ đề xuất chuyển cấp ĐHĐN.'
      : 'Đã hoàn tất phần xét hồ sơ. Hồ sơ đã được chuyển sang bước xử lý tiếp theo.';
    onMutateWorkspaceState(
      (prevWs) => buildCompleteApplicationMutation(prevWs, currentUser, isSchoolStage),
      (saved) => {
        showToast(saved ? successMessage : 'Máy chủ chưa lưu kết quả hoàn tất xét duyệt. Vui lòng thử lại.');
      }
    );
    return true;
  }, [
    effectiveCanMutate,
    isCompletionAllowed,
    isSchoolStage,
    onMutateWorkspaceState,
    currentUser,
    showToast,
  ]);

  const handleRecordCriterionConclusion = useCallback(
    (
      critId: CriterionDefinition['id'],
      conclusion: CriterionConclusionOutcome,
      reason?: string
    ) => {
      if (!canConclude(critId)) return;
      const successMessage = conclusion === 'pass'
        ? `Đã ghi nhận kết luận: Đạt tiêu chí ${critId}.`
        : `Đã ghi nhận kết luận: Không đạt tiêu chí ${critId}.`;
      onMutateWorkspaceState(
        (prevWs) => buildRecordCriterionConclusionMutation(prevWs, critId, conclusion, reason, currentUser, effectiveStage),
        (saved) => {
          showToast(saved ? successMessage : 'Máy chủ chưa lưu kết luận tiêu chí. Vui lòng thử lại.');
        }
      );
    },
    [canConclude, onMutateWorkspaceState, currentUser, effectiveStage, showToast]
  );

  const handleRevokeCriterionConclusion = useCallback(
    (critId: CriterionDefinition['id']) => {
      if (!effectiveCanMutate) return;
      onMutateWorkspaceState((prevWs) =>
        buildRevokeCriterionConclusionMutation(
          prevWs,
          critId,
          currentUser,
          effectiveStage
        )
      );
      showToast(`Đã hoàn tác kết luận tiêu chí. Bạn có thể xét lại tiêu chí này.`);
    },
    [effectiveCanMutate, onMutateWorkspaceState, currentUser, effectiveStage, showToast]
  );

  const handleReopenApplicationReview = useCallback(() => {
    if (!effectiveCanMutate) return;
    onMutateWorkspaceState((prevWs) =>
      buildReopenApplicationReviewMutation(prevWs, currentUser, isSchoolStage)
    );
    showToast(
      isSchoolStage
        ? 'Đã hoàn tác chốt xét sơ tuyển. Bạn có thể chỉnh sửa lại đánh giá và kết luận tiêu chí.'
        : 'Đã hoàn tác chốt thẩm định. Bạn có thể chỉnh sửa lại đánh giá và kết luận tiêu chí.'
    );
  }, [effectiveCanMutate, onMutateWorkspaceState, currentUser, isSchoolStage, showToast]);

  return {
    handleStartReview,
    handleUpdateScopeStatus,
    handleRevokeSupplement,
    handleUpdateEvidenceStatus,
    handleSaveEvidenceNote,
    handleSaveInternalNote,
    handleSaveConsiderationReason,
    handleConfirmSendSupplement,
    handleContinueReviewAfterSupplement,
    handleCompleteCriterion,
    handleConfirmCompleteApplicationReview,
    handleRecordCriterionConclusion,
    handleRevokeCriterionConclusion,
    handleReopenApplicationReview,
  };
}
