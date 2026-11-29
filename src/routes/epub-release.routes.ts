/**
 * EPUB release routes (EPUB-from-certified-PDF, B5).
 * Release/withdraw pass authorizeJobForTeamLeaderAction (owner, ADMIN or
 * the owner's Team Leader); the service then narrows release itself to the
 * owner's Team Leader or an ADMIN who did not certify the PDF. Read: also
 * team reviewers.
 */

import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { authorizeJobForReview, authorizeJobForTeamLeaderAction } from '../middleware/authorize-job.middleware';
import { validate } from '../middleware/validate.middleware';
import { releaseEpubSchema, withdrawEpubReleaseSchema } from '../schemas/epub-release.schemas';
import { epubReleaseController } from '../controllers/epub-release.controller';

const router = Router();

/** POST /api/v1/pdf/:jobId/epub-release/withdraw -- registered before the bare path. */
router.post(
  '/:jobId/epub-release/withdraw',
  authenticate,
  authorizeJobForTeamLeaderAction,
  validate(withdrawEpubReleaseSchema),
  (req, res) => epubReleaseController.withdraw(req, res),
);

/** POST /api/v1/pdf/:jobId/epub-release */
router.post(
  '/:jobId/epub-release',
  authenticate,
  authorizeJobForTeamLeaderAction,
  validate(releaseEpubSchema),
  (req, res) => epubReleaseController.release(req, res),
);

/** GET /api/v1/pdf/:jobId/epub-release */
router.get(
  '/:jobId/epub-release',
  authenticate,
  authorizeJobForReview,
  (req, res) => epubReleaseController.getState(req, res),
);

export default router;
