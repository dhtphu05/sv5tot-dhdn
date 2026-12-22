import React, { useEffect, useState } from 'react';
import type { UnitProgressCounts, UnitProgressReport, UnitProgressTrack } from '@5tot/contracts';
import { RefreshCw } from 'lucide-react';
import { Button } from '../../../components/buttons/Button';
import { loadUnitProgress } from '../../../features/unit-progress/unitProgressApi';
import { getUnitProgressView, type UnitProgressSelection } from '../../../features/unit-progress/unitProgressView';
import { isBackendMode } from '../../../shared/config/executionMode';

const trackLabels: Record<UnitProgressTrack, string> = {
  INDIVIDUAL: 'SV5T Cá nhân',
  COLLECTIVE: 'SV5T Tập thể',
  WHITE_BIRD: 'Cánh chim trắng',
};
const tracks = Object.keys(trackLabels) as UnitProgressTrack[];

type Metric = { key: keyof UnitProgressCounts; label: string };

const submissions: Metric[] = [
  { key: 'drafts', label: 'Bản nháp' },
  { key: 'submitted', label: 'Đã nộp' },
];
const schoolReview: Metric[] = [
  { key: 'schoolReviewing', label: 'Đang sơ tuyển' },
  { key: 'schoolReviewed', label: 'Đã sơ tuyển' },
  { key: 'readyToForward', label: 'Đủ điều kiện, chờ chuyển' },
  { key: 'forwarded', label: 'Đã chuyển lên ĐHĐN' },
];
const universityReview: Metric[] = [
  { key: 'universityReceived', label: 'Đã tiếp nhận' },
  { key: 'universityProcessing', label: 'Chờ hoặc đang xử lý' },
  { key: 'decided', label: 'Đã có kết quả' },
  { key: 'recognized', label: 'Được công nhận' },
];

const numberFormat = new Intl.NumberFormat('vi-VN');

