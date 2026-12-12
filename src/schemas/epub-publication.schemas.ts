/**
 * EPUB publication settings schemas (EPUB-from-certified-PDF Phase 2, PR E).
 * Structural only; hazard coherence and the confirmation rules are checked
 * in epub-publication.service.ts.
 */

import { z } from 'zod';
import { ACCESSIBILITY_HAZARDS } from '../services/epub-from-pdf/epub-publication.service';

const jobParams = z.object({ jobId: z.string().min(1, 'Job ID is required') });

export const updateEpubMetadataSchema = {
  params: jobParams,
  body: z.object({
    creators: z.array(z.string().max(200)).max(50).nullable().optional(),
    publisher: z.string().max(200).nullable().optional(),
    hazards: z.array(z.enum(ACCESSIBILITY_HAZARDS)).max(ACCESSIBILITY_HAZARDS.length).nullable().optional(),
    summary: z.string().max(4000).nullable().optional(),
    confirmPublication: z.literal(true).optional(),
    confirmHazards: z.literal(true).optional(),
  }).strict().refine(
    (b) => Object.values(b).some((v) => v !== undefined),
    { message: 'Provide at least one field to change or confirm' },
  ),
};

export type UpdateEpubMetadataBody = z.infer<typeof updateEpubMetadataSchema['body']>;
