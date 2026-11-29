/**
 * EPUB release controller (EPUB-from-certified-PDF, B5). Thin: the rules
 * live in epub-release.service.ts. AppError details pass through so a 422
 * EPUB_RELEASE_BLOCKED carries its full problem list.
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { getEpubReleaseState, releaseEpub, withdrawEpubRelease } from '../services/epub-from-pdf/epub-release.service';
import type { ReleaseEpubBody, WithdrawEpubReleaseBody } from '../schemas/epub-release.schemas';

function sendError(res: Response, err: unknown, fallbackMessage: string, logLabel: string): Response {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: { code: err.code, message: err.message, details: err.details ?? null },
    });
  }
  logger.error(`[EpubRelease] ${logLabel} failed`, err as Error);
  return res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: fallbackMessage, details: null },
  });
}

const actorOf = (req: AuthenticatedRequest) => ({ id: req.user!.id, role: req.user!.role, tenantId: req.user!.tenantId });

export class EpubReleaseController {
  /** GET /api/v1/pdf/:jobId/epub-release -- state, and what stops this viewer releasing. */
  async getState(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const state = await getEpubReleaseState(req.params.jobId, actorOf(req));
      return res.status(200).json({ success: true, data: state });
    } catch (err) {
      return sendError(res, err, 'Failed to load EPUB release', 'getState');
    }
  }

  /** POST /api/v1/pdf/:jobId/epub-release */
  async release(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const body = req.body as ReleaseEpubBody;
      const state = await releaseEpub(req.params.jobId, actorOf(req), { checklist: body.checklist, notes: body.notes });
      return res.status(201).json({ success: true, data: state });
    } catch (err) {
      return sendError(res, err, 'Failed to release the EPUB', 'release');
    }
  }

  /** POST /api/v1/pdf/:jobId/epub-release/withdraw */
  async withdraw(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { reason } = req.body as WithdrawEpubReleaseBody;
      await withdrawEpubRelease(req.params.jobId, actorOf(req), reason);
      return res.status(200).json({ success: true, data: { withdrawn: true } });
    } catch (err) {
      return sendError(res, err, 'Failed to withdraw the EPUB release', 'withdraw');
    }
  }
}

export const epubReleaseController = new EpubReleaseController();
