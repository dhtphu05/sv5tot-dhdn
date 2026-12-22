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

// Students often enter "Lớp 23_STH3 - Khóa 2023" for the spreadsheet class "23STH3".
function classCode(text: string) {
  return fold(clean(text)).replace(/^lop[ :_-]+/, '')
    .replace(/[ _,:–—-]+(?:khoa[ :]*k?\d{2,4}k?|k\d{2,4})(?: *[-–—] *\d{2,4})?$/, '')
    .replace(/[ _-]/g, '').replace(/^k(?=\d{2}[a-z])/, '');
}

function identity(row: RecognitionRow) {
  const name = clean(row.fullName);
  return {
    name, hint: fold(name), code: clean(row.studentCode), group: classCode(row.className), className: row.className,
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

    // Without a school or MSSV a namesake must be chosen explicitly, even if the class looks closer.
    const exact = possible.filter(c => code ? c.code === code : !school ||
      (c.school === school && (possible.length === 1 || (group && group !== '22clc1' && c.group === group))));
    if (exact.length > 1) return { candidateIds, reason: 'Có nhiều hồ sơ trùng thông tin. Vui lòng chọn hồ sơ.' };
    const match = exact[0];
    if (!match || (code && ((name && name !== match.name) || (group && group !== match.group))) ||
        (row.school.trim() && (!school || school !== match.school))) {
      return { candidateIds, reason: 'Thông tin chưa khớp. Vui lòng kiểm tra và chọn đúng hồ sơ.' };
    }
    if (!code && match.code) {
      const sameCode = pool.filter(c => c.code === match.code);
      if (sameCode.length > 1) return { candidateIds: sameCode.map(c => c.id), reason: 'Có nhiều hồ sơ cùng MSSV.' };
    }
    if (selected.has(match.id)) return { candidateIds: [], reason: 'Trùng hồ sơ đã chọn ở dòng trước.' };
    selected.add(match.id);
    // Older clients precheck every selectedId. Only newer clients display these links and warnings.
    const warnings = [];
    if (!code && name !== match.name) warnings.push('Tên trong danh sách ghi khác dấu (' + row.fullName + ').');
    if (!code && (!group || !match.group || group === '22clc1' || match.group === '22clc1')) {
      warnings.push('Chưa xác minh được lớp. Kiểm tra đúng sinh viên trước khi chọn.');
    } else if (!code && group !== match.group) {
      warnings.push('Khác lớp. Danh sách ghi ' + row.className + ', hồ sơ ghi ' + match.className + '.');
    }
    return warnings.length
      ? { suggestedId: match.id, candidateIds: [match.id], warning: warnings.join(' ') }
      : { selectedId: match.id, candidateIds: [match.id] };
  });
}
