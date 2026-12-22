import type { RecognitionRow } from '@5tot/contracts/cityRecognition';
import type { SheetData } from 'read-excel-file/universal-single-thread';

export const cityFields = ['fullName', 'className', 'school', 'studentCode'] as const;
export const titles = {fullName: 'Họ và tên', className: 'Lớp', school: 'Trường / Đơn vị', studentCode: 'MSSV'};

export async function readCityWorkbook(file: File) {
  if (!/\.xlsx$/i.test(file.name)) throw new Error('Vui lòng chọn tệp Excel .xlsx hoặc dán các cột.');
  if (file.size > 5 * 1024 * 1024) throw new Error('Tệp vượt quá 5 MB. Vui lòng dán các cột cần đối chiếu.');
  try {
    const { default: readExcel } = await import('read-excel-file/universal-single-thread');
    const sheets = await readExcel(file);
    if (sheets.length) return sheets;
  } catch {
    throw new Error('Không đọc được tệp Excel. Vui lòng kiểm tra tệp hoặc dán các cột.');
  }
  throw new Error('Tệp Excel không có trang tính.');
}

export function parseCityPaste(text: string) {
  // Excel quotes cells containing tabs or line breaks, including wrapped names.
  return text.replace(/\r\n?/g, '\n')
    .replace(/(^|[\t\n])"((?:[^"]|"")*)"(?=\t|\n|$)/g, (_, prefix, value: string) =>
      prefix + value.replace(/""/g, '"').replace(/[\t\n]/g, ' '))
    .split('\n').map(row => row.split('\t'));
}

const headings = {
  fullName: /^(ho( va)? ten( sinh vien| sv)?|ten sinh vien|sinh vien|full name)$/,
  studentCode: /^(mssv|ma( so)? (sv|sinh vien)|student id)$/,
  className: /^(ten )?lop( sinh hoat| hoc| sv| sinh vien)?$|^class$/,
  school: /^(ten )?(truong|don vi|truong don vi|co so)( dao tao)?$|^(school|university)$/,
};

function matchHeaders(cells: string[]) {
  const headers = cells.map(cell => cell.toLowerCase().normalize('NFD')
    .replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim());
  const indexes = (field: keyof RecognitionRow) =>
    headers.flatMap((header, i) => headings[field].test(header) ? [i] : []);
  return {fullName: indexes('fullName'), studentCode: indexes('studentCode'), className: indexes('className'), school: indexes('school')};
}

export function detectCityColumns(input: SheetData) {
  const data = input.map(row => row.map(cell => String(cell ?? '').replace(/\s+/g, ' ').trim()))
    .filter(row => row.some(Boolean));
  const matches = data.slice(0, 20).map(matchHeaders);
  const header = matches.findIndex(({fullName, studentCode}) => fullName.length || studentCode.length);
  const duplicates = cityFields.filter(field => matches[header]?.[field].length > 1);
  const unique = (indexes: number[]) => indexes.length === 1 ? indexes[0] : -1;
  const rows = data.slice(header + 1);
  const width = data.slice(Math.max(0, header)).reduce((max, row) => Math.max(max, row.length), 0);
  const labels = Array.from({length: width}, (_, i) => data[Math.max(0, header)]?.[i] || '');
  const start = width >= 4 && rows.every((row, i) => row[0] === String(i + 1)) ? 1 : 0;
  const columns = header >= 0 ? {
    fullName: unique(matches[header].fullName),
    studentCode: unique(matches[header].studentCode),
    className: unique(matches[header].className),
    school: unique(matches[header].school),
  } : {
    fullName: start,
    className: width > start + 1 ? start + 1 : -1,
    school: width > start + 2 ? start + 2 : -1,
    studentCode: -1,
  };
  return {rows, labels, columns, duplicates, hasHeader: header >= 0};
}

export function mapCityRows({rows: source, columns, duplicates}: ReturnType<typeof detectCityColumns>) {
  const indexes = Object.values(columns).filter(index => index >= 0);
  const rows: RecognitionRow[] = source.map(row => ({
    fullName: row[columns.fullName] || '',
    studentCode: row[columns.studentCode] || '',
    className: row[columns.className] || '',
    school: row[columns.school] || '',
  })).filter(row => row.fullName || row.studentCode);
  const ambiguous = duplicates.find(field => columns[field] < 0);
  let error = '';
  if (ambiguous) error = 'Có nhiều cột ' + titles[ambiguous] + '. Hãy chọn cột cần dùng.';
  else if (new Set(indexes).size < indexes.length) error = 'Các trường đang dùng trùng cột. Hãy chọn lại cột.';
  else if (columns.fullName < 0 && columns.studentCode < 0) error = 'Cần chọn cột họ tên hoặc MSSV.';
  else if (!rows.length) error = 'Chưa có dòng nào chứa họ tên hoặc MSSV.';
  else if (rows.length > 500) error = 'Mỗi lần đối chiếu tối đa 500 sinh viên. Hãy chia nhỏ danh sách.';
  else if (rows.some(row => Object.values(row).some(value => value.length > 200))) {
    error = 'Mỗi ô được chọn chỉ được chứa tối đa 200 ký tự.';
  }
  return {rows, error};
}
