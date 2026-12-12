/**
 * EPUB publication settings and build history (EPUB-from-certified-PDF
 * Phase 2, PR E). Thin: the rules live in epub-publication.service.ts.
 *
 *   GET /pdf/:jobId/epub-metadata -- creators, publisher, hazards, summary,
 *       cover and print ISBN, with prefills, confirmations and the release
 *       rules they decide.
 *   PUT /pdf/:jobId/epub-metadata -- edit any of them and/or confirm
 *       (confirmPublication, confirmHazards, confirmCover).
 *   POST /pdf/:jobId/epub-cover/upload-url, POST .../confirm -- upload the
 *       publisher's cover (PR G); DELETE /pdf/:jobId/epub-cover -- back to
 *       page 1. Each answers the new metadata state plus coverChange
 *       ({ rebuildRequired, message }): a changed cover reaches the EPUB
 *       only with a rebuild.
 *   GET /pdf/:jobId/epub-build -- the latest build (status, stage, issues,
 *       stats, features) and every earlier one.
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { getEpubBuildState, getEpubMetadata, updateEpubMetadata } from '../services/epub-from-pdf/epub-publication.service';
import { confirmEpubCoverUpload, getEpubCoverUploadUrl, resetEpubCoverToPdfPage } from '../services/epub-from-pdf/epub-cover.service';
import type { EpubCoverConfirmBody, EpubCoverUploadUrlBody, UpdateEpubMetadataBody } from '../schemas/epub-publication.schemas';

function sendError(res: Response, err: unknown, fallbackMessage: string, logLabel: string): Response {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: { code: err.code, message: err.message, details: err.details ?? null },
    });
  }
  logger.error(`[EpubPublication] ${logLabel} failed`, err as Error);
  return res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: fallbackMessage, details: null },
  });
}

const actorOf = (req: AuthenticatedRequest) => ({ id: req.user!.id, role: req.user!.role });

export class EpubPublicationController {
  async getMetadata(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      return res.status(200).json({ success: true, data: await getEpubMetadata(req.params.jobId, actorOf(req)) });
    } catch (err) {
      return sendError(res, err, 'Failed to load EPUB metadata', 'getMetadata');
    }
  }

  async updateMetadata(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const body = req.body as UpdateEpubMetadataBody;
      return res.status(200).json({ success: true, data: await updateEpubMetadata(req.params.jobId, actorOf(req), body) });
    } catch (err) {
      return sendError(res, err, 'Failed to update EPUB metadata', 'updateMetadata');
    }
  }

  async getCoverUploadUrl(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { filename } = req.body as EpubCoverUploadUrlBody;
      return res.status(200).json({ success: true, data: await getEpubCoverUploadUrl(req.params.jobId, filename) });
    } catch (err) {
      return sendError(res, err, 'Failed to generate the cover upload URL', 'getCoverUploadUrl');
    }
  }

  async confirmCoverUpload(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const coverChange = await confirmEpubCoverUpload(req.params.jobId, req.body as EpubCoverConfirmBody);
      const state = await getEpubMetadata(req.params.jobId, actorOf(req));
      return res.status(200).json({ success: true, data: { ...state, coverChange } });
    } catch (err) {
      return sendError(res, err, 'Failed to confirm the cover upload', 'confirmCoverUpload');
    }
  }

  async resetCover(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const coverChange = await resetEpubCoverToPdfPage(req.params.jobId);
      const state = await getEpubMetadata(req.params.jobId, actorOf(req));
      return res.status(200).json({ success: true, data: { ...state, coverChange } });
    } catch (err) {
      return sendError(res, err, 'Failed to reset the cover', 'resetCover');
    }
  }

  async getBuild(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      return res.status(200).json({ success: true, data: await getEpubBuildState(req.params.jobId) });
    } catch (err) {
      return sendError(res, err, 'Failed to load EPUB builds', 'getBuild');
    }
  }
}

export const epubPublicationController = new EpubPublicationController();
