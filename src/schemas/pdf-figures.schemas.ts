/**
 * PDF Figures Validation Schemas
 */

import { z } from 'zod';

export const getFiguresSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
  }),
};

export const updateFigureAltSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
    ref: z.string().min(1, 'Figure ref is required'),
  }),
  body: z.object({
    alt: z.string().min(1, 'alt is required'),
    longDescription: z.string().optional(),
  }),
};

/** PUT /pdf/:jobId/figure-reviews/:imageId/decision (D7): database only. */
export const figureReviewDecisionSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
    imageId: z.string().regex(/^(?:img|figure)_p\d+_[\w.-]+$/, 'Figure image id is required'),
  }),
  body: z.object({
    decision: z.enum(['kept', 'dismissed']),
  }).strict(),
};

/** PUT /pdf/:jobId/figures/:ref/short-alt (PR J): database only. */
export const updateFigureShortAltSchema = {
  params: z.object({
    jobId: z.string().min(1, 'Job ID is required'),
    ref: z.string().min(1, 'Figure ref is required'),
  }),
  body: z.object({
    shortAlt: z.string().min(1, 'shortAlt is required'),
  }).strict(),
};
