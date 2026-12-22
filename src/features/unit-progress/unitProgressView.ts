import type { UnitProgressCounts, UnitProgressRow, UnitProgressTrack } from '@5tot/contracts';

export type UnitProgressSelection = UnitProgressTrack | 'ALL';

const emptyCounts: UnitProgressCounts = {
  drafts: 0,
  submitted: 0,
  schoolReviewing: 0,
  schoolReviewed: 0,
  readyToForward: 0,
  forwarded: 0,
  universityReceived: 0,
  universityProcessing: 0,
  decided: 0,
  recognized: 0,
};
const countKeys = Object.keys(emptyCounts) as (keyof UnitProgressCounts)[];

function sumCounts(values: UnitProgressCounts[]): UnitProgressCounts {
  const sums = Object.fromEntries(countKeys.map((key) => [
    key,
    values.reduce((sum, value) => sum + value[key], 0),
  ]));
  return { ...emptyCounts, ...sums };
}

export function getUnitProgressView(units: UnitProgressRow[], selection: UnitProgressSelection) {
  const rows = units.map((unit) => ({
    ...unit,
    counts: selection === 'ALL' ? sumCounts(Object.values(unit.tracks)) : unit.tracks[selection],
  }));
  return { rows, totals: sumCounts(rows.map((row) => row.counts)) };
}
