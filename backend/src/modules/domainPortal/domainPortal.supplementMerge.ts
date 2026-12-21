import { isDeepStrictEqual } from 'node:util';
import { ApiError } from '../../shared/errors/apiError';

type Row = Record<string, any>;
type ResolveEvidence = (file: Row, requirementId: string, declarationId: string) => Row;

const stale = () => ApiError.conflict(
  'Nội dung bổ sung đã thay đổi. Vui lòng tải lại hồ sơ và kiểm tra minh chứng trước khi gửi.',
  'SUPPLEMENT_SCOPE_CHANGED'
);
const denied = () => ApiError.badRequest(
  'Thay đổi nằm ngoài thao tác cán bộ cho phép. Vui lòng kiểm tra lại yêu cầu bổ sung.',
  'SUPPLEMENT_ACTION_NOT_ALLOWED'
);

function rows(value: unknown): Row[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some(x => !x || typeof x !== 'object')) throw stale();
  return value;
}

function uniqueFiles(files: Row[]): Row[] {
  const result = new Map<string, Row>();
  for (const file of files) {
    if (typeof file.id !== 'string' || !file.id.trim()) throw stale();
    if (!result.has(file.id)) result.set(file.id, file);
  }
  return [...result.values()];
}

function requirements(criterion: Row | undefined): Row[] {
  return [...rows(criterion?.requirements), ...rows(criterion?.groups).flatMap(g => rows(g.requirements))];
}

// Legacy snapshots can contain different file lists in grouped and flat copies.
function declarations(criterion: Row | undefined, requirement: string, prefix: string) {
  const result = new Map<string, Row>();
  for (const req of requirements(criterion).filter(r => r.id === requirement)) {
    for (const d of rows(req.declarations)) {
      if (typeof d.id !== 'string' || !d.id.trim()) throw stale();
      const key = d.id.startsWith(prefix) ? d.id.slice(prefix.length) : d.id;
      const old = result.get(key);
      const files = uniqueFiles([...rows(old?.evidenceFiles), ...rows(d.evidenceFiles), ...rows(d.evidence)]);
      result.set(key, { ...(old || d), evidenceFiles: files });
    }
  }
  return result;
}

function mergeDeclaration(
  original: Row | undefined, incoming: Row, draft: Row | undefined, request: Row,
  requirementId: string, id: string, resolve: ResolveEvidence
): Row {
  const actions = (request.allowedActions || []).join(' ').toLowerCase();
  const canAdd = /adddeclaration|thêm kê khai|kê khai thêm|thêm hoạt động/.test(actions);
  const canEdit = !actions || /editdeclaration|kê khai|chỉnh sửa/.test(actions);
  const canAttach = !actions || /addevidence|replaceevidence|minh chứng|tài liệu|tệp/.test(actions);
  if (!original && !canAdd) throw denied();
  if (!original && id.includes('__')) throw stale();

  const old = rows(original?.evidenceFiles);
  const supplied = rows(incoming.evidenceFiles);
  const known = new Set(old.map(f => f.id));
  const added = supplied.filter(f => !known.has(f.id));
  if (added.length && !canAttach && !(canAdd && !original)) throw denied();
  // A delayed reply must not silently consume newer uploads saved in another tab.
  const present = new Set([...known, ...added.map(f => f.id)]);
  if (rows(draft?.evidenceFiles).some(f => !present.has(f.id))) throw stale();

  const files = [...old, ...added.map(file => {
    const stored = resolve(file, requirementId, id);
    if (!stored || stored.id !== file.id) throw stale();
    return { ...stored, isNewlyAddedSupplement: true };
  })];
  const edits = !original || canEdit
    ? Object.fromEntries(['value', 'detail', 'date', 'metadata']
        .filter(k => incoming[k] !== undefined).map(k => [k, incoming[k]]))
    : {};
  return {
    ...(original || { id, status: 'ready', isNewlyAddedSupplement: true }),
    ...edits,
    evidenceFiles: files,
    ...(original?.evidence && { evidence: files }),
  };
}

function volunteerSummary(all: Row[], files: number) {
  const blood = (d: Row) => d.metadata?.volActivityType === 'blood_donation' ||
    /hiến máu|hien mau/i.test(`${d.value} ${d.detail || ''}`);
  const donations = all.filter(blood).length;
  const days = all.reduce((n, d) => {
    const dayCount = d.metadata?.days || d.metadata?.volDaysCount ||
      /([0-9]+)\s*ngày/i.exec(`${d.value} ${d.detail || ''}`)?.[1];
    return n + (blood(d) ? 1 : parseInt(dayCount, 10) || 1);
  }, 0);
  return `${all.length} hoạt động đã khai · ${files} minh chứng · ${days}/3 ngày tình nguyện` +
    (donations ? ` (${donations} lần hiến máu)` : '');
}

