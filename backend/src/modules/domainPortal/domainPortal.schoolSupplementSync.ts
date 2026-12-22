export function submittedApplication(application?: Record<string, unknown>) {
  if (!application || !('pendingRevision' in application)) return application;
  const { pendingRevision: _pendingRevision, ...submitted } = application;
  return submitted;
}

// Portal snapshots include legacy requests alongside canonical school requests.
type PortalRequest = Record<string, unknown> & { id: string };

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
      if (!saved || lifecycleRank(request) >= lifecycleRank(saved)) {
        const keepReplies = Array.isArray(saved?.responses) && saved.responses.length &&
          Array.isArray(request.responses) && !request.responses.length;
        requests.set(request.id, {
          ...saved, ...request,
          ...(keepReplies && { responses: saved.responses }),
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

export function mergeSchoolReviewStudentApplication(
  submitted: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
  requests: PortalRequest[]
): Record<string, unknown> {
  if (submitted) return { ...submitted, supplementRequests: requests };

  const { pendingRevision: _pendingRevision, ...rest } = incoming;
  return { ...rest, supplementRequests: requests };
}
