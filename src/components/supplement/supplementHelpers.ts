/**
 * 5TOT ĐHĐN — Supplement Request & Declaration Matching Helpers
 */

import type { SupplementRequest } from './supplementTypes';

export function isStudentVisibleSupplement(request: { status?: string; resolutionStatus?: string }): boolean {
  return request.status !== 'cancelled' && request.resolutionStatus !== 'CANCELLED';
}

export function isMatchingDeclarationId(
  targetDeclId?: string | null,
  declId?: string | null
): boolean {
  if (!targetDeclId || !declId) return false;
  if (targetDeclId === declId) return true;
  if (targetDeclId.endsWith(`__${declId}`) || declId.endsWith(`__${targetDeclId}`)) return true;

  const strippedTarget = targetDeclId.includes('__')
    ? targetDeclId.split('__').slice(1).join('__')
    : targetDeclId;
  const strippedDecl = declId.includes('__')
    ? declId.split('__').slice(1).join('__')
    : declId;

  return strippedTarget === strippedDecl;
}

export function isMatchingRequirementId(
  targetReqId?: string | null,
  reqId?: string | null
): boolean {
  if (!targetReqId || !reqId) return false;
  if (targetReqId === reqId) return true;
  return targetReqId.toLowerCase() === reqId.toLowerCase();
}

export type StandardSupplementAction =
  | 'addEvidence'
  | 'editDeclaration'
  | 'addDeclaration'
  | 'replaceEvidence'
  | 'confirmEvidence';

export function isSupplementActionAllowed(
  allowedActions: string[] | undefined | null,
  action: StandardSupplementAction
): boolean {
  if (!allowedActions || !Array.isArray(allowedActions) || allowedActions.length === 0) {
    return action !== 'addDeclaration';
  }

  return allowedActions.some((act) => {
    if (!act) return false;
    const a = act.toLowerCase().trim();

    if (action === 'addEvidence') {
      return (
        a === 'addevidence' ||
        a === 'replaceevidence' ||
        a.includes('minh chứng') ||
        a.includes('tài liệu') ||
        a.includes('tệp')
      );
    }

    if (action === 'editDeclaration') {
      return (
        a === 'editdeclaration' ||
        (a.includes('kê khai') && !a.includes('thêm')) ||
        a.includes('chỉnh sửa') ||
        a.includes('sửa')
      );
    }

    if (action === 'addDeclaration') {
      return (
        a === 'adddeclaration' ||
        a.includes('thêm hoạt động') ||
        a.includes('kê khai thêm') ||
        a.includes('thêm kê khai')
      );
    }

    if (action === 'replaceEvidence') {
      return (
        a === 'replaceevidence' ||
        a === 'addevidence' ||
        a.includes('thay thế') ||
        a.includes('minh chứng')
      );
    }

    if (action === 'confirmEvidence') {
      return (
        a === 'confirmevidence' ||
        a === 'addevidence' ||
        a.includes('xác nhận') ||
        a.includes('minh chứng')
      );
    }

    return a === String(action).toLowerCase();
  });
}

function supplementDeadline(request: SupplementRequest): number {
  const value = (request.deadlineAt || request.deadline || '').trim();
  const local = /^(?:(\d{1,2}):(\d{2})\s*·?\s*)?(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s*·?\s*(\d{1,2}):(\d{2}))?$/.exec(value);
  if (local) {
    const [, h, m, day, month, year, hour, minute] = local;
    const time = h || hour;
    return Date.UTC(+year, +month - 1, +day, Number(time || 23) - 7, Number(m || minute || 59),
      time ? 0 : 59, time ? 0 : 999);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(value + 'T23:59:59.999+07:00');
  return Date.parse(value);
}

export function isSupplementDeadlinePassed(request: SupplementRequest, now = Date.now()): boolean {
  const at = supplementDeadline(request);
  return Number.isFinite(at) ? now > at : Boolean(request.isDeadlinePassed);
}

export function formatSupplementDeadline(request: SupplementRequest): string {
  const at = supplementDeadline(request);
  if (!Number.isFinite(at)) return request.deadline || '';
  const local = new Date(at + 7 * 3600_000).toISOString();
  return local.slice(11,16) + ' · ' + local.slice(0,10).split('-').reverse().join('/');
}

export function matchesSupplementScope(request: SupplementRequest, criterionId: string, requirementId: string, declarationId?: string): boolean {
  if (!isStudentVisibleSupplement(request) || request.criterionId !== criterionId) return false;
  if (request.requirementId && !isMatchingRequirementId(request.requirementId, requirementId) &&
    !(request.scopeLevel === 'criterion' && isMatchingRequirementId(request.requirementId, criterionId))) return false;
  if (request.declarationId) return isMatchingDeclarationId(request.declarationId, declarationId);
  if (request.scopeLevel === 'declaration' || request.scopeLevel === 'evidence') return false;
  return request.scopeLevel === 'criterion' || Boolean(request.requirementId);
}

export function findSupplementRequest(
  requests: SupplementRequest[], criterionId: string, requirementId: string, declarationId?: string
): SupplementRequest | undefined {
  const active = requests.filter(r => r.status === 'active' &&
    matchesSupplementScope(r, criterionId, requirementId, declarationId) && !isSupplementDeadlinePassed(r));
  return active.find(r => r.declarationId) || active.find(r => r.scopeLevel === 'requirement') || active[0];
}
