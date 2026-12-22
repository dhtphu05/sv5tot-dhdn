import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectCityColumns, mapCityRows, parseCityPaste, readCityWorkbook } from '../staff/cityRecognitionSheet';

const an = {fullName: 'Nguyễn An', studentCode: '', className: '24A', school: 'ĐH Sư phạm'};

test('finds reordered headers after decision titles, skips blanks, accepts a missing student code column', () => {
  const table = detectCityColumns(parseCityPaste(
    'DANH SÁCH SINH VIÊN 5 TỐT\r\n(Kèm theo quyết định)\n\n STT\tĐƠN VỊ\tHọ và tên\tLớp sinh hoạt\n' +
    '1\tĐH Sư phạm\t" Nguyễn\nAn "\t24A\r\n\t\t\t\r\n'
  ));
  assert.deepEqual(table.columns, {fullName: 2, studentCode: -1, className: 3, school: 1});
  assert.deepEqual(mapCityRows(table).rows, [an]);
});

test('reads name, class and school pasted without headings and preserves same-name students', () => {
  const table = detectCityColumns(parseCityPaste('Nguyễn An\t24A\tĐH Sư phạm\nNguyễn An\t24B\tĐH Sư phạm'));
  assert.deepEqual(mapCityRows(table).rows, [an, {...an, className: '24B'}]);
});

test('supports manual column assignment and preserves leading zeroes in a student code', () => {
  const table = detectCityColumns([['MSSV', 'Họ tên sinh viên', 'Ký hiệu', 'Trường / Đơn vị'], ['0012', 'Nguyễn An', '24A', 'ĐH Sư phạm']]);
  assert.deepEqual(mapCityRows({...table, columns: {...table.columns, className: 2}}).rows, [{...an, studentCode: '0012'}]);
  assert.match(mapCityRows({...table, columns: {...table.columns, className: 1}}).error, /trùng/i);
});

test('retains incomplete records, requires a name or student code and enforces the 500 student limit', () => {
  const table = detectCityColumns([['Mã số sinh viên'], [12345], [null]]);
  assert.deepEqual(mapCityRows(table).rows, [{fullName: '', studentCode: '12345', school: '', className: ''}]);
  assert.match(mapCityRows({...table, columns: {...table.columns, studentCode: -1}}).error, /MSSV/);
  const input = Array.from({length: 500}, (_, index) => ['Học viên ' + index]);
  assert.equal(mapCityRows(detectCityColumns(input)).rows.length, 500);
  assert.match(mapCityRows(detectCityColumns([...input, ['Học viên 501']])).error, /500/);
  assert.match(mapCityRows(detectCityColumns([['Họ tên', 'MSSV']])).error, /chưa có/i);
});

test('does not silently guess between two student code columns', () => {
  const table = detectCityColumns([['Họ và tên', 'Mã SV', 'MSSV'], ['Nguyễn An', '1', '2']]);
  assert.equal(table.columns.studentCode, -1);
  assert.equal(mapCityRows(table).rows[0].studentCode, '');
  assert.match(mapCityRows(table).error, /MSSV/);
  const mapped = mapCityRows({...table, columns: {...table.columns, studentCode: 2}});
  assert.equal(mapped.rows[0].studentCode, '2');
  assert.equal(mapped.error, '');
  const duplicateNames = detectCityColumns([['Họ tên', 'Họ và tên'], ['An', 'Bình']]);
  assert.equal(duplicateNames.hasHeader, true);
  assert.match(mapCityRows(duplicateNames).error, /Họ và tên/);
});

