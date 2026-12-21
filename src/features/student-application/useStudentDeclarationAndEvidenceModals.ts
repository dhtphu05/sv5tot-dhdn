/**
 * 5TOT ĐHĐN — Student Declaration & Evidence Modal / Upload Feature Hook (FSD Features Layer)
 * Manages add/edit declaration modal state, add evidence modal state,
 * inline evidence upload/delete, and evidence confirmation actions.
 */

import React, { useState } from 'react';
import {
  StudentApplicationData,
  ApplicationCriterion,
  ApplicationRequirement,
  ApplicationDeclaration,
  ApplicationEvidence,
  syncEvidenceFilesToPersonalLibrary,
} from '../../demo/fixtures/studentApplication';
import {
  ApplicationSubmissionState,
  PreSubmitAdvisoryItem,
} from '../../components/submission/submissionTypes';
import { RequirementStatus } from '../../tokens';
import {
  syncCriteriaWithUpdate,
  applyConfirmEvidenceToApplication,
  applySaveDeclarationMutation,
  applyAppendEvidenceFilesMutation,
  findCriterionAndRequirementById,
} from '../../entities/application/studentApplicationMutators';
import { saveEvidenceFile } from '../../staff/demoEvidenceStorage';
import { isBackendMode } from '../../shared/config/executionMode';
import { resolveDomainServices } from '../../entities/services';

async function syncSingleDeclarationToBackend(
  nextApp: StudentApplicationData,
  reqId: string,
  targetDeclId?: string
): Promise<StudentApplicationData> {
  if (!isBackendMode()) return nextApp;
  const failed = 'Chưa thể lưu bản nháp. Vui lòng kiểm tra lại kê khai và thử lại.';
  if (!nextApp.applicationId) throw new Error(failed);
  const { criterion, requirement } = findCriterionAndRequirementById(
    nextApp,
    reqId
  );
  if (!criterion || !requirement) throw new Error(failed);
  const decl = targetDeclId
    ? requirement.declarations.find((d) => d.id === targetDeclId)
    : requirement.declarations[requirement.declarations.length - 1];
  if (!decl) throw new Error(failed);
  const saved = await resolveDomainServices()
    .individual.saveDeclaration({
      applicationId: nextApp.applicationId,
      criterionId: criterion.id,
      requirementId: reqId,
      declaration: decl,
      actor: {
        id: nextApp.student?.studentId || 'student',
        name: nextApp.student?.fullName || 'Sinh viên',
        email: nextApp.student?.email,
        role: 'STUDENT',
      },
    });
  if (saved?.applicationId !== nextApp.applicationId) throw new Error(failed);
  return { ...nextApp, draftEvidenceIds: saved.draftEvidenceIds };
}

interface UseStudentDeclarationAndEvidenceModalsParams {
  initialData: StudentApplicationData;
  application: StudentApplicationData;
  setApplication: React.Dispatch<React.SetStateAction<StudentApplicationData>>;
  submissionState: ApplicationSubmissionState;
  activeEvidenceForInspect: ApplicationEvidence | null;
  setActiveEvidenceForInspect: React.Dispatch<
    React.SetStateAction<ApplicationEvidence | null>
  >;
  setEvidenceDetailState: React.Dispatch<
    React.SetStateAction<{
      isOpen: boolean;
      evidence: ApplicationEvidence | null;
      allEvidenceList: ApplicationEvidence[];
      criterionId: string;
      criterionName: string;
      requirementId: string;
      requirementTitle: string;
      declarationTitle?: string;
    }>
  >;
  setAdvisories: React.Dispatch<React.SetStateAction<PreSubmitAdvisoryItem[]>>;
  setHighlightedRequirementId: React.Dispatch<React.SetStateAction<string | null>>;
  onEvidenceBusinessResolved?: (fileId: string) => void;
  recordSupplementDeclarationEdit: (
    reqId: string,
    existingDeclId: string,
    value: string,
    detail?: string
  ) => void;
  recordSupplementEvidenceAdded: (
    reqId: string,
    declId: string,
    taggedFiles: ApplicationEvidence[]
  ) => void;
  recordSupplementEvidenceRemoved: (reqId: string, declId: string, fileId: string) => void;
  showToast: (msg: string, durationMs?: number) => void;
  setSubmissionError: (message: string | null) => void;
}

