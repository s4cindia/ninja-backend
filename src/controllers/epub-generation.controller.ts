/**
 * EPUB generation controller (EPUB-from-certified-PDF, B4). Thin: the gate
 * lives in epub-generation.service.ts.
 *
 *   GET  /pdf/:jobId/epub-generation -- gate state (requested, certified,
 *        converter available, blockers) for the "Generate EPUB" control.
 *   POST /pdf/:jobId/epub-generation -- retry/regenerate. Builds start on
 *        their own when the job is certified or the flag is switched on;
 *        this is the manual path. 202 when started; 422
 *        EPUB_GENERATION_BLOCKED with the blockers when not requested or not
 *        certified; 501 EPUB_CONVERTER_NOT_AVAILABLE until Phase 1.
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { getEpubGenerationState, requestEpubGeneration } from '../services/epub-from-pdf/epub-generation.service';

function sendError(res: Response, err: unknown, fallbackMessage: string, logLabel: string): Response {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: { code: err.code, message: err.message, details: err.details ?? null },
    });
  }
  logger.error(`[EpubGeneration] ${logLabel} failed`, err as Error);
  return res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: fallbackMessage, details: null },
  });
}

export class EpubGenerationController {
  async getState(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const state = await getEpubGenerationState(req.params.jobId);
      return res.status(200).json({ success: true, data: state });
    } catch (err) {
      return sendError(res, err, 'Failed to load EPUB generation state', 'getState');
    }
  }

  async generate(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { started, state } = await requestEpubGeneration(req.params.jobId, 'manual', req.user!.id);
      if (started) return res.status(202).json({ success: true, data: { started: true, state } });

      const gateBlockers = state.blockers.filter((b) => b.code !== 'CONVERTER_NOT_AVAILABLE');
      if (gateBlockers.length > 0) {
        throw new AppError(
          `EPUB generation blocked: ${gateBlockers.map((b) => b.message).join(' ')}`,
          422,
          'EPUB_GENERATION_BLOCKED',
          { blockers: gateBlockers },
        );
      }
      throw new AppError('EPUB generation is not available yet', 501, 'EPUB_CONVERTER_NOT_AVAILABLE');
    } catch (err) {
      return sendError(res, err, 'Failed to start EPUB generation', 'generate');
    }
  }
}

export const epubGenerationController = new EpubGenerationController();