test('reads a real multi-sheet Excel file and preserves text student codes', async () => {
  const { generateXlsxBinary } = await import('../staff/export/exportGenerators');
  const { REPORT_COLUMNS_CATALOG: cols } = await import('../staff/export/exportTypes');
  const { STAFF_DEMO_USERS } = await import('../staff/fixtures/staffDataset');
  const bytes = generateXlsxBinary({
    report: {label: 'Danh sách'},
    columns: [cols.stt, cols.studentName, cols.studentCode, cols.institutionName],
    rows: [{studentName: an.fullName, studentCode: '0012', institutionName: an.school}],
    scopeLabel: '', filterSummaryLabel: '', exporter: STAFF_DEMO_USERS.SCHOOL_OFFICER, exportedAt: '',
  });
  const sheets = await readCityWorkbook(new File([bytes.buffer as ArrayBuffer], 'list.xlsx'));
  assert.deepEqual(sheets.map(sheet => sheet.sheet), ['Danh sách', 'Thông tin xuất']);
  assert.deepEqual(mapCityRows(detectCityColumns(sheets[0].data)).rows, [{...an, studentCode: '0012', className: ''}]);
  await assert.rejects(readCityWorkbook(new File(['not excel'], 'wrong.xls')), /xlsx/);
  await assert.rejects(readCityWorkbook(new File(['not excel'], 'wrong.xlsx')), /đọc/);
});

test('rejects cells above the API field limit', () => {
  assert.match(mapCityRows(detectCityColumns([['A'.repeat(201)]])).error, /200/);
});

test('offers file or paste without a template and waits for valid rows before preview', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CityRecognitionInput } = await import('../staff/CityRecognitionInput.tsx');
  const html = renderToStaticMarkup(createElement(CityRecognitionInput, {busy: false, onPreview: () => assert.fail()}));
  assert.match(html, /accept="\.xlsx"/);
  assert.match(html, /<textarea/);
  assert.match(html, /MSSV/);
  assert.match(html, /<button[^>]+disabled/);
});

test('shows mapped data, caps the visible sample, and escapes untrusted pasted values', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { RecognitionColumnPreview } = await import('../staff/CityRecognitionInput');
  const table = detectCityColumns([['Họ tên', 'Lớp'], ['<script>'], ['An'], ['Bình'], ['BeyondSample'], ['', '24B']]);
  const html = renderToStaticMarkup(createElement(RecognitionColumnPreview, {
    table, rows: mapCityRows(table).rows, onChange: () => assert.fail(),
  }));
  assert.match(html, /3 trong 4/);
  assert.match(html, /Bỏ qua 1 dòng/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /Cột 2 · Lớp/);
  assert.doesNotMatch(html, /<script>|BeyondSample/);
});

test('recognizes standard numbered lists without a header and prevents a code being mistaken for numbering', () => {
  const table = detectCityColumns([[1, an.fullName, an.className, an.school], [2, 'Nguyễn Bình', '24B', an.school]]);
  assert.deepEqual(mapCityRows(table).rows[0], an);
  assert.equal(detectCityColumns([[1234, an.fullName, an.className, an.school]]).columns.fullName, 0);
});

test('puts the Excel template download before upload and keeps the option to paste', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CityRecognitionInput } = await import('../staff/CityRecognitionInput');
  const html = renderToStaticMarkup(createElement(CityRecognitionInput, {busy: false, onPreview: () => assert.fail()}));
  assert.match(html, /Tải file Excel mẫu.*Điền danh sách.*Tải lên.*<textarea/);
});

test('downloads a blank, text-formatted Excel sheet and maps its four columns after filling it in', async () => {
  const { cityRecognitionTemplate } = await import('../staff/cityRecognitionTemplate');
  const template = cityRecognitionTemplate();
  const xml = new TextDecoder().decode(template);
  assert.match(xml, /<col min="4" max="4"[^>]*style="3"/);
  assert.match(xml, /<xf numFmtId="49"[^>]*applyNumberFormat="1"/);
  const sheets = await readCityWorkbook(new File([template.buffer as ArrayBuffer], 'Mau.xlsx'));
  assert.equal(sheets.length, 1);
  const {data} = sheets[0];
  const empty = detectCityColumns(data);
  assert.deepEqual(empty.labels, ['Họ và tên', 'Lớp', 'Trường / Đơn vị', 'MSSV']);
  assert.deepEqual(empty.rows, []);
  assert.equal(mapCityRows(empty).rows.length, 0);
  const filled = detectCityColumns([...data, [an.fullName, an.className, an.school, '0012'], ['Nguyễn Bình', '24B', an.school, null]]);
  assert.deepEqual(mapCityRows(filled), {
    rows: [{...an, studentCode: '0012'}, {...an, fullName: 'Nguyễn Bình', className: '24B'}], error: '',
  });
});
