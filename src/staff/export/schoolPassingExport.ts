import { normalizeAcademicYearCode } from '@5tot/contracts';
import type { StaffApplicationRecord, StaffUser } from '../types';
import type { ApplicationReviewWorkspaceState } from '../reviewTypes';
import { SCHOOL_PRELIMINARY_STATUS_META } from '../schoolReviewTypes';
import {
  getApplicationCriteriaSummary,
  isApplicationInSchoolScope,
  resolveSchoolPreliminaryStatus,
} from '../schoolSelectors';
import { generateXlsxBinary } from './exportGenerators';
import { REPORT_COLUMNS_CATALOG } from './exportTypes';

type SchoolExportApplication = StaffApplicationRecord & {
  workspaceState?: ApplicationReviewWorkspaceState;
};

const columns = [
  REPORT_COLUMNS_CATALOG.stt,
  REPORT_COLUMNS_CATALOG.studentName,
  REPORT_COLUMNS_CATALOG.studentCode,
  REPORT_COLUMNS_CATALOG.institutionName,
  REPORT_COLUMNS_CATALOG.applicationId,
  { ...REPORT_COLUMNS_CATALOG.reviewProgressLabel, label: 'Kết quả 05 tiêu chí' },
  { ...REPORT_COLUMNS_CATALOG.workflowStatusLabel, label: 'Trạng thái sơ tuyển' },
];

export function buildSchoolPassingExport({
  applications,
  officer,
  unitName,
  schoolYear,
  now = new Date(),
}: {
  applications: SchoolExportApplication[];
  officer: StaffUser;
  unitName: string;
  schoolYear: string;
  now?: Date;
}): { bytes: Uint8Array; count: number; filename: string } | null {
  const year = normalizeAcademicYearCode(schoolYear);
  if (!year) return null;

  const rows = applications.flatMap((application) => {
    if (!isApplicationInSchoolScope(officer, application) ||
      normalizeAcademicYearCode(application.schoolYear) !== year) {
      return [];
    }

    const status = resolveSchoolPreliminaryStatus(application);
    const hasTransferred =
      status === 'forwarded_to_city' ||
      application.schoolReviewSummary?.isForwardedToCity ||
      application.currentReviewStage === 'CITY' ||
      application.currentReviewStage === 'COMPLETED';
    const supplementStatus = application.supplementSummary?.activeStatus;
    if (!hasTransferred &&
      (status === 'supplement_requested' || status === 'supplement_returned' ||
        supplementStatus === 'waiting_student' || supplementStatus === 'student_returned')) {
      return [];
    }

    const recordedCriteria = hasTransferred
      ? application.schoolReviewSummary?.criteriaReviewSnapshot
      : application.criteriaReview;
    const workspace = !hasTransferred && application.workspaceState?.reviewStage === 'SCHOOL'
      ? application.workspaceState
      : undefined;
    const summary = getApplicationCriteriaSummary(
      { ...application, criteriaReview: Array.isArray(recordedCriteria) ? recordedCriteria : [] },
      workspace,
      { requireRecordedCriteria: true }
    );
    if (!summary.allPassed) return [];

    return [{
      studentName: application.student.fullName,
      studentCode: application.student.studentCode,
      institutionName: application.institution.officialName,
      applicationId: application.applicationId,
      reviewProgressLabel: 'Đạt 5/5',
      workflowStatusLabel: SCHOOL_PRELIMINARY_STATUS_META[status]?.label || 'Chưa xác định',
    }];
  });
  if (rows.length === 0) return null;

  return {
    bytes: generateXlsxBinary({
      report: { label: 'Danh sách sinh viên đạt 5/5 tiêu chí sơ tuyển cấp Trường' },
      columns,
      rows,
      scopeLabel: unitName,
      filterSummaryLabel: 'Đạt đủ 05 tiêu chí theo kết quả sơ tuyển đã lưu',
      exporter: officer,
      exportedAt: now.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
      schoolYear: year,
    }),
    count: rows.length,
    filename: `SV5T_Dat5of5_${officer.schoolReviewUnitId || 'cap-truong'}_${year}.xlsx`,
  };
}