function summarize(criterion: Row) {
  const unique = new Map(requirements(criterion).map(r => [r.id, r]));
  const declared = [...unique.values()].filter(r => r.declarations?.length);
  const all = declared.flatMap(r => rows(r.declarations));
  const files = all.reduce((n, d) => n + (d.evidenceFiles?.length || 0), 0);
  const summary = criterion.id === 'volunteer'
    ? volunteerSummary(all, files)
    : `${declared.length} nội dung đã kê khai · ${files} minh chứng`;
  return { ...criterion, shortSummary: summary };
}

function applyChanges(criterion: Row, changes: Map<string, Row[]>, published?: Row) {
  const update = (r: Row) => {
    const declarations = changes.get(r.id);
    if (!declarations) return r;
    const official = requirements(published).find(x => x.id === r.id);
    if (official && isDeepStrictEqual(official.declarations, declarations)) return official;
    return { ...r, declarations, isOptionalEmpty: !declarations.length };
  };
  return summarize({
    ...criterion,
    ...(criterion.requirements && { requirements: rows(criterion.requirements).map(update) }),
    ...(criterion.groups && { groups: rows(criterion.groups).map(g => ({
      ...g, requirements: rows(g.requirements).map(update),
    })) }),
  });
}

function mergeRequest(app: Row, source: Row | undefined, request: Row, resolve: ResolveEvidence): Row {
  const prefix = app.applicationId + '__';
  const match = (c: Row) => c.id === request.criterionId;
  const base = rows(app.criteria).find(match);
  if (!base) throw stale();
  const draft = rows(app.pendingRevision?.criteria).find(match);
  const incoming = rows(source?.criteria).find(match);
  if (source?.criteria && !incoming) throw stale();
  const reqId = request.requirementId?.toLowerCase();
  const target = request.declarationId?.startsWith(prefix)
    ? request.declarationId.slice(prefix.length) : request.declarationId;
  const selected = requirements(base).filter(r => !reqId || reqId === base.id || r.id.toLowerCase() === reqId);
  const reservedIds = new Set([...rows(app.criteria).flatMap(requirements)
    .flatMap(r => rows(r.declarations)), ...rows(app.otherAchievements)]
    .map(d => d.id?.startsWith(prefix) ? d.id.slice(prefix.length) : d.id));
  const changes = new Map<string, Row[]>();
  const rebased = new Map<string, Row[]>();
  let matched = false;

  for (const requirement of new Set(selected.map(r => r.id))) {
    const original = declarations(base, requirement, prefix);
    const saved = declarations(draft, requirement, prefix);
    const submitted = declarations(incoming, requirement, prefix);
    if (target && !original.has(target)) continue;
    matched = true;
    if (!incoming) continue;
    const live = new Map(original);
    const working = new Map(draft ? saved : original);
    const keys = target ? [target] : [...new Set([...saved.keys(), ...submitted.keys()])];
    for (const id of keys) {
      const proposed = submitted.get(id);
      if (!proposed && !saved.has(id)) continue;
      const previous = original.get(id);
      if (!previous) {
        if (!proposed || reservedIds.has(id)) throw stale();
        reservedIds.add(id);
      }
      const next = mergeDeclaration(previous, proposed || previous!, saved.get(id), request, requirement, id, resolve);
      live.set(id, next);
      working.set(id, next);
    }
    changes.set(requirement, [...live.values()]);
    rebased.set(requirement, [...working.values()]);
  }
  if (!matched) throw stale();
  if (!changes.size) return app;

  const publishedCriterion = applyChanges(base, changes);
  const result: Row = {
    ...app,
    criteria: rows(app.criteria).map(c => match(c) ? publishedCriterion : c),
  };
  if (!draft) return result;
  const pendingRevision = {
    ...app.pendingRevision,
    criteria: rows(app.pendingRevision.criteria).map(c => match(c) ? applyChanges(c, rebased, publishedCriterion) : c),
  };
  const { pendingRevision: _previous, ...published } = result;
  return Object.entries(pendingRevision).every(([k, v]) => isDeepStrictEqual(v, published[k]))
    ? published : { ...published, pendingRevision };
}

// Authoritative scopes come from the server. Client snapshots never replace a full application.
export function mergeSupplementApplication(
  existing: Row, updatedApplication: Row | undefined, selected: Row[], resolveEvidence: ResolveEvidence
): Row {
  const source = updatedApplication?.criteria ? updatedApplication : existing.pendingRevision;
  return selected.reduce((app, request) => mergeRequest(app, source, request, resolveEvidence), existing);
}
