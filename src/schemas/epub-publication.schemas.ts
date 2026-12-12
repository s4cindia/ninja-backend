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
    confirmCover: z.literal(true).optional(),
  }).strict().refine(
    (b) => Object.values(b).some((v) => v !== undefined),
    { message: 'Provide at least one field to change or confirm' },
  ),
};

export type UpdateEpubMetadataBody = z.infer<typeof updateEpubMetadataSchema['body']>;

// ─── Cover (PR G) ────────────────────────────────────────────────────────

const coverFileName = z.string().min(1).max(255).regex(/\.(jpe?g|png)$/i, 'The cover must be a .jpg, .jpeg or .png file');

export const epubCoverUploadUrlSchema = {
  params: jobParams,
  body: z.object({ filename: coverFileName }).strict(),
};

export const epubCoverConfirmSchema = {
  params: jobParams,
  body: z.object({
    // Returned by upload-url; selects this upload's own staging key.
    uploadId: z.string().uuid('uploadId must be the value returned by upload-url'),
    originalFileName: coverFileName,
  }).strict(),
};

export type EpubCoverUploadUrlBody = z.infer<typeof epubCoverUploadUrlSchema['body']>;
export type EpubCoverConfirmBody = z.infer<typeof epubCoverConfirmSchema['body']>;
