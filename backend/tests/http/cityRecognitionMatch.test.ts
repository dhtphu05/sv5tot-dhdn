import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RecognitionCandidate, RecognitionRow } from '../../../packages/contracts/src/cityRecognition';
import { matchCityRows } from '../../src/modules/domainPortal/cityRecognition.match';

const row: RecognitionRow = {
  studentCode: '', fullName: 'Nguyễn Thị Hà', className: '24A', school: 'ĐH Kinh tế',
};
const candidate: RecognitionCandidate = {
  ...row, school: 'Trường Đại học Kinh tế – ĐHĐN', applicationId: 'app-a', studentCode: '001A',
  state: 'ready', pending: false, requests: [], reasons: [], token: 'token-a',
};
const other = { ...candidate, applicationId: 'app-b', studentCode: '002B' };
const match = (partial: Partial<RecognitionRow>, candidates = [candidate]) =>
  matchCityRows([{ ...row, ...partial }], candidates)[0];

test('accepts a unique student code including leading zeros but never overrides contradictory fields', () => {
  assert.equal(match({ fullName: '', studentCode: ' 001a ', className: '', school: '' }).selectedId, 'app-a');
  assert.equal(match({ studentCode: '1A' }).selectedId, undefined);
  assert.equal(match({ studentCode: '001A', className: '25A' }).selectedId, undefined);
  assert.equal(match({ studentCode: '001A', school: 'ĐH Sư phạm' }).selectedId, undefined);
  const conflict = match({ studentCode: '001A', fullName: 'Lê Anh' }, [candidate, { ...other, fullName: 'Lê Anh' }]);
  assert.equal(conflict.selectedId, undefined);
  assert.deepEqual(conflict.candidateIds, ['app-a', 'app-b']);
  assert.ok(conflict.reason);
});

test('tolerates Vietnamese name spacing, Unicode composition and missing accents with a matching class', () => {
  const same = match({ fullName: ' NGUYỄN\n THỊ   HÀ '.normalize('NFD'), className: ' 24a ' });
  assert.equal(same.selectedId, 'app-a');
  assert.deepEqual(same.candidateIds, ['app-a']);
  const near = match({ fullName: 'Nguyen Thi Ha' });
  assert.equal(near.selectedId, undefined);
  assert.equal(near.suggestedId, 'app-a');
  assert.match(near.warning ?? '', /Nguyen Thi Ha/);
  const different = match({ fullName: 'Nguyễn Thị Hạ', school: '' });
  assert.equal(different.suggestedId, 'app-a');
  assert.match(different.warning ?? '', /Nguyễn Thị Hạ/);
  assert.equal(same.warning, undefined);
  assert.deepEqual(near.candidateIds, ['app-a']);
});

test('prefills all 172 unique name and class rows even when the Excel lacks both school and MSSV', () => {
  const students = Array.from({ length: 172 }, (_, i) => ({
    ...candidate, applicationId: 'app-' + i, studentCode: 's-' + i, fullName: 'Sinh viên ' + i,
    className: '24A - Khóa 2024',
  }));
  const rows = students.map(({ fullName }) => ({ ...row, fullName, school: '' }));
  const matches = matchCityRows(rows, students);
  assert.deepEqual(matches.map(m => m.selectedId), students.map(s => s.applicationId));
  assert.ok(matches.every(m => !m.warning));
});

test('class and cohort formatting does not create a manual choice', () => {
  for (const [sheet, stored] of [
    ['24A', 'Lớp : 24A, Khóa: K24'], ['24A', '24A- Khoá 2024'], ['24A', '24A_Khoá 24'],
    ['23_STH3', '23STH3 - K23'], ['49K15.2', '49K15.2 - Khóa 2023 - 2027'],
    ['24A', '24A, K2024'], ['K23HTP1', '23HTP1'], ['48K09', '48K09 - Khóa 48K'],
  ]) {
    const result = match({ className: sheet, school: '' }, [{ ...candidate, className: stored }]);
    assert.equal(result.selectedId, 'app-a', stored);
    assert.equal(result.warning, undefined, stored);
  }
});

