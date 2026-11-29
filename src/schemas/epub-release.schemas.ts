/**
 * EPUB release endpoint schemas (EPUB-from-certified-PDF, B5). Structural
 * only; the release rules are checked by epub-release.service.ts so every
 * unmet one is reported together.
 */

import { z } from 'zod';

const jobParams = z.object({ jobId: z.string().min(1, 'Job ID is required') });

export const releaseEpubSchema = {
  params: jobParams,
  body: z.object({
    checklist: z.object({
      aceReportReviewed: z.literal(true, { message: 'Confirm the Ace report was reviewed' }),
      epubSpotChecked: z.literal(true, { message: 'Confirm the EPUB was spot-checked in a reading system' }),
      accessibilityMetadataChecked: z.literal(true, { message: 'Confirm the accessibility summary and metadata were checked' }),
      isbnIsEpubEdition: z.literal(true, { message: "Confirm the ISBN is the EPUB edition's own ISBN, not the print or PDF one" }),
    }).strict(),
    notes: z.string().max(2000).optional(),
  }).strict(),
};

export const withdrawEpubReleaseSchema = {
  params: jobParams,
  body: z.object({
    reason: z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(1000),
  }).strict(),
};

export type ReleaseEpubBody = z.infer<typeof releaseEpubSchema['body']>;
export type WithdrawEpubReleaseBody = z.infer<typeof withdrawEpubReleaseSchema['body']>;
