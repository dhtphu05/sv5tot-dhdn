import { useRef, useState } from 'react';
import { ArrowRight, Download, FileSpreadsheet } from 'lucide-react';
import { downloadCityRecognitionTemplate } from './cityRecognitionTemplate';
import type { RecognitionRow } from '@5tot/contracts/cityRecognition';
import { cityFields, titles, detectCityColumns, mapCityRows, parseCityPaste, readCityWorkbook } from './cityRecognitionSheet';

type Props = {busy: boolean; onPreview: (rows: RecognitionRow[]) => void};
const selectStyle = 'mt-1 w-full rounded-lg border border-[#DCE7EE] bg-white p-2 font-normal text-[#0F2335]';

export function CityRecognitionInput({onPreview, busy}: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState('');
  const [sheets, setSheets] = useState<Awaited<ReturnType<typeof readCityWorkbook>>>([]);
  const [table, setTable] = useState(() => detectCityColumns([]));
  const [reading, setReading] = useState(false);
  const [inputError, setInputError] = useState('');
  const {rows, error} = mapCityRows(table);
  const warning = inputError || (table.labels.length || sheets.length ? error : '');

  function changeText(value: string) {
    setSheets([]);
    setPaste(value);
    setInputError('');
    setTable(detectCityColumns(parseCityPaste(value)));
  }

  async function loadFile(file: File) {
    changeText('');
    setReading(true);
    try {
      const workbook = await readCityWorkbook(file);
      setSheets(workbook);
      setTable(detectCityColumns(workbook[0].data));
    } catch (cause) {
      setInputError(cause instanceof Error ? cause.message : 'Không đọc được tệp Excel.');
    } finally {
      setReading(false);
    }
  }

  return (
    <fieldset disabled={reading || busy} className="min-w-0 space-y-4 text-sm text-[#0F2335]">
      <ol className="grid gap-4 rounded-xl border border-[#DCE7EE] bg-[#F5F9FC] p-4 md:grid-cols-[auto_1fr_auto] md:gap-6">
        <li>
          <p className="mb-2 font-semibold">1. Tải mẫu</p>
          <button type="button" onClick={downloadCityRecognitionTemplate}
            className="flex items-center gap-2 rounded-lg bg-[#0D78AE] px-4 py-2.5 font-semibold text-white hover:bg-[#075D8B]">
            <Download size={17} /> Tải file Excel mẫu
          </button>
        </li>
        <li>
          <p className="mb-2 font-semibold">2. Điền danh sách</p>
          <p className="text-[#526B7C]">Ghi họ tên, lớp và trường của từng sinh viên đạt cấp Thành phố đúng năm học. Có thể bỏ trống MSSV.</p>
        </li>
        <li>
          <p className="mb-2 font-semibold">3. Tải lên</p>
          <input ref={picker} type="file" hidden accept=".xlsx" onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void loadFile(file);
          }} />
          <button type="button" onClick={() => picker.current?.click()}
            className="flex items-center gap-2 rounded-lg border border-[#0D78AE] bg-white px-4 py-2.5 font-semibold text-[#0D78AE] hover:bg-sky-50">
            <FileSpreadsheet size={17} />{reading ? 'Đang đọc…' : sheets.length ? 'Đổi tệp Excel' : 'Chọn tệp Excel (.xlsx)'}
          </button>
        </li>
      </ol>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        {sheets.length ? <>
          <label className="min-w-0 flex-1 font-medium">Trang tính
            <select className={selectStyle} onChange={event => setTable(detectCityColumns(sheets[Number(event.target.value)].data))}>
              {sheets.map(({sheet}, i) => <option key={i} value={i}>{sheet}</option>)}
            </select>
          </label>
          <button type="button" onClick={() => changeText('')} className="font-medium text-[#0D78AE]">Dán danh sách khác</button>
        </> : <>
          <span className="text-[#526B7C]">Hoặc dán danh sách</span>
          <textarea rows={2} aria-label="Dán danh sách" value={paste} onChange={event => changeText(event.target.value)}
            placeholder="Dán các cột Họ và tên, Lớp, Trường từ Excel hoặc Google Sheets"
            className="w-full min-w-0 rounded-lg border border-[#DCE7EE] p-3 text-sm sm:flex-1" />
        </>}
      </div>
      {table.labels.length > 0 && <RecognitionColumnPreview table={table} rows={rows} onChange={setTable} />}
      {warning && <p role="alert" className="text-red-700">{warning}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs text-[#526B7C]">Tối đa 500 sinh viên mỗi lần. Bước này chưa ghi kết quả.</span>
        <button type="button" disabled={Boolean(error || inputError) || busy || reading} onClick={() => onPreview(rows)}
          className="flex items-center gap-2 rounded-lg bg-[#0D78AE] px-4 py-2.5 font-semibold text-white disabled:opacity-50">
          {busy ? 'Đang đối chiếu…' : 'Đối chiếu danh sách'} <ArrowRight size={16} />
        </button>
      </div>
    </fieldset>
  );
}

type Table = ReturnType<typeof detectCityColumns>;
export function RecognitionColumnPreview({table, rows, onChange}: {
  table: Table;
  rows: RecognitionRow[];
  onChange: (table: Table) => void;
}) {
  return (
    <>
      <p className="text-xs text-[#526B7C]">
        {table.hasHeader ? 'Đã nhận diện tiêu đề.' : 'Chưa nhận diện được tiêu đề.'} Kiểm tra các cột trước khi đối chiếu.
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {cityFields.map(field => (
          <label key={field} className="min-w-0 font-medium">{titles[field]}
            <select className={selectStyle} value={table.columns[field]} onChange={event =>
              onChange({...table, columns: {...table.columns, [field]: Number(event.target.value)}})}>
              <option value={-1}>Bỏ qua</option>
              {table.labels.map((label, index) => <option key={index} value={index}>Cột {index + 1} · {label.slice(0, 50)}</option>)}
            </select>
          </label>
        ))}
      </div>
      {table.rows.length > rows.length && <p className="text-xs text-amber-800">
        Bỏ qua {table.rows.length - rows.length} dòng thiếu cả họ tên và MSSV.
      </p>}
      {rows.length > 0 && <div className="overflow-x-auto rounded-lg border border-[#DCE7EE]">
        <table className="w-full text-left text-xs">
          <caption className="bg-[#F5F9FC] px-3 py-2 text-left text-[#526B7C]">
            Xem trước {Math.min(3, rows.length)} trong {rows.length} sinh viên
          </caption>
          <thead><tr>{cityFields.map(field => <th key={field} className="px-3 py-2">{titles[field]}</th>)}</tr></thead>
          <tbody>{rows.slice(0, 3).map((row, i) => <tr key={i} className="border-t border-[#DCE7EE]">
            {cityFields.map(field => <td key={field} className="px-3 py-2 break-words">{row[field] || '—'}</td>)}
          </tr>)}</tbody>
        </table>
      </div>}
    </>
  );
}
