/**
 * PAC's own per-category report breakdown: passed / warned / failed counts
 * for each of the 11 categories its report lists. Shared by both external
 * PAC report confirm endpoints (job-native and Comparison Study trial), so
 * the two stay in lockstep.
 *
 * Stored as-is in the report row's nullable `categories` column. The flat
 * `fail` total is still what certification reads; categories are display
 * detail and never feed the gate.
 */

import { z } from 'zod';

export const PAC_CATEGORY_KEYS = [
  'pdf_syntax',
  'fonts',
  'content',
  'embedded_files',
  'natural_language',
  'structure_elements',
  'structure_tree',
  'role_mapping',
  'alternative_descriptions',
  'metadata',
  'document_settings',
] as const;

export type PacCategoryKey = (typeof PAC_CATEGORY_KEYS)[number];

const count = z.number().int().nonnegative();

export const pacCategoryCountSchema = z.object({
  key: z.enum(PAC_CATEGORY_KEYS),
  passed: count,
  warned: count,
  failed: count,
});

/** At most one row per category; a repeated key is rejected rather than silently merged. */
export const pacCategoriesSchema = z
  .array(pacCategoryCountSchema)
  .max(PAC_CATEGORY_KEYS.length)
  .refine((rows) => new Set(rows.map((r) => r.key)).size === rows.length, {
    message: 'Each PAC category may appear only once',
  });

// A type alias (not an interface) so it is assignable to Prisma's JSON input type.
export type PacCategoryCount = {
  key: PacCategoryKey;
  passed: number;
  warned: number;
  failed: number;
};