test('only a unique candidate is prelinked, warning on unsupported or differing class', () => {
  for (const className of ['', '22CLC1', '24B']) {
    const result = match({ className, school: '' });
    assert.equal(result.selectedId, undefined);
    assert.equal(result.suggestedId, 'app-a');
    assert.match(result.warning ?? '', /lớp/i);
  }
  const two = match({ school: '' }, [candidate, { ...other, className: '25A' }]);
  assert.equal(two.selectedId, undefined);
  assert.deepEqual(two.candidateIds, ['app-a', 'app-b']);
  assert.ok(match({ className: '49K15.2' }, [{ ...candidate, className: '49K152' }]).warning);
});

test('missing identity or an explicit school contradiction never selects a student', () => {
  for (const partial of [{ fullName: '' }, { school: 'Đại học Đà Nẵng' },
    { school: 'Trường Đại học Kinh tế, Huế' }]) {
    const result = match(partial, [{ ...candidate, ...partial }]);
    assert.equal(result.selectedId, undefined);
    assert.ok(result.reason);
  }
  assert.equal(match({ fullName: 'Lê An' }).candidateIds.length, 0);
  assert.equal(match({}, []).candidateIds.length, 0);
});

test('handles established member aliases without substring matching between UED and UTE', () => {
  const schools = [
    ['ĐHBK', 'Trường Đại học Bách khoa - Đại học Đà Nẵng'],
    ['DUE', 'Trường Đại học Kinh tế – ĐHĐN'],
    ['UED', 'Trường ĐH Sư phạm'],
    ['UFLS', 'Đại học Ngoại ngữ'],
    ['ĐHSPKT', 'Trường Đại học Sư phạm Kỹ thuật – ĐHĐN'],
    ['Trường ĐH CNTT & TT Việt – Hàn', 'Trường Đại học Công nghệ Thông tin và Truyền thông Việt – Hàn – ĐHĐN'],
    ['SMP', 'Trường Y Dược – ĐHĐN'],
    ['Viện VNUK', 'Viện Nghiên cứu và Đào tạo Việt - Anh - Đại học Đà Nẵng'],
    ['Viện NC&ĐT Việt Anh', 'Viện VNUK'],
    ['UDCK (Kon Tum)', 'Phân hiệu Đại học Đà Nẵng tại Kon Tum'],
  ];
  for (const [alias, school] of schools) {
    assert.equal(match({ school: alias }, [{ ...candidate, school }]).selectedId, 'app-a', alias);
  }
  assert.equal(match({ school: 'Trường ĐH Sư phạm' }, [{ ...candidate, school: 'ĐH Sư phạm Kỹ thuật' }]).selectedId, undefined);
});

test('does not break ties by review state or auto-select two applications with the same code', () => {
  for (const studentCode of ['', '001A']) {
    const ambiguous = match({ studentCode }, [candidate, { ...other, studentCode: '001A', state: 'protected' }]);
    assert.equal(ambiguous.selectedId, undefined);
    assert.deepEqual(ambiguous.candidateIds, ['app-a', 'app-b']);
    assert.ok(ambiguous.reason);
  }
  assert.equal(match({}, [candidate, { ...other, className: '24B' }]).selectedId, 'app-a');
  const conflictingCode = { ...other, studentCode: candidate.studentCode, className: '24B' };
  assert.equal(match({}, [candidate, conflictingCode]).selectedId, undefined);
  assert.equal(match({}, [candidate, other]).selectedId, undefined);
  assert.equal(match({ studentCode: '002B' }, [candidate, other]).selectedId, 'app-b');
});

test('repeated imports in one preview select a given dossier once, preserving input order', () => {
  const matches = matchCityRows([row, { ...row, studentCode: '001A' }, row], [candidate]);
  assert.deepEqual(matches.map(m => m.selectedId), ['app-a', undefined, undefined]);
  for (const duplicate of matches.slice(1)) {
    assert.deepEqual(duplicate.candidateIds, []);
    assert.match(duplicate.reason ?? '', /trùng/i);
  }
});
