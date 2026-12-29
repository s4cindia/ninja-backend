/**
 * PDF Figures Routes
 *
 * Certification-reviewer visibility into a job's Figures -- see
 * figure-review.service.ts's header comment for why this exists.
 */

import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { authorizeJob, authorizeJobForReview } from '../middleware/authorize-job.middleware';
import { validate } from '../middleware/validate.middleware';
import { pdfFiguresController } from '../controllers/pdf-figures.controller';
import { getFiguresSchema, updateFigureAltSchema, updateFigureShortAltSchema, figureReviewDecisionSchema } from '../schemas/pdf-figures.schemas';

const router = Router();

/**
 * GET /api/v1/pdf/:jobId/figures
 * Every Figure struct element in the job's current output, with flags
 * (missing/generic/short/onManualReviewList) and edit history.
 */
router.get(
  '/:jobId/figures',
  authenticate,
  authorizeJobForReview,
  validate(getFiguresSchema),
  (req, res, next) => pdfFiguresController.listFigures(req, res, next)
);

/**
 * PUT /api/v1/pdf/:jobId/figures/:ref/alt
 * Writes an operator-edited /Alt (and optional long description) onto one
 * Figure, by its own stable struct-tree ref.
 *
 * @body alt - New short alt text (non-empty, generic text rejected)
 * @body longDescription - Optional fuller description; when present, this
 *   is what actually lands in /Alt (see controller's own doc comment)
 */
router.put(
  '/:jobId/figures/:ref/alt',
  authenticate,
  authorizeJob,
  validate(updateFigureAltSchema),
  (req, res, next) => pdfFiguresController.updateFigureAlt(req, res, next)
);

/**
 * PUT /api/v1/pdf/:jobId/figures/:ref/short-alt
 * Adds or edits the short alt of a figure whose /Alt is exactly its stored
 * long description -- database only: the PDF is not written, so its
 * certification stands. 409 ALT_NOT_LONG_DESCRIPTION when /Alt no longer
 * matches (EPUB-from-PDF Phase 2, PR J).
 *
 * @body shortAlt - The short alt (non-empty, generic text rejected)
 */
router.put(
  '/:jobId/figures/:ref/short-alt',
  authenticate,
  authorizeJob,
  validate(updateFigureShortAltSchema),
  (req, res, next) => pdfFiguresController.updateFigureShortAlt(req, res, next)
);

/**
 * PUT /api/v1/pdf/:jobId/figure-reviews/:imageId/decision
 * Records a person's decision on a figure's open alt-text review (D7),
 * database only: 'kept' for a figure in the PDF, 'dismissed' for an
 * orphaned review. Closes ALT-TEXT-REVIEW-PENDING at the next audit.
 *
 * @body decision - 'kept' | 'dismissed'
 */
router.put(
  '/:jobId/figure-reviews/:imageId/decision',
  authenticate,
  authorizeJob,
  validate(figureReviewDecisionSchema),
  (req, res, next) => pdfFiguresController.decideFigureReview(req, res, next)
);

export default router;