function UnitProgressReportView({
  report,
  selection,
}: {
  report: UnitProgressReport;
  selection: UnitProgressSelection;
}) {
  const { rows, totals } = getUnitProgressView(report.units, selection);
  const showSchool = selection === 'ALL' || selection === 'INDIVIDUAL';
  const summaryMetrics: Metric[] = [
    { key: 'submitted', label: 'Đã nộp' },
    ...(showSchool ? [{ key: 'readyToForward', label: 'Đủ điều kiện, chờ chuyển' }] as const : []),
    { key: 'universityReceived', label: 'ĐHĐN đã tiếp nhận' },
    { key: 'decided', label: 'Đã có kết quả' },
  ];
  const groups = [
    { label: 'Nộp hồ sơ', metrics: submissions },
    ...(showSchool ? [{ label: 'Sơ tuyển cấp trường', metrics: schoolReview }] : []),
    { label: 'Xử lý tại ĐHĐN', metrics: universityReview },
  ];
  const metrics = groups.flatMap((group) => group.metrics);

  if (rows.length === 0) {
    return <p className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">Mùa xét này chưa có đơn vị để thống kê.</p>;
  }

  return (
    <>
      <dl className={`grid grid-cols-2 gap-3 ${showSchool ? 'lg:grid-cols-4' : 'lg:grid-cols-3'}`}>
        {summaryMetrics.map((metric) => (
          <div key={metric.key} className="rounded-xl border border-slate-200 bg-white px-4 py-3">
            <dt className="text-sm font-medium text-slate-600">{metric.label}</dt>
            <dd className="mt-1 text-2xl font-bold tabular-nums text-[#0F2335]">{numberFormat.format(totals[metric.key])}</dd>
          </div>
        ))}
      </dl>
      {totals.submitted === 0 && <p className="text-sm text-slate-600">Chưa ghi nhận hồ sơ đã nộp trong phạm vi đang xem.</p>}
      <div role="region" aria-label="Tiến độ hồ sơ theo đơn vị đào tạo" tabIndex={0} className="overflow-x-auto rounded-xl border border-slate-200 bg-white focus-visible:outline-2 focus-visible:outline-[#0B64A0]">
        <table className={`w-full border-collapse text-left text-sm text-[#172B3A] ${showSchool ? 'min-w-[66rem]' : 'min-w-[46rem]'}`}>
          <caption className="sr-only">Tiến độ hồ sơ theo đơn vị đào tạo. Các cột ghi số hồ sơ.</caption>
          <colgroup span={1} />
          {groups.map((group) => <colgroup key={group.label} span={group.metrics.length} />)}
          <thead className="bg-[#EEF4F8] text-[#294554]">
            <tr>
              <th scope="col" rowSpan={2} className="sticky left-0 min-w-48 border-b border-r border-slate-200 bg-[#EEF4F8] px-4 py-3 align-middle">Đơn vị đào tạo</th>
              {groups.map((group) => (
                <th key={group.label} scope="colgroup" colSpan={group.metrics.length} className="border-b border-l border-slate-200 px-3 py-2 text-center font-bold">
                  {group.label}
                </th>
              ))}
            </tr>
            <tr>
              {metrics.map((metric) => (
                <th key={metric.key} scope="col" className="min-w-20 border-b border-slate-200 px-2.5 py-2 text-center text-xs font-medium">{metric.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.unitId} className="border-b border-slate-100 bg-white odd:bg-[#F7FAFC]">
                <th scope="row" className="sticky left-0 border-r border-slate-100 bg-inherit px-4 py-3 font-semibold">{row.unitName}</th>
                {metrics.map((metric) => (
                  <td key={metric.key} className="px-2.5 py-3 text-center tabular-nums">
                    <span className={metric.key === 'submitted' ? 'font-bold text-[#0B64A0]' : undefined}>
                      {numberFormat.format(row.counts[metric.key])}
                    </span>
                    {metric.key === 'submitted' && selection === 'ALL' && row.counts.submitted > 0 && (
                      <dl className="mt-1 space-y-0.5 text-xs text-slate-600">
                        {tracks.map((track) => (
                          <div key={track} className="flex justify-between gap-1.5 whitespace-nowrap">
                            <dt>{trackLabels[track]}</dt>
                            <dd>{numberFormat.format(row.tracks[track].submitted)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot className="bg-[#EEF4F8] font-bold">
            <tr>
              <th scope="row" className="sticky left-0 bg-[#EEF4F8] px-4 py-3">Tổng cộng</th>
              {metrics.map((metric) => (
                <td key={metric.key} className="px-2.5 py-3 text-center tabular-nums">{numberFormat.format(totals[metric.key])}</td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
      {showSchool && <p className="text-xs text-slate-600">Cột sơ tuyển chỉ tính hồ sơ SV5T Cá nhân. Hồ sơ Tập thể và Cánh chim trắng được nộp trực tiếp lên ĐHĐN.</p>}
    </>
  );
}

type LoadState = { status: 'loading' | 'error' } | { status: 'ready'; report: UnitProgressReport };

export function UnitProgressPage() {
  const backendMode = isBackendMode();
  const [selection, setSelection] = useState<UnitProgressSelection>('ALL');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LoadState>({ status: 'loading' });

  useEffect(() => {
    if (!backendMode) return;
    let active = true;
    loadUnitProgress().then(
      (report) => { if (active) setState({ status: 'ready', report }); },
      () => { if (active) setState({ status: 'error' }); },
    );
    return () => { active = false; };
  }, [attempt, backendMode]);

  function refresh() {
    setState({ status: 'loading' });
    setAttempt((previous) => previous + 1);
  }

  return (
    <section aria-labelledby="unit-progress-heading" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 id="unit-progress-heading" className="text-xl font-extrabold text-[#0F2335]">Tiến độ theo đơn vị</h1>
          {backendMode && state.status === 'ready' && (
            <p className="mt-1 text-sm text-slate-600">Mùa đang hoạt động · {state.report.seasonName}</p>
          )}
        </div>
        {backendMode && (
          <Button type="button" size="sm" onClick={refresh} isLoading={state.status === 'loading'} iconLeading={<RefreshCw size={15} aria-hidden="true" />}>
            {state.status === 'error' ? 'Thử lại' : 'Làm mới'}
          </Button>
        )}
      </div>
      {!backendMode && <p className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">Số liệu theo đơn vị có trong cổng ĐHĐN kết nối hệ thống.</p>}
      {backendMode && state.status === 'loading' && <p role="status" className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">Đang tải tiến độ…</p>}
      {backendMode && state.status === 'error' && <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-[#78350F]">Chưa tải được số liệu tiến độ. Vui lòng thử lại.</p>}
      {backendMode && state.status === 'ready' && (
        <>
          <label className="flex w-fit flex-wrap items-center gap-2 text-sm font-medium text-[#294554]">
            Loại hồ sơ
            <select value={selection} onChange={(event) => setSelection(event.target.value as UnitProgressSelection)} className="min-h-9 rounded-lg border border-slate-300 bg-white px-3 pr-8 focus-visible:outline-2 focus-visible:outline-[#0B64A0]">
              <option value="ALL">Tất cả hồ sơ</option>
              {tracks.map((track) => <option key={track} value={track}>{trackLabels[track]}</option>)}
            </select>
          </label>
          <UnitProgressReportView report={state.report} selection={selection} />
        </>
      )}
    </section>
  );
}
