/**
 * 5TOT ĐHĐN — School Forwarding Batch Zod Schemas (Backend V2)
 */

import { z } from 'zod';

// A saved draft may have nulls for metadata that the school did not fill in.
const optionalText = z.string().nullish().transform(value => value ?? undefined);
const decisionFields = {
  decisionNumber: optionalText,
  decisionTitle: optionalText,
  decisionDate: optionalText,
  signedByName: optionalText,
  signedByTitle: optionalText,
};

export const SaveBatchDraftSchema = z.object({
  seasonId: z.string().min(1, 'seasonId là bắt buộc'),
  selectedApplicationIds: z.array(z.string()).default([]),
  forwardingNote: z.string().optional(),
  decisionMetadata: z.object(decisionFields).optional(),
});

export const MAX_DECISION_FILE_BYTES = 20 * 1024 * 1024;
export const DECISION_PDF_PREFIX = 'data:application/pdf;base64,';

export const AttachDecisionDocumentSchema = z.object({
  seasonId: z.string().min(1, 'seasonId là bắt buộc'),
  ...decisionFields,
  fileId: z.string().min(1, 'fileId là bắt buộc'),
  fileName: z.string().min(1, 'fileName là bắt buộc').refine((name) => name.toLowerCase().endsWith('.pdf'), {
    message: 'Văn bản quyết định chính thức phải là tệp định dạng PDF (.pdf)',
  }),
  fileSize: z.number().int().positive('fileSize phải > 0').max(MAX_DECISION_FILE_BYTES, 'Dung lượng tệp tối đa là 20MB'),
  fileUrl: z.string().startsWith(DECISION_PDF_PREFIX),
});

export const ConfirmBatchForwardingSchema = z.object({
  seasonId: z.string().min(1, 'seasonId là bắt buộc'),
  idempotencyKey: z.string().optional(),
  forwardingNote: z.string().optional(),
});
