import type { StaffApplicationRecord } from './types';

export function getCityAttentionApplications(
  applications: StaffApplicationRecord[]
): StaffApplicationRecord[] | null {
  // An unavailable batch index must not be presented as an empty or partial queue.
  if (applications.some((app) => app.officialSchoolForwarding === null)) return null;

  return applications.filter((app) => {
    const batch = app.officialSchoolForwarding;
    if (
      app.currentReviewStage !== 'CITY' ||
      !batch?.batchId || !batch.unitId || !batch.submittedAt ||
      app.finalResultSummary?.outcome || app.finalResultSummary?.isPublished
    ) return false;

    switch (app.workflowStatus) {
      case 'unassigned':
      case 'assigned_not_started':
      case 'supplement_returned':
      case 'needs_recheck':
        return true;
      case 'under_review':
      case 'supplement_requested':
        return app.isAging === true;
      default:
        return false;
    }
  });
}
