import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Search, X } from 'lucide-react';
import type {
  RecognitionCandidate, RecognitionPreview, RecognitionResult, RecognitionRow,
} from '@5tot/contracts/cityRecognition';
import { Button } from '../components/buttons/Button';
import { BackendApiError } from '../shared/api/httpClient';
import { CityRecognitionInput } from './CityRecognitionInput';
import { recognitionApi, recognitionRows, searchCandidates, type DecisionAction } from './cityRecognition';

type Decision = { action: DecisionAction; candidates: (RecognitionCandidate & { warning?: string })[] };
type Row = ReturnType<typeof recognitionRows>[number];

const stateLabel = {
  ready: 'Đã chuyển chính thức', waiting: 'Chờ trường chuyển', conflict: 'Cần xác nhận lại',
  already: 'Đã đạt 5/5', protected: 'Cần kiểm tra', excluded: 'Ngoài lô đã chuyển',
};

function Identity({ student }: { student: RecognitionRow }) {
  return (
    <div className="min-w-0 break-words">
      <p className="font-semibold text-[#0F2335]">{student.fullName || 'Chưa có họ tên'}</p>
      <p className="text-[12px] text-[#526B7C]">
        {[student.studentCode && 'MSSV ' + student.studentCode, student.className, student.school].filter(Boolean).join(' · ')}
      </p>
    </div>
  );
}

