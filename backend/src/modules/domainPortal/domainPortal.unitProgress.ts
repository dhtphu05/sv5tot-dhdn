import type { UnitProgressCounts, UnitProgressReport, UnitProgressRow, UnitProgressTrack } from '../../../../packages/contracts/src/unitProgress';
import type { InstitutionDto } from '../institutions/institution.types';
import { normalizeAcademicYearCode } from '../seasons/seasonTimeline.helper';
import { inferInstitutionIdFromName, isLegacyMockOrTestAppId, isNonUdnInstitutionRecord, portalState } from './domainPortal.state';

type PortalRecord = Record<string, any>;
type Season = { id: string; code: string; name: string };
type Result = { outcome: string; isPublished: boolean };
type IndividualRecord = {
  id: string; applicationCode: string; institutionId: string; applicantUserId: string;
  currentReviewStage: string; schoolPreliminaryStatus: string; cityWorkflowStatus: string;
  submittedToSchoolAt: Date | null; schoolForwardedAt: Date | null; openSupplementCount: number; finalResult: Result | null;
};
type CollectiveRecord = {
  id: string; applicationCode: string; institutionId: string; workflowStatus: string;
  submittedToCityAt: Date | null; finalResult: Result | null;
};
export interface RelationalUnitProgress {
  individual: IndividualRecord[];
  collective: CollectiveRecord[];
  confirmedApplicationIds: ReadonlySet<string>;
}

const tracks: UnitProgressTrack[] = ['INDIVIDUAL', 'COLLECTIVE', 'WHITE_BIRD'];
const oldDrafts = new Set(['DRAFT', 'STUDENT_DRAFT', 'ĐANG_HOÀN_THIỆN', 'ĐANG_HOÀN_THIỆN_HỒ_SƠ', 'CHƯA_BẮT_ĐẦU']);
const schoolReviewing = new Set(['UNDER_REVIEW', 'IN_REVIEW', 'SCHOOL_REVIEWING', 'SCHOOL_IN_REVIEW', 'SUPPLEMENT_REQUESTED', 'SUPPLEMENT_RETURNED', 'SCHOOL_SUPPLEMENT', 'SCHOOL_SUPPLEMENT_REQUESTED', 'SCHOOL_SUPPLEMENT_RESUBMITTED']);
const schoolReviewed = new Set(['PRELIMINARY_COMPLETED', 'RECOMMENDED_FORWARDING', 'NOT_RECOMMENDED', 'ELIGIBLE_FOR_CITY', 'NOT_ELIGIBLE_AT_SCHOOL', 'SCHOOL_REJECTED']);
const schoolEligible = new Set(['RECOMMENDED_FORWARDING', 'ELIGIBLE_FOR_CITY']);
const schoolRejected = new Set(['NOT_RECOMMENDED', 'NOT_ELIGIBLE_AT_SCHOOL', 'SCHOOL_REJECTED']);
const schoolCriteria = ['ethics', 'academic', 'physical', 'volunteer', 'integration'];
const submittedIndividual = new Set(['SUBMITTED', 'UNDER_REVIEW', 'SUPPLEMENT_REQUIRED', 'SUPPLEMENT_SENT', 'ALL_REVIEWED', 'RECOGNIZED', 'NOT_RECOGNIZED']);
const submittedAward = new Set(['SUBMITTED', 'UNDER_REVIEW', 'SUPPLEMENT_REQUESTED', 'SUPPLEMENT_RETURNED', 'AWAITING_COMMITTEE', 'RECOGNIZED', 'NOT_RECOGNIZED']);
const directCollective = new Set(['UNIT_CONFIRMED_AND_FORWARDED', 'COMMITTEE_PENDING', 'FINALIZED', 'FINALIZED_RECOGNIZED', 'FINALIZED_NOT_RECOGNIZED', 'PUBLISHED']);

const status = (value: unknown) => typeof value === 'string'
  ? value.trim().toUpperCase().replace(/[ -]+/g, '_') : '';
