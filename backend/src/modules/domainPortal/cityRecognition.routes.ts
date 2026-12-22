import type { Router } from 'express';
import { z } from 'zod';
import type { SessionService } from '../sessions/session.service';
import { ApiError } from '../../shared/errors/apiError';
import { asyncHandler } from '../../shared/http/asyncHandler';
import { createAuthMiddleware } from '../../shared/middleware/authMiddleware';
import { requireRole } from '../../shared/middleware/requireRole';
import { cityPreview, decideCityRecognitions } from './cityRecognition.service';

const field = z.string().trim().max(200);
const row = z.object({ fullName: field, studentCode: field, school: field, className: field })
  .strict().refine(value => value.fullName || value.studentCode);
const preview = z.object({ rows: z.array(row).min(1).max(500) }).strict();
const token = z.string().min(1).max(300);
const single = z.array(token).length(1);
const schemas = {
  confirm: z.object({ tokens: z.array(token).min(1).max(500), confirmConflict: z.boolean().optional() })
    .strict().refine(value => !value.confirmConflict || value.tokens.length === 1),
  cancel: z.object({ tokens: single, confirmConflict: z.literal(false).optional() }).strict(),
  undo: z.object({ tokens: single, reason: z.string().trim().min(1).max(500) }).strict(),
};

export function registerCityRecognitionRoutes(router: Router, sessions: SessionService) {
  const prefix = '/individual/city-recognition';
  router.use(prefix, createAuthMiddleware(sessions, { requireSignedToken: true, validateSession: true }),
    requireRole('CITY_OFFICER'), (_req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      next();
    });
  router.get(prefix + '/pending', asyncHandler(async (req, res) => {
    res.json({ success: true, data: await cityPreview(req.actor!.userId) });
  }));
  router.post(prefix + '/preview', asyncHandler(async (req, res) => {
    const parsed = preview.safeParse(req.body);
    if (!parsed.success) throw ApiError.badRequest('Kiểm tra họ tên hoặc MSSV. Mỗi lần đối chiếu từ 1 đến 500 dòng.');
    res.json({ success: true, data: await cityPreview(req.actor!.userId, parsed.data.rows) });
  }));
  for (const action of ['confirm', 'cancel', 'undo'] as const) {
    router.post(prefix + '/' + action, asyncHandler(async (req, res) => {
      const parsed = schemas[action].safeParse(req.body);
      if (!parsed.success) throw ApiError.badRequest('Vui lòng kiểm tra lại danh sách và nội dung xác nhận.');
      const actor = { id: req.actor!.userId, name: req.actor!.fullName };
      const input = parsed.data;
      const data = await decideCityRecognitions(actor, [...new Set(input.tokens)], action,
        'confirmConflict' in input && !!input.confirmConflict, 'reason' in input ? input.reason : undefined);
      res.json({ success: true, data });
    }));
  }
}
