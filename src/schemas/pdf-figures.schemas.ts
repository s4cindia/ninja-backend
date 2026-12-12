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