const empty = (): UnitProgressCounts => ({
  drafts: 0, submitted: 0, schoolReviewing: 0, schoolReviewed: 0, readyToForward: 0,
  forwarded: 0, universityReceived: 0, universityProcessing: 0, decided: 0, recognized: 0,
});
const makeRow = (unitId: string, unitName: string): UnitProgressRow => ({
  unitId, unitName, tracks: { INDIVIDUAL: empty(), COLLECTIVE: empty(), WHITE_BIRD: empty() },
});

function matchesSeason(season: Season, id: string, ...records: Array<PortalRecord | undefined>): boolean | undefined {
  const explicitId = records.find((record) => record?.seasonId)?.seasonId;
  if (typeof explicitId === 'string') return explicitId === season.id || normalizeAcademicYearCode(explicitId) === season.code;

  const years = records.flatMap((record) => [
    record?.season, record?.schoolYear, record?.academicYear, record?.student?.academicYear,
  ]).filter((value): value is string => typeof value === 'string' && /^\d{4}-\d{4}$/.test(normalizeAcademicYearCode(value)));
  if (years.length) return normalizeAcademicYearCode(years[0]) === season.code;

  // Older codes include the ending year. Completely undated legacy records cannot be assigned safely.
  const codeYear = /^(?:APP|COL|CCT)-(\d{4})-DN-/i.exec(id)?.[1];
  return codeYear ? codeYear === season.code.split('-')[1] : undefined;
}

function trackOutcome(outcome: unknown, value: UnitProgressCounts) {
  const decision = status(outcome);
  if (decision === 'RECOGNIZED' || decision === 'NOT_RECOGNIZED') {
    value.decided = 1;
    value.recognized = Number(decision === 'RECOGNIZED');
  }
}

function passedSchoolCriteria(record?: PortalRecord): boolean {
  const workspace = record?.workspaceState;
  return workspace?.reviewStage === 'SCHOOL' &&
    schoolCriteria.every((criteria) => workspace.criterionConclusions?.[criteria]?.conclusion === 'pass');
}

function individualProgress(
  student: PortalRecord | undefined, staff: PortalRecord | undefined, row: IndividualRecord | undefined, batchForwarded: boolean
): UnitProgressCounts {
  const value = empty();
  const studentStatus = status(student?.status);
  const stages = [student?.reviewStage, staff?.currentReviewStage, row?.currentReviewStage].map(status);
  const schoolStatuses = [student?.schoolPreliminaryStatus, staff?.schoolPreliminaryStatus, staff?.schoolReviewSummary?.status, row?.schoolPreliminaryStatus].map(status);
  const hasStatus = (set: ReadonlySet<string>) => schoolStatuses.some((schoolStatus) => set.has(schoolStatus));
  const forwarded = batchForwarded || ['FORWARDED_TO_CITY', 'SCHOOL_FORWARDED'].some((state) => schoolStatuses.includes(state)) ||
    Boolean(row?.schoolForwardedAt || staff?.schoolReviewSummary?.forwardedAt || staff?.schoolReviewSummary?.isForwardedToCity === true);
  const relationalCityStatus = status(row?.cityWorkflowStatus);
  const relationalCentral = relationalCityStatus.startsWith('CITY_') || ['COMMITTEE_PENDING', 'PUBLISHED'].includes(relationalCityStatus) ||
    row?.finalResult?.isPublished === true;
  const relationalSubmitted = row && (row.currentReviewStage !== 'STUDENT_DRAFT' || Boolean(row.submittedToSchoolAt) || relationalCentral);

  if (!forwarded && !relationalSubmitted && (oldDrafts.has(studentStatus) || (!studentStatus && row?.currentReviewStage === 'STUDENT_DRAFT'))) {
    value.drafts = 1;
    return value;
  }

  const central = forwarded || relationalCentral || stages.some((stage) => ['CITY', 'CITY_REVIEW', 'COMMITTEE', 'COMMITTEE_FINALIZATION'].includes(stage)) ||
    staff?.finalResultSummary?.isPublished === true;
  const knownSubmitted = central || relationalSubmitted || submittedIndividual.has(studentStatus) ||
    ['PENDING_INTAKE', 'SCHOOL_PENDING', 'PENDING_SCHOOL_REVIEW'].some((candidate) => schoolStatuses.includes(candidate)) ||
    hasStatus(schoolReviewed) || hasStatus(schoolReviewing);
  if (!knownSubmitted) return value;

  const activeSupplement = Boolean(row?.openSupplementCount) ||
    ['waiting_student', 'student_returned'].includes(staff?.supplementSummary?.activeStatus) ||
    [student?.supplementRequests, staff?.workspaceState?.supplementRequests].some((requests) =>
      Array.isArray(requests) && requests.some((request) => request?.status === 'active' || request?.status === 'open'));
  const eligible = !hasStatus(schoolRejected) && (hasStatus(schoolEligible) || passedSchoolCriteria(staff));
  value.submitted = 1;
  value.schoolReviewed = Number(forwarded || hasStatus(schoolReviewed) || eligible);
  value.schoolReviewing = Number(!central && !value.schoolReviewed && hasStatus(schoolReviewing));
  value.readyToForward = Number(!central && eligible && !activeSupplement);
  value.forwarded = Number(forwarded);
  value.universityReceived = Number(central);
  if (row?.finalResult?.isPublished) trackOutcome(row.finalResult.outcome, value);
  else if (staff?.finalResultSummary?.isPublished === true) trackOutcome(staff.finalResultSummary.outcome, value);
  else if (central && (student?.awardedAt || student?.decisionCode)) trackOutcome(studentStatus, value);
  value.universityProcessing = Number(central && !value.decided);
  return value;
}

