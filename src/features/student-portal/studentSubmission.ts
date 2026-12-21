import type { StudentApplicationData } from '../../entities/application/studentApplicationTypes';
import { apiRequest, BackendApiError } from '../../shared/api/httpClient';

type ServerApplication = StudentApplicationData & {
  pendingRevision?: Pick<StudentApplicationData, 'criteria' | 'otherAchievements'>;
};

const unconfirmed = 'Máy chủ chưa xác nhận đã nhận hồ sơ. Vui lòng kiểm tra lại và thử gửi lại.';

export function submissionErrorMessage(error: unknown): string {
  if (error instanceof BackendApiError) {
    if (error.code === 'SUPPLEMENT_WINDOW_CLOSED') {
      return 'Đã hết hạn gửi bổ sung. Vui lòng liên hệ cán bộ để kiểm tra thời hạn.';
    }
    if (error.code === 'SUBMISSION_STATE_CHANGED') {
      return 'Trạng thái hồ sơ đã thay đổi nên chưa thể nộp lại. Vui lòng kiểm tra yêu cầu bổ sung của cán bộ.';
    }
    if (error.status >= 400 && error.status < 500) return error.message;
  }
  return unconfirmed;
}

export async function submitApplication(application: StudentApplicationData) {
  const { applicationId } = application;
  const result = await apiRequest<{ success: boolean; data: StudentApplicationData }>(
    `/api/v2/portal/individual/applications/${encodeURIComponent(applicationId)}/submit`,
    { method: 'POST', body: { application } }
  );
  if (!result?.success || result.data?.applicationId !== applicationId || result.data.status !== 'under_review') {
    throw new Error(unconfirmed);
  }
  return result.data;
}

export async function submitSupplement(
  updatedApplication: StudentApplicationData,
  requestId: string | undefined,
  explanation: string
): Promise<StudentApplicationData> {
  const applicationId = updatedApplication?.applicationId;
  if (!applicationId || !requestId) throw new Error(unconfirmed);
  const result = await apiRequest<{
    success: boolean;
    application: ServerApplication;
    confirmedRequestId: string;
  }>(
    `/api/v2/portal/individual/applications/${encodeURIComponent(applicationId)}/supplement`,
    { method: 'POST', body: { requestId, explanation, updatedApplication } }
  );
  const application = result?.application;
  const target = application?.supplementRequests?.find((r) => r.id === requestId);
  if (!result?.success || result.confirmedRequestId !== requestId ||
      application?.applicationId !== applicationId || !Array.isArray(application.criteria) ||
      target?.status !== 'completed' || target.staffStatus !== 'student_returned') {
    throw new Error(unconfirmed);
  }

  // As in student-view, keep unrelated changes available to the owner as drafts.
  const { pendingRevision, ...submitted } = application;
  return pendingRevision ? { ...submitted, ...pendingRevision } : submitted;
}
