export type UnitProgressTrack = 'INDIVIDUAL' | 'COLLECTIVE' | 'WHITE_BIRD';

export interface UnitProgressCounts {
  drafts: number;
  submitted: number;
  schoolReviewing: number;
  schoolReviewed: number;
  readyToForward: number;
  forwarded: number;
  universityReceived: number;
  universityProcessing: number;
  decided: number;
  recognized: number;
}

export interface UnitProgressRow {
  unitId: string;
  unitName: string;
  tracks: Record<UnitProgressTrack, UnitProgressCounts>;
}

export interface UnitProgressReport {
  seasonId: string;
  seasonCode: string;
  seasonName: string;
  units: UnitProgressRow[];
}
