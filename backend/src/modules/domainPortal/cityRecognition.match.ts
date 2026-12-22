import type { RecognitionRow, RecognitionCandidate, RecognitionPreview } from '../../../../packages/contracts/src/cityRecognition';

const clean = (text: string) => text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');

// Match whole unit names only. A substring such as "Sư phạm" also occurs in "Sư phạm Kỹ thuật".
const schools = [
  ['dut', 'bach khoa', 'dhbk'],
  ['due', 'kinh te', 'dhkt'],
  ['ued', 'su pham', 'dhsp'],
  ['ufl', 'ufls', 'ngoai ngu', 'dhnn'],
  ['ute', 'su pham ky thuat', 'dhspkt', 'spkt'],
  ['vku', 'cong nghe thong tin va truyen thong viet han', 'cntt va tt viet han', 'cntt tt viet han'],
  ['smp', 'y duoc', 'khoa y duoc'],
  ['vnuk', 'vien vnuk', 'vien nghien cuu va dao tao viet anh', 'vien nc va dt viet anh'],
  ['kontum', 'udck', 'udck kon tum', 'phan hieu dh da nang tai kon tum', 'phan hieu dhdn tai kon tum', 'phan hieu kon tum'],
];

export function schoolCode(text: string) {
  const name = fold(clean(text)).replace(/[.,()–—-]/g, ' ').replace(/&/g, ' va ')
    .replace(/\s+/g, ' ').trim().replace(/\bdai hoc\b/g, 'dh')
    .replace(/ (dhdn|dh da nang|udn)$/, '').replace(/^truong /, '').replace(/^dh /, '');
  return schools.find(aliases => aliases.includes(name))?.[0];
}

function identity(row: RecognitionRow) {
  const name = clean(row.fullName);
  return {
    name, hint: fold(name), code: clean(row.studentCode), group: clean(row.className),
    school: schoolCode(row.school),
  };
}

export function matchCityRows(rows: RecognitionRow[], candidates: RecognitionCandidate[]): RecognitionPreview['matches'] {
  const pool = candidates.map(c => ({ ...identity(c), id: c.applicationId }));
  const selected = new Set<string>();
  return rows.map(row => {
    const { name, hint, code, group, school } = identity(row);
    const possible = pool.filter(c => (code && code === c.code) || (hint && hint === c.hint));
    const candidateIds = possible.map(c => c.id);
    if (!possible.length) return { candidateIds, reason: 'Không tìm thấy hồ sơ đã nộp phù hợp.' };

    if (!code && (!name || !group || group === '22clc1' || !school)) {
      return { candidateIds, reason: 'Cần kiểm tra họ tên, lớp và trường để chọn hồ sơ.' };
    }
    const exact = possible.filter(c => code ? c.code === code :
      c.name === name && c.group === group && c.school === school);
    if (exact.length > 1) return { candidateIds, reason: 'Có nhiều hồ sơ trùng thông tin. Vui lòng chọn hồ sơ.' };
    const match = exact[0];
    if (!match || (name && name !== match.name) || (group && group !== match.group) ||
        (row.school.trim() && (!school || school !== match.school))) {
      return { candidateIds, reason: 'Thông tin chưa khớp. Vui lòng kiểm tra và chọn đúng hồ sơ.' };
    }
    if (!code && match.code) {
      const sameCode = pool.filter(c => c.code === match.code);
      if (sameCode.length > 1) return { candidateIds: sameCode.map(c => c.id), reason: 'Có nhiều hồ sơ cùng MSSV.' };
    }
    if (selected.has(match.id)) return { candidateIds: [], reason: 'Trùng hồ sơ đã chọn ở dòng trước.' };
    selected.add(match.id);
    return { selectedId: match.id, candidateIds: [match.id] };
  });
}