function directProgress(track: UnitProgressTrack, record: PortalRecord | undefined, row?: CollectiveRecord): UnitProgressCounts {
  const value = empty();
  const current = status(record?.status || row?.workflowStatus);
  const relationalCentral = row ? row.workflowStatus !== 'DRAFT' || Boolean(row.submittedToCityAt || row.finalResult?.isPublished) : false;
  if (current === 'DRAFT' && !relationalCentral) {
    value.drafts = 1;
    return value;
  }

  if (track === 'WHITE_BIRD') {
    value.submitted = Number(submittedAward.has(current) || Boolean(record?.submittedAt));
    value.universityReceived = value.submitted;
    trackOutcome(current, value);
  } else {
    value.universityReceived = Number(relationalCentral || current.startsWith('CITY_') || directCollective.has(current) ||
      Boolean(record?.submittedDirectlyToCityAt));
    value.submitted = Number(value.universityReceived || current === 'SUBMITTED_FOR_UNIT_CONFIRMATION' ||
      current === 'RETURNED_FOR_CORRECTION' || Boolean(record?.submittedAt));
    if (row?.finalResult?.isPublished) trackOutcome(row.finalResult.outcome, value);
    else if (current === 'PUBLISHED' || record?.finalResult?.publishedAt) trackOutcome(record?.finalResult?.outcome || record?.committeeOutcome, value);
  }
  value.universityProcessing = Number(value.universityReceived && !value.decided);
  return value;
}

function matchInstitutionId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase().replace(/^inst-/, '');
  return normalized === 'ufls' ? 'ufl' : normalized;
}

function normalizeInstitutionName(value: string): string {
  return value.normalize('NFC').trim().toLowerCase().replace(/\s*[–—-]\s*/g, '-').replace(/\s+/g, ' ');
}