function PickStudent({ source, preview, index, onPick }: {
  source: RecognitionRow; preview: RecognitionPreview; index: number; onPick: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const suggestions = preview.matches[index]?.candidateIds || [];
  const candidates = searchCandidates(preview.candidates, query, suggestions);
  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-[#DCE7EE] bg-[#F8FBFD] p-3">
        <p className="text-xs text-[#526B7C] mb-1">Dòng {index + 1} trong danh sách Thành phố</p>
        <Identity student={source} />
      </div>
      <p>Đối chiếu MSSV, lớp và trường trước khi chọn. Nếu chưa xác minh được, hãy bỏ qua dòng này.</p>
      <div className="relative">
        <Search size={16} className="absolute top-3 left-3 text-[#526B7C]" />
        <input autoFocus type="search" aria-label="Tìm hồ sơ trên cổng" value={query}
          onChange={event => setQuery(event.target.value)} placeholder="Tìm theo họ tên, MSSV, lớp, trường hoặc mã hồ sơ"
          className="w-full rounded-lg border border-[#DCE7EE] py-2.5 pl-10 pr-2 focus:border-[#0D78AE]" />
      </div>
      {!candidates.length && <p>Không có hồ sơ phù hợp.</p>}
      <ul className="divide-y divide-[#DCE7EE]">
        {candidates.map(c => (
          <li key={c.applicationId} className="flex items-center justify-between gap-3 py-2">
            <div>
              <Identity student={c} />
              <span className="text-xs text-[#526B7C]">
                {c.applicationId} · {stateLabel[c.state]} {suggestions.includes(c.applicationId) && ' · Gợi ý'}
              </span>
            </div>
            <Button size="sm" onClick={() => onPick(c.applicationId)}>Chọn hồ sơ</Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RecognitionDecision({ candidates, action }: Decision) {
  const single = candidates[0];
  const waiting = candidates.filter(c => c.state === 'waiting').length;
  const warnings = candidates.filter(c => c.warning);
  return (
    <div className="space-y-3">
      {action === 'undo' ? (
        <p>Hoàn tác sẽ khôi phục kết quả xét trước đó và mở lại các yêu cầu bổ sung đã kết thúc trong lần xác nhận này nếu dữ liệu vẫn khớp. Các minh chứng được giữ nguyên.</p>
      ) : action === 'cancel' ? (
        <p>Hủy chờ sẽ dừng việc tự động xét đạt khi trường chuyển hồ sơ này. Kết quả sơ tuyển vẫn giữ nguyên.</p>
      ) : (
        <>
          <p className="font-semibold">Xác nhận theo kết quả Sinh viên 5 tốt cấp Thành phố của đúng năm học?</p>
          {candidates.length > waiting && <p>{candidates.length - waiting} hồ sơ sẽ được ghi nhận Đạt 5/5 tiêu chí và kết luận Đạt cấp ĐHĐN.</p>}
          {waiting > 0 && <p>{waiting} hồ sơ sẽ chờ trường chuyển chính thức rồi tự động xét đạt nếu đủ điều kiện.</p>}
          <p>Sinh viên sẽ thấy kết quả sau khi Hội đồng công bố.</p>
        </>
      )}
      {warnings.length > 0 && (action === 'confirm' || action === 'conflict') && (
        <div className="rounded-lg bg-amber-50 p-3 text-amber-950 space-y-1">
          <p className="font-semibold">Kiểm tra thông tin của {warnings.length} hồ sơ trước khi xác nhận</p>
          {warnings.map(c => <p key={c.applicationId} className="break-words">
            <strong>{c.fullName} · {c.studentCode || c.applicationId}</strong> · {c.warning}
          </p>)}
        </div>
      )}
      <ul className="rounded-lg border border-[#DCE7EE] divide-y divide-[#DCE7EE]">
        {candidates.map(c => (
          <li key={c.applicationId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <Identity student={c} />
            <span className="text-xs text-[#526B7C]">{c.applicationId} · {stateLabel[c.state]}</span>
          </li>
        ))}
      </ul>
      {action === 'conflict' && (
        <div className="rounded-lg bg-amber-50 p-4 text-amber-950 space-y-2">
          {single.reasons.map((reason, i) => <p key={i} className="font-semibold">{reason}</p>)}
          {!!single.requests.length && (
            <p>Thao tác này sẽ kết thúc {single.requests.length} yêu cầu bổ sung cấp ĐHĐN. Các phản hồi và minh chứng được giữ lại.</p>
          )}
          {single.requests.map(request => (
            <div key={request.id} className="border-t border-amber-200 pt-2 break-words">
              <p className="font-semibold">{request.returned ? 'Sinh viên đã gửi, chờ kiểm tra' : 'Chờ sinh viên bổ sung'}</p>
              <p>{request.message}</p>
              {request.latestResponse && <p className="mt-1">Phản hồi gần nhất · {request.latestResponse}</p>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function RecognitionSelection({ selected, total, onChange }: {
  selected: number; total: number; onChange: (all: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span role="status" className="font-semibold text-[#0F2335]">Đã chọn {selected}/{total} hồ sơ có thể xử lý</span>
      <div className="flex items-center gap-1">
        <Button size="sm" disabled={selected === total} className="enabled:text-[#0D78AE]" onClick={() => onChange(true)}>Chọn tất cả</Button>
        <Button size="sm" variant="quiet" disabled={!selected} onClick={() => onChange(false)}>Bỏ chọn tất cả</Button>
      </div>
    </div>
  );
}

function ReviewRow({ row, disabled, checked, reason, onToggle, onSearch, onDecide }: {
  row: Row; disabled: boolean; checked: boolean; reason?: string;
  onToggle: () => void; onSearch: () => void; onDecide: (decision: Decision) => void;
}) {
  const { source, candidate: c, duplicate, index, result, bulk, conflict } = row;
  const notice = result?.message || (duplicate ? 'Trùng hồ sơ trong danh sách. Chỉ giữ một dòng.'
    : c ? c.reasons.join(' · ') : reason || 'Chưa khớp hồ sơ. Dòng này sẽ được bỏ qua.');
  return (
    <li className="flex items-start gap-3 p-3">
      <div className="flex flex-col items-center w-6 text-xs text-[#526B7C]">
        {index + 1}
        {bulk && <input type="checkbox" className="mt-2 size-4 accent-[#0D78AE]" disabled={disabled}
          checked={checked} aria-label={'Chọn ' + c?.fullName} onChange={onToggle} />}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 flex-1 min-w-0">
        {source && <div><p className="sm:hidden text-xs text-[#526B7C]">Danh sách Thành phố</p><Identity student={source} /></div>}
        <div className={source ? '' : 'sm:col-span-2'}>
          {source && <p className="sm:hidden text-xs text-[#526B7C]">Hồ sơ ĐHĐN</p>}
          {c && <><Identity student={c} /><p className="text-[11px] text-[#526B7C]">{c.applicationId}</p></>}
          {source && !result && (
            <button type="button" className="font-semibold text-[#0D78AE] hover:underline disabled:opacity-50"
              disabled={disabled} onClick={onSearch}>{c ? 'Đổi hồ sơ' : 'Chọn hồ sơ'}</button>
          )}
        </div>
        <div className="space-y-1">
          <p className={`font-semibold ${conflict || duplicate || result?.status === 'error' ? 'text-amber-800' : 'text-[#0F2335]'}`}>
            {result ? ({ recognized: 'Đã ghi nhận Đạt', skipped: 'Đã bỏ qua', error: 'Chưa lưu được', waiting: 'Đã lưu chờ', cancelled: 'Đã hủy chờ', undone: 'Đã hoàn tác' })[result.status]
              : duplicate ? 'Trùng hồ sơ' : !c ? row.manual ? 'Cần chọn hồ sơ' : 'Tạm bỏ qua'
              : c.pending && (c.state === 'waiting' || (source && c.state === 'ready')) ? 'Đã lưu chờ' : stateLabel[c.state]}
          </p>
          {notice && <p className="text-xs text-[#526B7C] break-words">{notice}</p>}
          {c?.warning && !result && <p className="text-xs font-semibold text-amber-800 break-words">{c.warning}</p>}
          {conflict && c && <Button size="sm" disabled={disabled}
            onClick={() => onDecide({ action: 'conflict', candidates: [c] })}>Xem và xác nhận</Button>}
          {c?.canUndo && !result && <Button size="sm" disabled={disabled}
            onClick={() => onDecide({ action: 'undo', candidates: [c] })}>Hoàn tác kết quả</Button>}
          {c?.pending && c.canCancel && !result && !source && <Button size="sm" variant="quiet" disabled={disabled}
            onClick={() => onDecide({ action: 'cancel', candidates: [c] })}>Hủy chờ</Button>}
        </div>
      </div>
    </li>
  );
}

const titles = { confirm: 'Xác nhận danh sách', conflict: 'Cần xác nhận lại', cancel: 'Hủy chờ trường chuyển', undo: 'Hoàn tác kết quả' };

export default function CityRecognitionDialog({ onClose }: { onClose: (refresh: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<RecognitionPreview | null>(null);
  const [sources, setSources] = useState<RecognitionRow[] | null>(null);
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [unchecked, setUnchecked] = useState<number[]>([]);
  const [picker, setPicker] = useState<number | null>(null);
  const [savedView, setSavedView] = useState<'waiting' | 'undo'>('waiting');
  const [reason, setReason] = useState('');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [results, setResults] = useState<RecognitionResult[]>([]);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'manual' | 'conflict' | 'ignored'>('all');

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => { content.current?.scrollTo(0, 0); }, [preview, decision, picker, filter, error, busy]);
  const list = preview ? recognitionRows(preview, sources, picks, results).filter(row =>
    sources || (savedView === 'waiting' ? row.candidate?.pending : row.candidate?.canUndo)
  ) : [];
  const eligible = list.filter(row => row.bulk);
  const selected = eligible.filter(row => !unchecked.includes(row.index)).map(row => row.candidate!);
  const groups = {
    all: list,
    manual: list.filter(row => row.manual),
    conflict: list.filter(row => row.conflict),
    ignored: list.filter(row => row.ignored),
  };
  const labels = { all: 'Tất cả', manual: 'Cần chọn hồ sơ', conflict: 'Cần xác nhận lại', ignored: 'Tạm bỏ qua' };
  const shown = groups[filter];
  const back = () => {
    setError('');
    if (picker !== null) setPicker(null);
    else if (decision) setDecision(null);
    else setPreview(null);
  };
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(e instanceof BackendApiError && e.status >= 400 && e.status < 500
        ? e.message : 'Không thể xác minh dữ liệu. Hãy kiểm tra kết nối và đối chiếu lại trước khi xác nhận.');
    } finally {
      setBusy(false);
    }
  }
  function load(rows: RecognitionRow[] | null, view: 'waiting' | 'undo' = 'waiting') {
    void run(async () => {
      const data = rows ? await recognitionApi.preview(rows) : await recognitionApi.pending();
      setSavedView(view);
      setSources(rows);
      setPreview(data);
      setPicks({});
      setUnchecked(data.matches.flatMap((match, index) => match.warning ? [index] : []));
      setResults([]);
      setFilter('all');
    });
  }
  function decide(current: Decision) {
    void run(async () => {
      setChanged(true);
      setProgress(0);
      try {
        await recognitionApi.decide(current.action, current.candidates, reason, updates => {
          setResults(prev => [...prev, ...updates]);
          setProgress(n => n + updates.length);
        });
      } finally {
        setDecision(null);
        setFilter('all');
      }
    });
  }
  function pick(id: string) {
    if (picker === null) return;
    setPicks(prev => ({ ...prev, [picker]: id }));
    setUnchecked(prev => prev.filter(i => i !== picker));
    setPicker(null);
    setFilter('all');
  }

  const title = decision ? titles[decision.action] : picker !== null ? 'Chọn đúng hồ sơ'
    : preview ? sources ? 'Kiểm tra kết quả đối chiếu' : 'Quản lý xác nhận' : 'Đối chiếu danh sách';
  return (
    <dialog ref={dialog} aria-labelledby="recognition-title" onCancel={e => {
      e.preventDefault();
      if (!busy) decision || picker !== null ? back() : onClose(changed);
    }} className="m-auto w-[min(960px,96vw)] max-w-none max-h-[92dvh] overflow-hidden rounded-2xl bg-white text-[13px] text-[#172A3A] shadow-xl backdrop:bg-[#071C30]/50">
      <div className="max-h-[92dvh] flex flex-col">
        <header className="flex items-center justify-between gap-2 border-b border-[#DCE7EE] px-5 py-4">
          <div>
            <p className="text-xs text-[#0D78AE] font-semibold">Sinh viên 5 tốt cấp Thành phố{preview && ' · Năm học ' + preview.season}</p>
            <h2 id="recognition-title" className="mt-1 text-lg font-bold text-[#0F2335]">{title}</h2>
          </div>
          <Button variant="quiet" size="sm" aria-label="Đóng" disabled={busy} onClick={() => onClose(changed)}><X size={18} /></Button>
        </header>
        <div ref={content} className="overflow-y-auto overscroll-contain px-4 sm:px-5 py-4 space-y-3">
          {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-red-800">{error}</p>}
          <div hidden={!!preview} className="space-y-3">
            <CityRecognitionInput onPreview={load} busy={busy} />
            <div className="flex flex-wrap gap-2 justify-between items-center">
              <p>Cổng chỉ đối chiếu hồ sơ đã nộp.</p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy} size="sm" onClick={() => load(null)}>Hồ sơ đã lưu chờ</Button>
                <Button disabled={busy} size="sm" onClick={() => load(null, 'undo')}>Kết quả có thể hoàn tác</Button>
              </div>
            </div>
          </div>
          {decision ? (
            <>
              {busy && <p role="status" className="rounded-lg bg-[#F0F7FB] p-3">Đang xử lý {progress}/{decision.candidates.length} hồ sơ. Vui lòng giữ trang này mở.</p>}
              <RecognitionDecision {...decision} />
              {decision.action === 'undo' && (
                <label className="block font-semibold">Lý do hoàn tác
                  <textarea required maxLength={500} value={reason} disabled={busy} rows={3} onChange={e => setReason(e.target.value)}
                    placeholder="Nhập lý do trước khi xác nhận, tối đa 500 ký tự" className="mt-1 block w-full rounded-lg border border-[#DCE7EE] px-3 py-2 font-normal" />
                </label>
              )}
            </>
          ) : picker !== null && sources && preview ? (
            <PickStudent source={sources[picker]} preview={preview} index={picker} onPick={pick} />
          ) : preview && (
            <>
              {!sources && (
                <div className="flex flex-wrap gap-2">
                  {(['waiting', 'undo'] as const).map(view => (
                    <button key={view} type="button" aria-pressed={savedView === view} onClick={() => {
                      setSavedView(view);
                      setFilter('all');
                    }} className="px-3 py-2 border-b-2 border-transparent font-semibold aria-pressed:border-[#0D78AE] aria-pressed:text-[#0D78AE]">
                      {view === 'waiting' ? 'Hồ sơ đã lưu chờ' : 'Kết quả có thể hoàn tác'}
                    </button>
                  ))}
                </div>
              )}
              {results.length > 0 && (
                <div role="status" className="rounded-lg bg-[#F0F7FB] p-3">
                  {(['recognized', 'waiting', 'cancelled', 'undone'] as const).flatMap((status, i) => {
                    const count = results.filter(r => r.status === status).length;
                    return count ? [['Đã ghi nhận Đạt', 'Đã lưu chờ', 'Đã hủy chờ', 'Đã hoàn tác'][i] + ' ' + count] : [];
                  }).join(' · ')}
                  {results.some(r => r.status === 'skipped' || r.status === 'error') && (
                    <p className="mt-1 text-amber-800">Một số hồ sơ chưa được xử lý. Kiểm tra lý do bên dưới và đối chiếu lại.</p>
                  )}
                </div>
              )}
              {!list.length ? <p>{savedView === 'undo' ? 'Chưa có kết quả do bạn xác nhận đủ điều kiện hoàn tác.' : 'Chưa có hồ sơ đã lưu chờ.'}</p> : (
                <>
                  {savedView === 'waiting' && <div className="flex flex-wrap gap-2">
                    {(['all', 'manual', 'conflict', 'ignored'] as const).filter(key => sources || key === 'all' || key === 'conflict').map(key => (
                      <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}
                        className="px-3 py-1.5 rounded-lg font-semibold bg-[#EEF4F8] aria-pressed:bg-[#0D78AE] aria-pressed:text-white">
                        {labels[key]} {groups[key].length}
                      </button>
                    ))}
                  </div>}
                  <p className="text-[#526B7C]">{savedView === 'undo'
                    ? 'Bạn có thể hoàn tác kết quả mình đã xác nhận nếu Hội đồng chưa công bố và hồ sơ chưa thay đổi.'
                    : 'Sau khi bạn bấm Xác nhận Đạt, hồ sơ đã chuyển được xét ngay. Hồ sơ còn lại được lưu chờ và tự động xét đạt khi trường chuyển chính thức nếu đủ điều kiện.'}</p>
                  {!shown.length ? <p>Không có hồ sơ trong nhóm này.</p> : (
                    <div className="border rounded-xl border-[#DCE7EE]">
                      <div className="hidden sm:flex gap-3 bg-[#F3F8FB] p-3 rounded-t-xl font-semibold text-[#526B7C]">
                        <span className="w-6 text-center">STT</span>
                        <div className="grid flex-1 grid-cols-3 gap-2">
                          {sources && <span>Danh sách Thành phố</span>}
                          <span className={sources ? '' : 'col-span-2'}>Hồ sơ trên cổng ĐHĐN</span><span>Trạng thái</span>
                        </div>
                      </div>
                      <ul className="divide-y divide-[#DCE7EE]">
                        {shown.map(row => <ReviewRow key={row.index} row={row} disabled={busy}
                          reason={picks[row.index] === '' ? 'Bạn đã bỏ qua dòng này.' : preview.matches[row.index]?.reason} checked={!unchecked.includes(row.index)}
                          onToggle={() => setUnchecked(prev => prev.includes(row.index) ? prev.filter(i => i !== row.index) : [...prev, row.index])}
                          onSearch={() => setPicker(row.index)} onDecide={next => { setReason(''); setDecision(next); }} />)}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
        {preview && (
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DCE7EE] px-5 py-3">
            <Button disabled={busy} size="sm" variant="quiet" iconLeading={<ArrowLeft size={14} />} onClick={back}>Quay lại</Button>
            {decision ? (
              <Button size="sm" variant={decision.action === 'cancel' || decision.action === 'undo' ? 'danger' : 'primary'} isLoading={busy}
                disabled={decision.action === 'undo' && !reason.trim()}
                className={`h-auto min-h-9 whitespace-normal! ${decision.action === 'confirm' || decision.action === 'conflict' ? 'enabled:bg-[#0D78AE]' : ''}`} onClick={() => decide(decision)}>
                {decision.action === 'undo' ? 'Xác nhận hoàn tác' : decision.action === 'cancel' ? 'Xác nhận hủy chờ' : decision.action === 'conflict' && decision.candidates[0].requests.length
                  ? 'Xác nhận Đạt và kết thúc yêu cầu bổ sung' : 'Xác nhận Đạt'}
              </Button>
            ) : picker !== null ? <Button size="sm" onClick={() => pick('')}>Bỏ qua dòng này</Button> : (
              <>
                {(sources || !!eligible.length) && <div className="max-md:order-first max-md:w-full">
                  <RecognitionSelection selected={selected.length} total={eligible.length}
                    onChange={all => setUnchecked(all ? [] : eligible.map(r => r.index))} />
                </div>}
                {!!selected.length && <Button size="sm" variant="primary" className="enabled:bg-[#0D78AE]" iconLeading={<Check size={15} />}
                  onClick={() => setDecision({ action: 'confirm', candidates: selected })}>
                  Kiểm tra {selected.length} hồ sơ đã chọn
                </Button>}
                {!selected.length && <Button size="sm" onClick={() => onClose(changed)}>Đóng</Button>}
              </>
            )}
          </footer>
        )}
      </div>
    </dialog>
  );
}
