export function submittedApplication(application?: Record<string, unknown>) {
  if (!application || !('pendingRevision' in application)) return application;
  const { pendingRevision: _pendingRevision, ...submitted } = application;
  return submitted;
}

// Portal snapshots include legacy requests alongside canonical school requests.
// A JSON client cannot forge this association. Hydration rebuilds it from database rows.
export const legacyRequestId = Symbol('legacyRequestId');
type PortalRequest = Record<string, unknown> & { id: string; [legacyRequestId]?: string };

export function hasSeenReturn(row: Record<string, unknown>, seen?: Record<string, unknown>): boolean {
  if (!seen) return false;
  if (Array.isArray(row.responses) && row.responses.length) {
    return row.responses.every(reply => reply?.id && Array.isArray(seen.responses) &&
      seen.responses.some(copy => copy?.id === reply.id && (
        copy.respondedAt === reply.respondedAt || new Date(copy.respondedAt).getTime() === new Date(reply.respondedAt).getTime()
      )));
  }
  return Boolean(row.respondedAt && row.respondedAt === seen.respondedAt &&
    row.studentExplanation === seen.studentExplanation);
}

// Both student returns and staff recalls replace this application's portal snapshot.
const pendingWrites = new Map<string, Promise<void>>();

export async function withSchoolSupplementLock<T>(
  applicationId: string,
  action: () => Promise<T>
): Promise<T> {
  const previous = pendingWrites.get(applicationId) ?? Promise.resolve();
  const writing = previous.then(action);
  const settled = writing.then(() => undefined, () => undefined);
  pendingWrites.set(applicationId, settled);
  try {
    return await writing;
  } finally {
    if (pendingWrites.get(applicationId) === settled) pendingWrites.delete(applicationId);
  }
}

function isPortalRequest(value: unknown): value is PortalRequest {
  return Boolean(value && typeof value === 'object' && 'id' in value &&
    typeof value.id === 'string' && value.id);
}

function lifecycleRank(request: PortalRequest): number {
  if (request.staffStatus === 'closed' || request.resolutionStatus) return 3;
  if (request.staffStatus === 'resumed_review') return 2;
  if (request.staffStatus === 'student_returned' || request.status === 'responded') return 1;
  return request.status === 'completed' && request.staffStatus !== 'waiting_student' ? 2 : 0;
}

export function mergeSavedSchoolSupplementRequests(
  incoming: unknown,
  ...savedLists: unknown[]
): PortalRequest[] {
  const requests = new Map<string, PortalRequest>();
  for (const list of savedLists) {
    if (!Array.isArray(list)) continue;
    for (const request of list.filter(isPortalRequest)) {
      const saved = requests.get(request.id);
      const newerReply = saved?.staffStatus === 'student_returned' && request.staffStatus === 'resumed_review' &&
        Array.isArray(saved.responses) && saved.responses.length && !hasSeenReturn(saved, request);
      const additionalReply = saved?.staffStatus === 'resumed_review' && request.staffStatus === 'student_returned' &&
        !saved.resolutionStatus && Array.isArray(request.responses) && request.responses.some(reply => reply?.id) &&
        !hasSeenReturn(request, saved) && (!Array.isArray(saved.responses) || !saved.responses.length || hasSeenReturn(saved, request));
      if (!newerReply && (additionalReply || !saved || lifecycleRank(request) >= lifecycleRank(saved))) {
        const keepReplies = Array.isArray(saved?.responses) && saved.responses.length &&
          (!Array.isArray(request.responses) || !request.responses.length || !hasSeenReturn(saved, request));
        requests.set(request.id, {
          ...saved, ...request,
          ...(keepReplies && { responses: saved.responses }),
          ...(request.staffStatus === 'student_returned' && request.status === 'active' &&
            request.originatingReviewStage !== 'CITY' && { status: 'completed' }),
          ...(request.resolutionStatus === 'CANCELLED' && { status: 'completed', staffStatus: 'closed' }),
        });
      }
    }
  }

  // Accept presentation fields for a known request. Lifecycle and identity are server-owned.
  const browserCopies = new Map(
    Array.isArray(incoming) ? incoming.filter(isPortalRequest).map((r) => [r.id, r]) : []
  );
  return [...requests.values()].map((request) => {
    const browserCopy = browserCopies.get(request.id);
    const presentation = Object.fromEntries(
      ['criterionName', 'requirementTitle', 'declarationTitle']
        .filter((key) => !request[key] && typeof browserCopy?.[key] === 'string')
        .map((key) => [key, browserCopy?.[key]])
    );
    return { ...request, ...presentation };
  });
}

// A grade can acknowledge only the return actually visible to that officer. A stale
// tab may carry a completed criterion but never have received the student's reply.
export function acknowledgeSchoolReturns(saved: PortalRequest[], workspace: Record<string, any> | undefined) {
  if (workspace?.reviewStage !== 'SCHOOL' || !Array.isArray(workspace.supplementRequests)) return saved;
  const incoming = new Map<string, PortalRequest>(workspace.supplementRequests.filter(isPortalRequest)
    .map((row: PortalRequest) => [row.id, row]));
  const reviewed = new Map<string, string>();
  for (const row of saved) {
    if (row.originatingReviewStage === 'CITY' || row.staffStatus !== 'student_returned' ||
        row.resolutionStatus || typeof row.criterionId !== 'string') continue;
    const seen = incoming.get(row.id);
    const grade = workspace.criterionConclusions?.[row.criterionId];
    if (!seen || seen.staffStatus !== 'resumed_review' || seen.status !== 'completed' ||
        seen.criterionId !== row.criterionId || typeof seen.completedAt !== 'string' || !seen.completedAt ||
        !workspace.criterionCompletedMap?.[row.criterionId] || grade?.stage !== 'SCHOOL' ||
        !['pass', 'fail'].includes(grade.conclusion) ||
        (seen.completedAt !== grade.concludedAt && seen.completedAt !== workspace.completedAt)) continue;
    if (!hasSeenReturn(row, seen)) continue;
    reviewed.set(row.id, seen.completedAt);
    const legacy = row[legacyRequestId];
    if (legacy) reviewed.set(legacy, seen.completedAt);
  }
  return saved.map(row => {
    const completedAt = reviewed.get(row.id);
    return completedAt && row.staffStatus === 'student_returned' && !row.resolutionStatus
      ? { ...row, status: 'completed', staffStatus: 'resumed_review', completedAt, reviewedReturnAt: new Date().toISOString() } : row;
  });
}

export function mergeSchoolReviewStudentApplication(
  submitted: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
  requests: PortalRequest[]
): Record<string, unknown> {
  if (submitted) return { ...submitted, supplementRequests: requests };

  const { pendingRevision: _pendingRevision, ...rest } = incoming;
  return { ...rest, supplementRequests: requests };
}
