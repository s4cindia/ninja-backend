/**
 * EPUB publication settings and build history routes (EPUB-from-certified-
 * PDF Phase 2, PR E). Read: also team reviewers. Edit: owner, ADMIN or the
 * owner's Team Leader; confirming is further limited to the Team Leader or
 * an ADMIN (in the service).
 */

import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { authorizeJobForReview, authorizeJobForTeamLeaderAction } from '../middleware/authorize-job.middleware';
import { validate } from '../middleware/validate.middleware';
import { updateEpubMetadataSchema } from '../schemas/epub-publication.schemas';
import { epubPublicationController } from '../controllers/epub-publication.controller';

const router = Router();

/** GET /api/v1/pdf/:jobId/epub-metadata */
router.get(
  '/:jobId/epub-metadata',
  authenticate,
  authorizeJobForReview,
  (req, res) => epubPublicationController.getMetadata(req, res),
);

/** PUT /api/v1/pdf/:jobId/epub-metadata */
router.put(
  '/:jobId/epub-metadata',
  authenticate,
  authorizeJobForTeamLeaderAction,
  validate(updateEpubMetadataSchema),
  (req, res) => epubPublicationController.updateMetadata(req, res),
);

/** GET /api/v1/pdf/:jobId/epub-build */
router.get(
  '/:jobId/epub-build',
  authenticate,
  authorizeJobForReview,
  (req, res) => epubPublicationController.getBuild(req, res),
);

export default router;
