import type {
  RecognitionCandidate, RecognitionPreview, RecognitionResult, RecognitionRow,
} from '@5tot/contracts/cityRecognition';
import { apiRequest, getApiActorContext } from '../shared/api/httpClient';

export type DecisionAction = 'confirm' | 'conflict' | 'cancel' | 'undo';

const endpoint = '/api/v2/portal/individual/city-recognition';

export const recognitionApi = {
  pending: async () => (await apiRequest<{ data: RecognitionPreview }>(endpoint + '/pending')).data,
  preview: async (rows: RecognitionRow[]) => (await apiRequest<{ data: RecognitionPreview }>(
    endpoint + '/preview', { method: 'POST', body: { rows } },
  )).data,
  decide: async (
    action: DecisionAction, candidates: RecognitionCandidate[], reason = '',
    onResults?: (updates: RecognitionResult[]) => void,
  ) => {
    const session = getApiActorContext()?.token;
    const path = action === 'conflict' ? '/confirm' : '/' + action;
    // Each dossier runs in its own transaction. Keep large lists below the proxy timeout.
    const groupSize = 10;
    for (let start = 0; start < candidates.length; start += groupSize) {
      if (getApiActorContext()?.token !== session) throw new Error('Phiên đăng nhập đã thay đổi.');
      const group = candidates.slice(start, start + groupSize);
      const tokens = group.map(c => c.token);
      const body = action === 'undo' ? { tokens, reason: reason.trim() }
        : action === 'conflict' ? { tokens, confirmConflict: true } : { tokens };
      const { data } = await apiRequest<{ data: RecognitionResult[] }>(endpoint + path, { method: 'POST', body });
      if (data.length !== group.length || data.some((r, i) => r.applicationId !== group[i].applicationId)) {
        throw new Error('Kết quả chưa khớp danh sách đã chọn.');
      }
      onResults?.(data);
    }
  },
};

export function recognitionRows(
  preview: RecognitionPreview,
  sources: RecognitionRow[] | null,
  picks: Record<number, string>,
  results: RecognitionResult[],
) {
  const byId = new Map(preview.candidates.map(c => [c.applicationId, c]));
  const byResult = new Map(results.map(r => [r.applicationId, r]));
  const ids = sources
    ? sources.map((_, i) => picks[i] ?? preview.matches[i]?.selectedId ?? preview.matches[i]?.suggestedId)
    : preview.candidates.map(c => c.applicationId);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (id && seen.has(id)) duplicates.add(id);
    if (id) seen.add(id);
  }
  return ids.map((id, index) => {
    const linked = byId.get(id);
    const candidate = linked && {
      ...linked, warning: picks[index] === undefined ? preview.matches[index]?.warning : undefined,
    };
    const duplicate = duplicates.has(id);
    const manual = !candidate && picks[index] !== '' && !!preview.matches[index]?.candidateIds.length;
    const result = byResult.get(id);
    const available = !!candidate?.token && !candidate.canUndo && !duplicate && !result;
    return {
      index, source: sources?.[index], candidate, duplicate, result, manual,
      ignored: duplicate || (!candidate && !manual),
      conflict: available && candidate.state === 'conflict',
      bulk: available && (candidate.state === 'ready' ? !sources || !candidate.pending
        : candidate.state === 'waiting' && !candidate.pending),
    };
  });
}

const normalize = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').trim();

export function searchCandidates(candidates: RecognitionCandidate[], query: string, suggestions: string[]) {
  const text = normalize(query);
  const preferred = new Set(suggestions);
  return candidates.filter(c =>
    normalize([c.fullName, c.studentCode, c.className, c.school, c.applicationId].join(' ')).includes(text),
  ).sort((a, b) => Number(preferred.has(b.applicationId)) - Number(preferred.has(a.applicationId)));
}
