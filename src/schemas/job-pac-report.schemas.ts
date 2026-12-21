/**
 * Job External PAC Report Validation Schemas
 *
 * Zod schemas for the job-native external-PAC-report-upload endpoints
 * (upload-url / confirm), mirroring comparison-study.routes.ts's
 * pacReportUploadUrlBodySchema/pacReportConfirmBodySchema field-for-field --
 * same shape, just reachable by any job owner instead of admin-only.
 */

import { z } from 'zod';
import { pacCategoriesSchema } from './pac-categories.schemas';

export const jobPacReportUploadUrlSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
  }),
  body: z.object({
    filename: z.string().min(1),
    contentType: z.string().default('application/pdf'),
  }),
};

export const jobPacReportConfirmSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
  }),
  body: z.object({
    // From the upload-url response. Optional only while clients from before
    // the staging/confirmed split are still around (the service logs a
    // warning for each confirm without it).
    uploadId: z.string().uuid().optional(),
    originalFileName: z.string().min(1),
    mimeType: z.string().min(1),
    summary: z
      .object({
        pass: z.number().int().nonnegative().optional(),
        fail: z.number().int().nonnegative().optional(),
        untested: z.number().int().nonnegative().optional(),
        humanRequired: z.number().int().nonnegative().optional(),
        notApplicable: z.number().int().nonnegative().optional(),
        // PAC's per-category breakdown. Stored for display; `fail` stays the gate's number.
        categories: pacCategoriesSchema.optional(),
      })
      .default({}),
  }),
};

/** Confirm for the optional WCAG report. Counts are read from the file; none are accepted here. */
export const jobPacWcagReportConfirmSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
  }),
  body: z.object({
    uploadId: z.string().uuid(),
    originalFileName: z.string().min(1),
    mimeType: z.string().min(1),
  }),
};

export type JobPacWcagReportConfirmBody = z.infer<typeof jobPacWcagReportConfirmSchema['body']>;
export type JobPacReportUploadUrlBody = z.infer<typeof jobPacReportUploadUrlSchema['body']>;
export type JobPacReportConfirmBody = z.infer<typeof jobPacReportConfirmSchema['body']>;
