import type { UnitProgressReport } from '@5tot/contracts';
import { z } from 'zod';
import { apiRequest } from '../../shared/api/httpClient';

const count = z.number().int().nonnegative();
const counts = z.object({
  drafts: count,
  submitted: count,
  schoolReviewing: count,
  schoolReviewed: count,
  readyToForward: count,
  forwarded: count,
  universityReceived: count,
  universityProcessing: count,
  decided: count,
  recognized: count,
});

const report = z.object({
  seasonId: z.string().min(1),
  seasonCode: z.string().min(1),
  seasonName: z.string().min(1),
  units: z.array(z.object({
    unitId: z.string().min(1),
    unitName: z.string().min(1),
    tracks: z.object({
      INDIVIDUAL: counts,
      COLLECTIVE: counts,
      WHITE_BIRD: counts,
    }),
  })),
});

const response = z.object({ success: z.literal(true), data: report });

export async function loadUnitProgress(): Promise<UnitProgressReport> {
  return response.parse(await apiRequest<unknown>('/api/v2/portal/staff/unit-progress')).data;
}
