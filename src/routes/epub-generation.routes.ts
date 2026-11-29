/**
 * EPUB generation routes (EPUB-from-certified-PDF, B4).
 * Generate (retry/regenerate): owner, ADMIN or the owner's Team Leader
 * (authorizeJobForTeamLeaderAction). Read: also team reviewers.
 */

import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { authorizeJobForReview, authorizeJobForTeamLeaderAction } from '../middleware/authorize-job.middleware';
import { epubGenerationController } from '../controllers/epub-generation.controller';

const router = Router();

/** GET /api/v1/pdf/:jobId/epub-generation */
router.get(
  '/:jobId/epub-generation',
  authenticate,
  authorizeJobForReview,
  (req, res) => epubGenerationController.getState(req, res),
);

/** POST /api/v1/pdf/:jobId/epub-generation */
router.post(
  '/:jobId/epub-generation',
  authenticate,
  authorizeJobForTeamLeaderAction,
  (req, res) => epubGenerationController.generate(req, res),
);

export default router;
