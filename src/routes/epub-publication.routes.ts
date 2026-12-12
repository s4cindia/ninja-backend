/**
 * EPUB publication settings and build history routes (EPUB-from-certified-
 * PDF Phase 2, PRs E and G). Read: also team reviewers. Edit (the cover
 * included): owner, ADMIN or the owner's Team Leader; confirming is further
 * limited to the Team Leader or an ADMIN (in the service).
 */

import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { authorizeJobForReview, authorizeJobForTeamLeaderAction } from '../middleware/authorize-job.middleware';
import { validate } from '../middleware/validate.middleware';
import { rateLimiters } from '../middleware/rate-limit.middleware';
import { epubCoverConfirmSchema, epubCoverUploadUrlSchema, updateEpubMetadataSchema } from '../schemas/epub-publication.schemas';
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

/** POST /api/v1/pdf/:jobId/epub-cover/upload-url -- step 1 of 2: presigned PUT (JPEG or PNG). */
router.post(
  '/:jobId/epub-cover/upload-url',
  authenticate,
  authorizeJobForTeamLeaderAction,
  rateLimiters.styleGuideUpload,
  validate(epubCoverUploadUrlSchema),
  (req, res) => epubPublicationController.getCoverUploadUrl(req, res),
);

/** POST /api/v1/pdf/:jobId/epub-cover/confirm -- step 2 of 2: validate and make it the cover. */
router.post(
  '/:jobId/epub-cover/confirm',
  authenticate,
  authorizeJobForTeamLeaderAction,
  validate(epubCoverConfirmSchema),
  (req, res) => epubPublicationController.confirmCoverUpload(req, res),
);

/** DELETE /api/v1/pdf/:jobId/epub-cover -- back to page 1 rendered. */
router.delete(
  '/:jobId/epub-cover',
  authenticate,
  authorizeJobForTeamLeaderAction,
  (req, res) => epubPublicationController.resetCover(req, res),
);

/** GET /api/v1/pdf/:jobId/epub-build */
router.get(
  '/:jobId/epub-build',
  authenticate,
  authorizeJobForReview,
  (req, res) => epubPublicationController.getBuild(req, res),
);

export default router;