export function useStudentDeclarationAndEvidenceModals({
  initialData,
  application,
  setApplication,
  submissionState,
  activeEvidenceForInspect,
  setActiveEvidenceForInspect,
  setEvidenceDetailState,
  setAdvisories,
  setHighlightedRequirementId,
  onEvidenceBusinessResolved,
  recordSupplementDeclarationEdit,
  recordSupplementEvidenceAdded,
  recordSupplementEvidenceRemoved,
  showToast,
  setSubmissionError,
}: UseStudentDeclarationAndEvidenceModalsParams) {
  const defaultEthicsCriterion =
    initialData.criteria.find((c) => c.id === 'ethics') || null;
  const defaultEthicsReq =
    defaultEthicsCriterion?.requirements.find((r) => r.id === 'ethics-score') ||
    null;

  const [addEditModalState, setAddEditModalState] = useState<{
    isOpen: boolean;
    criterion: ApplicationCriterion | null;
    requirement: ApplicationRequirement | null;
    declaration: ApplicationDeclaration | null;
  }>({
    isOpen: false,
    criterion: defaultEthicsCriterion,
    requirement: defaultEthicsReq,
    declaration: null,
  });

  const [addEvidenceModalState, setAddEvidenceModalState] = useState<{
    isOpen: boolean;
    reqId: string;
    declId: string;
    declTitle: string;
    criterionName?: string;
    reqTitle?: string;
    existingFiles?: ApplicationEvidence[];
  }>({
    isOpen: false,
    reqId: '',
    declId: '',
    declTitle: '',
    existingFiles: [],
  });

  const handleConfirmEvidence = (fileId: string) => {
    setApplication((prev) => applyConfirmEvidenceToApplication(prev, fileId));

    if (activeEvidenceForInspect?.id === fileId) {
      setActiveEvidenceForInspect((prev) =>
        prev ? { ...prev, status: 'ready' } : null
      );
    }

    setEvidenceDetailState((prev) =>
      prev.evidence?.id === fileId
        ? { ...prev, evidence: { ...prev.evidence, status: 'ready' } }
        : prev
    );

    setAdvisories((prev) => prev.filter((a) => a.evidenceFileId !== fileId));
    onEvidenceBusinessResolved?.(fileId);

    showToast('Đã xác nhận thông tin minh chứng thành công');
  };

  const handleOpenAddDeclaration = (reqId: string) => {
    const { criterion, requirement } = findCriterionAndRequirementById(
      application,
      reqId
    );
    if (criterion && requirement) {
      setAddEditModalState({
        isOpen: true,
        criterion,
        requirement,
        declaration: null,
      });
    }
  };

  const handleOpenEditDeclaration = (
    reqId: string,
    decl: ApplicationDeclaration
  ) => {
    const { criterion, requirement } = findCriterionAndRequirementById(
      application,
      reqId
    );
    if (criterion && requirement) {
      setAddEditModalState({
        isOpen: true,
        criterion,
        requirement,
        declaration: decl,
      });
    }
  };

  const handleOpenAddEvidenceModal = (
    reqId: string,
    declId: string,
    declTitle: string
  ) => {
    const { criterion, requirement } = findCriterionAndRequirementById(
      application,
      reqId
    );
    const foundDecl = requirement?.declarations.find((d) => d.id === declId);
    setAddEvidenceModalState({
      isOpen: true,
      reqId,
      declId,
      declTitle,
      criterionName: criterion?.name,
      reqTitle: requirement?.title,
      existingFiles: foundDecl?.evidenceFiles || [],
    });
  };

  const handleSaveDeclarationFromModal = async (
    reqId: string,
    declData: {
      value: string;
      detail?: string;
      date?: string;
      metadata?: Record<string, string>;
    },
    evidenceFiles: ApplicationEvidence[],
    existingDeclId?: string
  ) => {
    const isSupplementActive = submissionState === 'supplement_required';
    const existing = findCriterionAndRequirementById(application, reqId).requirement
      ?.declarations.find(d => d.id === existingDeclId)?.evidenceFiles || [];
    const newlyAdded = evidenceFiles.filter(f => !existing.some(old => old.id === f.id));
    const nextApp = await syncSingleDeclarationToBackend(applySaveDeclarationMutation(
      application, reqId, declData,
      isSupplementActive ? [...existing, ...newlyAdded] : evidenceFiles,
      existingDeclId, isSupplementActive
    ), reqId, existingDeclId);
    setApplication(nextApp);

    if (existingDeclId) {
      recordSupplementDeclarationEdit(
        reqId,
        existingDeclId,
        declData.value,
        declData.detail
      );
      if (isSupplementActive && newlyAdded.length > 0) {
        recordSupplementEvidenceAdded(reqId, existingDeclId, newlyAdded);
      }
      showToast(isSupplementActive ? 'Đã lưu nháp. Hãy bấm “Gửi bổ sung” để gửi cho cán bộ.' : 'Đã lưu thay đổi');
    } else {
      if (isSupplementActive) {
        const decl = findCriterionAndRequirementById(nextApp, reqId).requirement?.declarations.at(-1);
        if (decl) {
          recordSupplementDeclarationEdit(reqId, decl.id, declData.value, declData.detail);
          if (evidenceFiles.length) recordSupplementEvidenceAdded(reqId, decl.id, evidenceFiles);
        }
      }
      setHighlightedRequirementId(reqId);
      setTimeout(() => setHighlightedRequirementId(null), 2500);
      showToast(isSupplementActive ? 'Đã lưu nháp. Hãy bấm “Gửi bổ sung” để gửi cho cán bộ.' : 'Đã thêm kê khai');
    }
  };

  const appendEvidence = async (reqId: string, declId: string, newFiles: ApplicationEvidence[]) => {
    if (!reqId || !declId) throw new Error('Vui lòng mở lại mục cần thêm minh chứng.');

    const isSupplementActive = submissionState === 'supplement_required';
    const taggedFiles = newFiles.map((f) => ({
      ...f,
      isNewlyAddedSupplement: isSupplementActive
        ? true
        : f.isNewlyAddedSupplement,
    }));

    const nextApp = applyAppendEvidenceFilesMutation(
      application, reqId, declId, taggedFiles,
      (isSupplementActive ? 'supplement' : 'ready') as RequirementStatus
    );
    setApplication(await syncSingleDeclarationToBackend(nextApp, reqId, declId));
    recordSupplementEvidenceAdded(reqId, declId, taggedFiles);
    showToast(isSupplementActive
      ? 'Đã lưu minh chứng vào bản nháp. Hãy bấm “Gửi bổ sung” để gửi cho cán bộ.'
      : `Đã thêm ${newFiles.length} minh chứng`);
  };

  const handleSaveEvidenceFromModal = (newFiles: ApplicationEvidence[]) =>
    appendEvidence(addEvidenceModalState.reqId, addEvidenceModalState.declId, newFiles);

  const handleAddEvidence = async (
    reqId: string,
    declId: string,
    files: FileList | File[]
  ) => {
    try {
      const newFiles = await Promise.all(Array.from(files).map(async (file, i): Promise<ApplicationEvidence> => {
        const fileType = file.name.split('.').pop()?.toLowerCase() || 'pdf';
        const size = file.size > 1024 * 1024
          ? `${(file.size / (1024 * 1024)).toFixed(1)} MB`
          : `${Math.max(1, Math.round(file.size / 1024))} KB`;
        const id = `ev-uploaded-${Date.now()}-${i}`;
        await saveEvidenceFile(id, file, file.name, fileType, {
          size, reqId, applicationId: application.applicationId,
          requireConfirmation: isBackendMode(),
        });
        return {
          id, name: file.name, fileType, size,
          uploadedAt: new Date().toLocaleDateString('vi-VN'),
          status: 'ready',
          url: URL.createObjectURL?.(file),
        };
      }));
      await appendEvidence(reqId, declId, newFiles);
      const { criterion, requirement } = findCriterionAndRequirementById(application, reqId);
      const decl = requirement?.declarations.find((d) => d.id === declId);
      syncEvidenceFilesToPersonalLibrary(newFiles, {
        criterionId: criterion?.id || 'academic',
        criterionName: criterion?.name || 'Kho cá nhân',
        title: decl?.value || requirement?.title || 'Minh chứng đính kèm',
      });
    } catch {
      setSubmissionError('Chưa lưu được minh chứng. Vui lòng kiểm tra tệp và thử lại.');
    }
  };

  const handleDeleteEvidence = async (
    reqId: string,
    declId: string,
    fileId: string
  ) => {
    const isSupplement = submissionState === 'supplement_required';
    const target = findCriterionAndRequirementById(application, reqId).requirement
      ?.declarations.find(d => d.id === declId)?.evidenceFiles.find(f => f.id === fileId);
    if (isSupplement && (!target || !application.draftEvidenceIds?.includes(fileId))) {
      throw new Error('Chỉ có thể gỡ tệp thuộc bản nháp bổ sung. Vui lòng tải lại hồ sơ.');
    }
    const detach = (d: ApplicationDeclaration) => d.id !== declId ? d : {
      ...d, evidenceFiles: (d.evidenceFiles || []).filter(f => f.id !== fileId),
    };
    const nextApp = reqId === 'other-achievements-general'
      ? { ...application, otherAchievements: (application.otherAchievements || []).map(detach) }
      : {
          ...application,
          criteria: syncCriteriaWithUpdate(application.criteria, reqId, req => ({
            ...req, declarations: req.declarations.map(detach),
          })),
        };
    try {
      const saved = await syncSingleDeclarationToBackend(nextApp, reqId, declId);
      setApplication(saved);
      setAddEvidenceModalState(prev => prev.reqId === reqId && prev.declId === declId
        ? { ...prev, existingFiles: prev.existingFiles?.filter(f => f.id !== fileId) }
        : prev);
      recordSupplementEvidenceRemoved(reqId, declId, fileId);
    } catch {
      const message = 'Chưa gỡ được tệp khỏi bản nháp. Vui lòng thử lại.';
      if (isSupplement) throw new Error(message);
      setSubmissionError(message);
    }
  };

  return {
    addEditModalState,
    setAddEditModalState,
    addEvidenceModalState,
    setAddEvidenceModalState,
    handleConfirmEvidence,
    handleOpenAddDeclaration,
    handleOpenEditDeclaration,
    handleOpenAddEvidenceModal,
    handleSaveDeclarationFromModal,
    handleSaveEvidenceFromModal,
    handleAddEvidence,
    handleDeleteEvidence,
  };
}
