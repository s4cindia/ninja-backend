/**
 * Certification controller (EPUB-from-certified-PDF, B3a). Thin: the
 * rules live in certification.service.ts. AppError details are passed
 * through so a 422 CERTIFICATION_BLOCKED carries its full problem list.
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { logger } from '../lib/logger';
import { AppError } from '../utils/app-error';
import { certifyJob, getCertificationState, revokeCertification } from '../services/certification/certification.service';
import { getCurrentRemediatedFileHash } from '../services/certification/remediated-file-hash';
import { canTakeTeamLeaderAction } from '../utils/authorization';
import { requestEpubGenerationSafely } from '../services/epub-from-pdf/epub-generation.service';
import type { CertifyJobBody, RevokeCertificationBody } from '../schemas/certification.schemas';

function sendError(res: Response, err: unknown, fallbackMessage: string, logLabel: string): Response {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: { code: err.code, message: err.message, details: err.details ?? null },
    });
  }
  logger.error(`[Certification] ${logLabel} failed`, err as Error);
  return res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: fallbackMessage, details: null },
  });
}

export class CertificationController {
  /** POST /api/v1/pdf/:jobId/certification */
  async certify(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const body = req.body as CertifyJobBody;
      const cert = await certifyJob(req.params.jobId, {
        certifiedById: req.user!.id,
        attestations: body.attestations,
        acrobatNotes: body.acrobatNotes,
        acrobatWaivers: body.acrobatWaivers,
        pacPdfUaErrors: body.pacPdfUaErrors,
        pacWaivers: body.pacWaivers,
      });
      // Certifying starts the EPUB build when one was requested (B4). Not
      // awaited, and never fails the certification.
      void requestEpubGenerationSafely(req.params.jobId, 'certification', req.user!.id);
      return res.status(201).json({ success: true, data: cert });
    } catch (err) {
      return sendError(res, err, 'Failed to certify', 'certify');
    }
  }

  /**
   * GET /api/v1/pdf/:jobId/certification -- re-validates the active one
   * first. Also returns, for the certification UI:
   *   - currentRemediatedSha256: the job's remediated PDF as it is now (null
   *     if none), to tell evidence made against an earlier version;
   *   - viewerCanAct: whether this viewer may certify/revoke and manage the
   *     evidence (owner, ADMIN or the owner's Team Leader).
   */
  async get(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const jobId = req.params.jobId;
      // State first: it may hash the PDF, which warms the cache for the read below.
      const state = await getCertificationState(jobId);
      const [current, viewerCanAct] = await Promise.all([
        getCurrentRemediatedFileHash(jobId),
        canTakeTeamLeaderAction(jobId, { id: req.user!.id, role: req.user!.role, tenantId: req.user!.tenantId }),
      ]);
      return res.status(200).json({
        success: true,
        data: { ...state, currentRemediatedSha256: current?.sha256 ?? null, viewerCanAct },
      });
    } catch (err) {
      return sendError(res, err, 'Failed to load certification', 'get');
    }
  }

  /** POST /api/v1/pdf/:jobId/certification/revoke */
  async revoke(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { reason } = req.body as RevokeCertificationBody;
      await revokeCertification(req.params.jobId, req.user!.id, reason);
      return res.status(200).json({ success: true, data: { revoked: true } });
    } catch (err) {
      return sendError(res, err, 'Failed to revoke certification', 'revoke');
    }
  }
}

export const certificationController = new CertificationController();