export function buildUnitProgress(
  season: Season,
  institutions: Pick<InstitutionDto, 'id' | 'code' | 'officialName'>[],
  relational: RelationalUnitProgress,
  source: Pick<typeof portalState, 'studentApplications' | 'individualStaffRecords' | 'collectiveApplications' | 'whiteBirdApplications'>
): UnitProgressReport {
  const units = new Map<string, UnitProgressRow>();
  const aliases = new Map<string, string>();
  const officialNames = new Map<string, string>();
  for (const institution of institutions) {
    const key = matchInstitutionId(institution.id);
    if (units.has(key)) continue;
    units.set(key, makeRow(institution.id, institution.officialName));
    aliases.set(matchInstitutionId(institution.code), key);
    officialNames.set(normalizeInstitutionName(institution.officialName), key);
  }
  const add = (track: UnitProgressTrack, ids: unknown[], names: unknown[], progress: UnitProgressCounts) => {
    if (!progress.drafts && !progress.submitted) return;
    const namedIds = names.map((name) => typeof name === 'string'
      ? officialNames.get(normalizeInstitutionName(name)) || inferInstitutionIdFromName(name) : null);
    const unitId = [...ids, ...namedIds].map(matchInstitutionId).map((id) => aliases.get(id) || id)
      .find((id) => units.has(id)) || 'unknown';
    if (!units.has(unitId)) units.set(unitId, makeRow(unitId, 'Chưa xác định đơn vị'));
    const counts = units.get(unitId)!.tracks[track];
    for (const key of Object.keys(progress) as Array<keyof UnitProgressCounts>) counts[key] += progress[key];
  };

  const individualKeys = new Map<string, string>();
  const individualUserKeys = new Map<string, string>();
  for (const row of relational.individual) {
    individualKeys.set(row.id, row.applicationCode);
    individualKeys.set(row.applicationCode, row.applicationCode);
    individualUserKeys.set(row.applicantUserId, row.applicationCode);
  }
  const individualRows = new Map(relational.individual.map((row) => [row.applicationCode, row]));
  const students = new Map<string, PortalRecord>();
  const staff = new Map<string, PortalRecord>();
  for (const [id, record] of Object.entries(source.studentApplications)) {
    const exactKey = individualKeys.get(id);
    const match = matchesSeason(season, id, record);
    if (match === false || (match === undefined && !exactKey && !relational.confirmedApplicationIds.has(id))) continue;
    const key = exactKey || individualUserKeys.get(record.applicantUserId) || id;
    individualKeys.set(id, key);
    if (exactKey || !students.has(key)) students.set(key, record);
  }
  const confirmedIds = new Set([...relational.confirmedApplicationIds].map((id) => individualKeys.get(id) || id));
  for (const record of source.individualStaffRecords) {
    const id = record.applicationId;
    if (typeof id !== 'string') continue;
    const key = individualKeys.get(id) || id;
    const match = matchesSeason(season, id, record, record.studentApplication);
    if (match !== false && (match || students.has(key) || individualRows.has(key) || confirmedIds.has(key))) staff.set(key, record);
  }
  for (const key of new Set([...students.keys(), ...staff.keys(), ...individualRows.keys()])) {
    const student = students.get(key);
    const staffRecord = staff.get(key);
    const row = individualRows.get(key);
    if (isLegacyMockOrTestAppId(key) || isNonUdnInstitutionRecord(student || staffRecord)) continue;
    add('INDIVIDUAL',
      [student?.applicantProfileSnapshot?.institutionId, student?.institutionId, staffRecord?.institution?.id, row?.institutionId],
      [student?.applicantProfileSnapshot?.institutionName, student?.trainingInstitutionName, student?.student?.university, staffRecord?.institution?.officialName],
      individualProgress(student, staffRecord, row, confirmedIds.has(key)));
  }

  const collectiveAliases = new Map(relational.collective.map((row) => [row.id, row.applicationCode]));
  for (const track of tracks.filter((track) => track !== 'INDIVIDUAL')) {
    const rows = track === 'COLLECTIVE' ? relational.collective : [];
    const records = track === 'COLLECTIVE' ? source.collectiveApplications : source.whiteBirdApplications;
    const direct = new Map<string, PortalRecord>();
    const byKey = new Map(rows.map((row) => [row.applicationCode, row]));
    for (const record of records) {
      const id = record.id || record.applicationId;
      if (typeof id !== 'string' || isLegacyMockOrTestAppId(id) || isNonUdnInstitutionRecord(record)) continue;
      const key = collectiveAliases.get(id) || id;
      const match = matchesSeason(season, id, record);
      if (match !== false && (match || byKey.has(key))) direct.set(key, record);
    }
    for (const id of new Set([...direct.keys(), ...byKey.keys()])) {
      if (isLegacyMockOrTestAppId(id)) continue;
      const record = direct.get(id);
      const row = byKey.get(id);
      add(track, [record?.institutionId, row?.institutionId], [record?.institutionName], directProgress(track, record, row));
    }
  }
  return {
    seasonId: season.id, seasonCode: season.code, seasonName: season.name,
    units: [...units.values()].sort((first, second) =>
      Number(first.unitId === 'unknown') - Number(second.unitId === 'unknown') ||
      first.unitName.localeCompare(second.unitName, 'vi')),
  };
}
