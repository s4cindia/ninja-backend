/**
 * PDF Remediation Controller
 *
 * Handles HTTP requests for PDF remediation workflow
 */

import { Response } from 'express';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { logger } from '../lib/logger';
import prisma from '../lib/prisma';
import { Prisma } from '@prisma/client';
import type { Job } from '@prisma/client';
import { s3Service } from '../services/s3.service';
import { pdfRemediationService } from '../services/pdf/pdf-remediation.service';
import { pdfAutoRemediationService } from '../services/pdf/pdf-auto-remediation.service';
import { pdfModifierService } from '../services/pdf/pdf-modifier.service';
import { fileStorageService } from '../services/storage/file-storage.service';
import { pdfReauditService } from '../services/pdf/pdf-reaudit.service';
import { PDFName, PDFDict } from 'pdf-lib';
import path from 'path';
import {
  ComparisonService,
  mapFixTypeToChangeType,
  extractWcagCriteria,
  extractWcagLevel,
  extractSeverity,
} from '../services/comparison';
import { remediationCycleLockService } from '../services/pdf/remediation-cycle-lock.service';
import { remediationCycleHistoryService } from '../services/pdf/remediation-cycle-history.service';
import { getActiveReviewBlock } from '../services/team-review/review-gate.service';
import { classifyApplyFailureReason } from '../services/pdf/apply-failure-classification';
import { buildIssueFingerprint } from '../services/pdf/ai-analysis.service';
import { resolveReviewerNames } from './pdf-ai-analysis.controller';
import type { AuditIssue } from '../services/audit/base-audit.service';
import { buildRegressionDetailsJson } from '../services/pdf/regression-details';

const comparisonService = new ComparisonService(prisma);

/**
 * True only for a RECOGNIZED "the remediated file genuinely doesn't exist"
 * signature -- fileStorageService.downloadFile's own custom "File not found
 * in S3: ..." message (thrown when s3GetBuffer resolves null after an S3
 * NoSuchKey/NotFound), or a local ENOENT (from its own fs.readFile fallback,
 * or from getRemediatedFile rethrowing anything that isn't ENOENT already).
 * Anything else -- an S3 AccessDenied/network error, a local EACCES/EIO, a
 * path-traversal rejection -- is a real operational failure, not a missing
 * file, and must be treated as one by the caller (reach the outer 500
 * handler), not silently reported to the user as 404.
 */
function isRemediatedFileNotFoundError(error: unknown): boolean {
  if (error instanceof Error && error.message.startsWith('File not found in S3:')) return true;
  return !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export class PdfRemediationController {
  /**
   * Create a remediation plan from audit results
   * POST /api/v1/pdf/:jobId/remediation/plan
   *
   * @param req - Authenticated request with jobId param
   * @param res - Express response
   */
  async createPlan(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
            details: null,
          },
        });
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found or access denied',
            details: null,
          },
        });
      }

      // Verify job is a PDF audit job
      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_JOB_TYPE',
            message: 'Job is not a PDF accessibility audit',
            details: null,
          },
        });
      }

      // Create remediation plan
      const plan = await pdfRemediationService.createRemediationPlan(jobId);

      return res.status(201).json({
        success: true,
        data: plan,
        error: {
          code: null,
          message: null,
          details: null,
        },
      });
    } catch (error) {
      logger.error('Failed to create remediation plan', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create remediation plan',
          details: null,
        },
      });
    }
  }

  /**
   * Get existing remediation plan
   * GET /api/v1/pdf/:jobId/remediation/plan
   *
   * @param req - Authenticated request with jobId param
   * @param res - Express response
   */
  async getPlan(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
            details: null,
          },
        });
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found or access denied',
            details: null,
          },
        });
      }

      // Retrieve remediation plan
      const plan = await pdfRemediationService.getRemediationPlan(jobId);

      return res.status(200).json({
        success: true,
        data: plan,
        error: {
          code: null,
          message: null,
          details: null,
        },
      });
    } catch (error) {
      logger.error('Failed to retrieve remediation plan', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to retrieve remediation plan',
          details: null,
        },
      });
    }
  }

  /**
   * Update task status
   * PATCH /api/v1/pdf/:jobId/remediation/tasks/:taskId
   *
   * @param req - Authenticated request with jobId and taskId params
   * @param res - Express response
   */
  async updateTaskStatus(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId, taskId } = req.params;
      const { status, errorMessage, notes } = req.body;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
            details: null,
          },
        });
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found or access denied',
            details: null,
          },
        });
      }

      // Update task status
      const result = await pdfRemediationService.updateTaskStatus(
        jobId,
        taskId,
        { status, errorMessage, notes }
      );

      logger.info('Task status updated successfully', {
        jobId,
        taskId,
        status,
        completionPercentage: result.summary?.completionPercentage ?? 0,
      });

      return res.status(200).json({
        success: true,
        data: result,
        error: {
          code: null,
          message: null,
          details: null,
        },
      });
    } catch (error) {
      logger.error('Failed to update task status', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
        taskId: req.params.taskId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update task status',
          details: null,
        },
      });
    }
  }

  /**
   * Execute auto-remediation for a job
   * POST /api/v1/pdf/:jobId/remediation/execute
   *
   * @param req - Authenticated request with jobId param
   * @param res - Express response
   */
  async executeAutoRemediation(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
            details: null,
          },
        });
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found or access denied',
            details: null,
          },
        });
      }

      // Verify job is a PDF audit job
      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_JOB_TYPE',
            message: 'Job is not a PDF accessibility audit',
            details: null,
          },
        });
      }

      // Hold the remediation-cycle lock for this whole legacy auto-fix flow
      // -- it does its own job.output read-modify-write and a storage write,
      // the same hazards apply-fixes/re-audit/AI-analysis cycles already
      // guard against via this lock (see runReauditCycle below). A
      // point-in-time check isn't enough: Auto Mode could acquire, write,
      // and release the lock entirely inside this handler's PDF-processing
      // window, and a mere check would never observe that.
      const lock = await remediationCycleLockService.acquireLock(
        jobId,
        req.user!.id,
        'execute_auto_remediation'
      );
      if (!lock.acquired) {
        return res.status(409).json({
          success: false,
          data: {},
          error: {
            code: 'REMEDIATION_CYCLE_IN_PROGRESS',
            message: 'Another remediation cycle is already in progress for this job.',
            details: { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source },
          },
        });
      }
      const cycleNumber = lock.cycleNumber!;
      const heartbeat = remediationCycleLockService.startHeartbeat(jobId, cycleNumber);

      try {
        // Get original PDF from storage
        const jobInput = job.input as { fileName?: string; fileUrl?: string; size?: number };
        const fileName = jobInput?.fileName || 'document.pdf';

        // Try to get file from storage using jobId (primary method)
        logger.info(`[PDF Remediation] Loading PDF for job ${jobId}, fileName: ${fileName}`);
        let pdfBuffer: Buffer | null = null;

        try {
          // Files are stored by jobId, not URL
          pdfBuffer = await fileStorageService.getFile(jobId, fileName);
        } catch (storageError) {
          logger.error(`[PDF Remediation] Error loading from storage:`, storageError);
        }

        // Fallback: try fileUrl if getFile returned null or failed
        if (!pdfBuffer) {
          const fileUrl = jobInput?.fileUrl;
          if (fileUrl) {
            logger.info(`[PDF Remediation] Fallback: Downloading from ${fileUrl}`);
            try {
              pdfBuffer = await fileStorageService.downloadFile(fileUrl);
            } catch (downloadError) {
              logger.error(`[PDF Remediation] Download failed:`, downloadError);
            }
          }
        }

        // If we still don't have a buffer, return error
        if (!pdfBuffer) {
          logger.error(`[PDF Remediation] Could not find file for job ${jobId}`);
          return res.status(400).json({
            success: false,
            data: {},
            error: {
              code: 'MISSING_FILE',
              message: 'Original PDF file not found in storage',
              details: null,
            },
          });
        }

        // Execute auto-remediation
        const result = await pdfAutoRemediationService.runAutoRemediation(
          pdfBuffer,
          jobId,
          fileName
        );

        // Sanitize result by removing Buffer and converting to plain JSON
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { remediatedPdfBuffer: _buffer, ...sanitizedResult } = result;

        // If successful and we have a remediated PDF, save it to storage
        if (result.success && result.remediatedPdfBuffer) {
          const remediatedFileName = fileName.replace('.pdf', '_remediated.pdf');
          const remediatedFileUrl = await fileStorageService.saveRemediatedFile(
            jobId,
            remediatedFileName,
            result.remediatedPdfBuffer
          );

          logger.info(`[PDF Remediation] Saved remediated PDF to ${remediatedFileUrl}`);

          // Re-fetch immediately before writing rather than reusing the
          // pre-work `job` snapshot -- matches runReauditCycle's own
          // reasoning. The lock held above rules out Auto Mode as a
          // concurrent writer, but re-reading still protects against any
          // other writer of this same job.output blob.
          const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
          const latestOutput = (latestJob?.output as Record<string, unknown> | null) ?? {};

          // Prisma handles JSON serialization automatically for JSONB columns

          // Update job output with remediated file URL
          // Type assertion needed because Prisma's InputJsonValue is strict,
          // but the data is valid JSON that Prisma will serialize correctly
          await prisma.job.update({
            where: { id: jobId },
            data: {
              output: {
                ...latestOutput,
                remediatedFileUrl,
                remediationResult: sanitizedResult,
              } as unknown as Prisma.InputJsonObject,
              updatedAt: new Date(),
            },
          });

          return res.status(200).json({
            success: true,
            data: {
              ...sanitizedResult,
              remediatedFileUrl,
            },
            error: {
              code: null,
              message: null,
              details: null,
            },
          });
        }

        return res.status(200).json({
          success: result.success,
          data: sanitizedResult,
          error: {
            code: null,
            message: null,
            details: null,
          },
        });
      } finally {
        remediationCycleLockService.stopHeartbeat(heartbeat);
        await remediationCycleLockService.releaseLock(jobId, cycleNumber);
      }
    } catch (error) {
      logger.error('Failed to execute auto-remediation', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to execute auto-remediation',
          details: null,
        },
      });
    }
  }

  /**
   * Preview what will change before applying a fix
   * GET /api/v1/pdf/:jobId/remediation/preview/:issueId
   */
  async previewFix(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId, issueId } = req.params;
      const { field, value } = req.query;
      const tenantId = req.user?.tenantId;

      // Validate query parameters
      if (typeof field !== 'string' || !['language', 'title', 'creator', 'metadata'].includes(field)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid or missing field parameter' },
        });
      }

      if (value !== undefined && typeof value !== 'string') {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid value parameter' },
        });
      }

      // Title field requires a non-empty value
      if (field === 'title' && (typeof value !== 'string' || value.trim() === '')) {
        return res.status(400).json({
          success: false,
          error: { message: 'Title value is required and cannot be empty' },
        });
      }

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: { message: 'Authentication required' },
        });
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: { message: 'Job not found' },
        });
      }

      // Ensure this is a PDF job
      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          error: { message: 'Job is not a PDF accessibility job' },
        });
      }

      // Get current PDF file using same pattern as executeAutoRemediation
      const jobInput = job.input as { fileName?: string; fileUrl?: string; size?: number };
      const fileName = jobInput?.fileName || 'document.pdf';

      // Try to get file from storage using jobId
      logger.info(`[PDF Remediation] Loading PDF for preview, job ${jobId}, fileName: ${fileName}`);
      let pdfBuffer: Buffer | null = null;

      try {
        pdfBuffer = await fileStorageService.getFile(jobId, fileName);
      } catch (storageError) {
        logger.error(`[PDF Remediation] Error loading from storage:`, storageError);
      }

      // Fallback: try fileUrl if getFile returned null or failed
      if (!pdfBuffer) {
        const fileUrl = jobInput?.fileUrl;
        if (fileUrl) {
          logger.info(`[PDF Remediation] Fallback: Downloading from ${fileUrl}`);
          try {
            pdfBuffer = await fileStorageService.downloadFile(fileUrl);
          } catch (downloadError) {
            logger.error(`[PDF Remediation] Download failed:`, downloadError);
          }
        }
      }

      // If we still don't have a buffer, return error
      if (!pdfBuffer) {
        logger.error(`[PDF Remediation] Could not find file for job ${jobId}`);
        return res.status(400).json({
          success: false,
          error: { message: 'PDF file not found in storage' },
        });
      }

      // Load PDF and get current value
      const pdfDoc = await pdfModifierService.loadPDF(pdfBuffer);

      let currentValue: string | null = null;
      let proposedValue: string = value || '';

      switch (field) {
        case 'language':
          currentValue = pdfDoc.catalog.get(PDFName.of('Lang'))?.toString() || null;
          proposedValue = proposedValue || 'en-US';
          break;
        case 'title':
          currentValue = pdfDoc.getTitle() || null;
          break;
        case 'creator':
          currentValue = pdfDoc.getCreator() || null;
          proposedValue = proposedValue || 'Ninja Accessibility Tool';
          break;
        case 'metadata': {
          // Read current MarkInfo from catalog
          const markInfo = pdfDoc.catalog.get(PDFName.of('MarkInfo'));
          if (markInfo instanceof PDFDict) {
            const marked = markInfo.get(PDFName.of('Marked'));
            currentValue = marked ? `Marked: ${marked.toString()}` : 'MarkInfo present but Marked not set';
          } else {
            currentValue = 'Not set';
          }
          proposedValue = 'Marked: true';
          break;
        }
        default:
          logger.error(`[PDF Remediation] Unknown field: ${field}`);
          return res.status(400).json({
            success: false,
            error: { message: `Unknown field: ${field}` },
          });
      }

      logger.info(`[PDF Remediation] Previewing ${field} fix for issue ${issueId}`);

      return res.json({
        success: true,
        data: {
          issueId,
          field,
          before: currentValue || '',
          after: proposedValue,
          message: `Will change ${field} from "${currentValue || '(empty)'}" to "${proposedValue}"`,
        },
      });
    } catch (error) {
      logger.error('[PDF Remediation] Preview failed', { error });
      return res.status(500).json({
        success: false,
        error: { message: 'Failed to preview fix' },
      });
    }
  }

  /**
   * Apply a quick fix to a specific issue
   * POST /api/v1/pdf/:jobId/remediation/quick-fix/:issueId
   */
  async applyQuickFix(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId, issueId } = req.params;
      const { field, value } = req.body;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: { message: 'Authentication required' },
        });
      }

      // Verify job exists
      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: { message: 'Job not found' },
        });
      }

      // Ensure this is a PDF job
      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          error: { message: 'Job is not a PDF accessibility job' },
        });
      }

      // Hold the remediation-cycle lock for this whole quick-fix flow -- it
      // writes a remediated file to storage and does a job.output
      // read-modify-write, the same hazards apply-fixes/re-audit/AI-analysis
      // cycles already guard against via this lock. Acquired before the S3
      // write and the change-log entry below so a lock conflict never
      // leaves a half-applied fix (file written, change logged) with the
      // plan task still PENDING (see Codex's review of this file's earlier,
      // check-only version).
      const lock = await remediationCycleLockService.acquireLock(
        jobId,
        req.user!.id,
        'apply_quick_fix'
      );
      if (!lock.acquired) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'REMEDIATION_CYCLE_IN_PROGRESS',
            message: 'Another remediation cycle is already in progress for this job.',
            details: { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source },
          },
        });
      }
      const cycleNumber = lock.cycleNumber!;
      const heartbeat = remediationCycleLockService.startHeartbeat(jobId, cycleNumber);

      try {
        // Get current PDF file using same pattern as executeAutoRemediation
        const jobInput = job.input as { fileName?: string; fileUrl?: string; size?: number };
        const fileName = jobInput?.fileName || 'document.pdf';

        // Check if a remediated file already exists (from previous quick fixes)
        const parsed = path.parse(fileName);
        const remediatedFileName = `${parsed.name}_remediated${parsed.ext || '.pdf'}`;

        logger.info(`[PDF Remediation] Loading PDF for quick-fix, job ${jobId}`);
        let pdfBuffer: Buffer | null = null;
        let sourceFile = fileName;

        // Try remediated file first (if exists from previous quick fixes)
        logger.debug(`[PDF Remediation] Attempting to load remediated file: ${remediatedFileName}`);
        try {
          // Use getRemediatedFile which looks in the remediated/ subdirectory
          pdfBuffer = await fileStorageService.getRemediatedFile(jobId, fileName);
          logger.debug(`[PDF Remediation] getRemediatedFile result: ${pdfBuffer ? `Buffer(${pdfBuffer.length} bytes)` : 'null'}`);

          if (pdfBuffer) {
            sourceFile = remediatedFileName;
            logger.info(`[PDF Remediation] Loaded existing remediated file: ${remediatedFileName}`);
          } else {
            logger.debug(`[PDF Remediation] No remediated file found for ${fileName}`);
          }
        } catch (remediatedError) {
          logger.debug(`[PDF Remediation] Error loading remediated file: ${remediatedError}`);
        }

        // If no remediated file, try original
        if (!pdfBuffer) {
          logger.info(`[PDF Remediation] Loading original file: ${fileName}`);

          try {
            pdfBuffer = await fileStorageService.getFile(jobId, fileName);
          } catch (storageError) {
            logger.error(`[PDF Remediation] Error loading from storage:`, storageError);
          }

          // Fallback: try fileUrl if getFile returned null or failed
          if (!pdfBuffer) {
            const fileUrl = jobInput?.fileUrl;
            if (fileUrl) {
              logger.info(`[PDF Remediation] Fallback: Downloading from ${fileUrl}`);
              try {
                pdfBuffer = await fileStorageService.downloadFile(fileUrl);
              } catch (downloadError) {
                logger.error(`[PDF Remediation] Download failed:`, downloadError);
              }
            }
          }
        }

        // If we still don't have a buffer, return error
        if (!pdfBuffer) {
          logger.error(`[PDF Remediation] Could not find file for job ${jobId}`);
          return res.status(400).json({
            success: false,
            error: { message: 'PDF file not found in storage' },
          });
        }

        logger.info(`[PDF Remediation] Using file: ${sourceFile}`);

        // Load PDF and apply fix
        const pdfDoc = await pdfModifierService.loadPDF(pdfBuffer);

        let result;
        switch (field) {
          case 'language':
            result = await pdfModifierService.addLanguage(pdfDoc, value || 'en-US');
            break;
          case 'title': {
            const trimmed = value?.toString().trim();
            if (!trimmed || trimmed.length === 0) {
              return res.status(400).json({
                success: false,
                error: { message: 'Title value is required and cannot be empty' },
              });
            }
            result = await pdfModifierService.addTitle(pdfDoc, trimmed);
            break;
          }
          case 'metadata':
            result = await pdfModifierService.addMetadata(pdfDoc);
            break;
          case 'creator': {
            const creatorValue = value || 'Ninja Accessibility Tool';
            result = await pdfModifierService.addCreator(pdfDoc, creatorValue);
            break;
          }
          default:
            return res.status(400).json({
              success: false,
              error: { message: `Unknown field: ${field}` },
            });
        }

        if (!result.success) {
          return res.status(500).json({
            success: false,
            error: { message: result.description },
          });
        }

        // Save modified PDF
        const modifiedBuffer = await pdfModifierService.savePDF(pdfDoc);

        // Save to storage using saveRemediatedFile
        const remediatedFileUrl = await fileStorageService.saveRemediatedFile(
          jobId,
          remediatedFileName,
          modifiedBuffer
        );

        // Wrap all checks and updates in a single transaction with row locking
        // to prevent TOCTOU race conditions in concurrent quick-fix operations
        await prisma.$transaction(async (tx) => {
          // Step 1: Lock the plan job row using SELECT FOR UPDATE
          // This prevents concurrent modifications until transaction commits
          const planJobId = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM "Job"
            WHERE type = 'BATCH_VALIDATION'
              AND input->>'sourceJobId' = ${jobId}
            ORDER BY "createdAt" DESC
            LIMIT 1
            FOR UPDATE
          `;

          if (!planJobId || planJobId.length === 0) {
            logger.error(`[PDF Remediation] Plan job not found for ${jobId}`);
            return res.status(404).json({
              success: false,
              error: { message: 'Remediation plan not found' },
            });
          }

          // Step 2: Read the locked plan job
          const planJob = await tx.job.findUnique({
            where: { id: planJobId[0].id },
          });

          if (!planJob || !planJob.output) {
            logger.error(`[PDF Remediation] Plan output not found`);
            return res.status(404).json({
              success: false,
              error: { message: 'Remediation plan data not found' },
            });
          }

          const planData = planJob.output as unknown as {
            tasks: Array<{
              id: string;
              issueId: string;
              status: string;
              type: string;
            }>;
          };

          // Step 3: Find the requested task
          const task = planData.tasks.find(t => t.issueId === issueId);

          if (!task) {
            logger.error(`[PDF Remediation] Task not found for issue ${issueId}`);
            return res.status(404).json({
              success: false,
              error: { message: 'Task not found for this issue' },
            });
          }

          // Step 4: Check for concurrent quick-fix operations (inside locked transaction)
          // This eliminates the TOCTOU vulnerability
          const inProgressTask = planData.tasks.find(t =>
            t.status === 'IN_PROGRESS' &&
            t.type === 'QUICK_FIX' &&
            t.id !== task.id
          );

          if (inProgressTask) {
            logger.warn(`[PDF Remediation] Concurrent quick-fix detected`, {
              requestedTask: task.id,
              inProgressTask: inProgressTask.id,
            });
            return res.status(409).json({
              success: false,
              error: {
                code: 'CONCURRENT_FIX',
                message: 'Another quick fix is in progress. Please wait and try again.',
                details: { inProgressIssue: inProgressTask.issueId },
              },
            });
          }

          // Step 5: Update task status in remediation plan
          const taskIndex = planData.tasks.findIndex(t => t.id === task.id);

          if (taskIndex !== -1) {
            planData.tasks[taskIndex].status = 'COMPLETED';

            await tx.job.update({
              where: { id: planJob.id },
              data: {
                output: JSON.parse(JSON.stringify(planData)),
                updatedAt: new Date(),
              },
            });

            // Log change to RemediationChange table
            try {
              // Map field to issue code for proper WCAG mapping
              // Currently supported quick-fix fields: language, title, creator, metadata
              // See pdf-modifier.service.ts for available modification methods
              const issueCodeMap: Record<string, string> = {
                'language': 'PDF-NO-LANGUAGE',
                'title': 'PDF-NO-TITLE',
                'creator': 'PDF-NO-CREATOR',
                'metadata': 'PDF-NO-METADATA',
              };
              const issueCode = issueCodeMap[field] || field.toUpperCase();

              await comparisonService.logChange({
                jobId,
                taskId: task.id,
                issueId: task.issueId,
                ruleId: issueCode,
                filePath: fileName,
                changeType: mapFixTypeToChangeType(issueCode),
                description: result.description,
                beforeContent: result.before,
                afterContent: result.after,
                severity: extractSeverity(issueCode),
                wcagCriteria: extractWcagCriteria(issueCode),
                wcagLevel: extractWcagLevel(issueCode),
                appliedBy: req.user?.email || 'user',
              });
              logger.info(`[PDF Remediation] Change logged for quick-fix: ${field} (task ${task.id})`);
            } catch (logError) {
              logger.error(
                `[PDF Remediation] Failed to log change for task ${task.id} (field: ${field}): ${
                  logError instanceof Error ? logError.message : String(logError)
                }`,
                {
                  jobId,
                  taskId: task.id,
                  issueId: task.issueId,
                  field,
                  error: logError instanceof Error ? logError.message : String(logError),
                }
              );
              // Don't fail the transaction if logging fails
            }
          }

          // Re-fetch immediately before writing rather than reusing the
          // pre-work `job` snapshot -- matches runReauditCycle's own
          // reasoning. The lock held above rules out Auto Mode as a
          // concurrent writer, but re-reading still protects against any
          // other writer of this same job.output blob.
          const latestJob = await tx.job.findUnique({ where: { id: jobId } });
          const latestOutput = (latestJob?.output as Record<string, unknown> | null) ?? {};

          // Update parent job output with remediated file URL
          await tx.job.update({
            where: { id: jobId },
            data: {
              output: {
                ...latestOutput,
                remediatedFileUrl,
              },
            },
          });
        });

        logger.info(`[PDF Remediation] Quick-fix applied for issue ${issueId}`, { result });

        return res.json({
          success: true,
          data: {
            issueId,
            field,
            modification: result,
            remediatedFileUrl,
            message: 'Fix applied successfully',
          },
        });
      } finally {
        remediationCycleLockService.stopHeartbeat(heartbeat);
        await remediationCycleLockService.releaseLock(jobId, cycleNumber);
      }
    } catch (error) {
      logger.error('[PDF Remediation] Quick-fix failed', { error });
      return res.status(500).json({
        success: false,
        error: { message: 'Failed to apply fix' },
      });
    }
  }

  /**
   * Download remediated PDF file
   * GET /api/v1/pdf/:jobId/remediation/download
   *
   * @param req - Authenticated request with jobId param
   * @param res - Express response
   */
  async downloadRemediatedPdf(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        res.status(401).json({
          success: false,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
          },
        });
        return;
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
      });

      if (!job) {
        res.status(404).json({
          success: false,
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found',
          },
        });
        return;
      }

      // Verify job type is PDF_ACCESSIBILITY
      logger.info('[PDF Download] Job type check', { jobId, jobType: job.type });
      if (job.type !== 'PDF_ACCESSIBILITY') {
        logger.warn('[PDF Download] Invalid job type', { jobId, jobType: job.type });
        res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_JOB_TYPE',
            message: 'Job is not a PDF accessibility job',
          },
        });
        return;
      }

      const reviewBlock = await getActiveReviewBlock(jobId);
      if (reviewBlock) {
        res.status(403).json({
          success: false,
          error: {
            code: 'BLOCKED_NEEDS_CORRECTION',
            message: 'This job is blocked from shipment: the most recent QC review flagged it as needing correction.',
            details: reviewBlock,
          },
        });
        return;
      }

      const output = job.output as Record<string, unknown>;
      logger.info('[PDF Download] Job output', {
        jobId,
        hasOutput: !!output,
        hasRemediatedFileUrl: !!(output?.remediatedFileUrl),
        remediatedFileUrl: output?.remediatedFileUrl
      });

      const input = job.input as { fileName?: string };
      const fileName = input?.fileName || 'document.pdf';

      // Route through fileStorageService, the same abstraction
      // saveRemediatedFile used to write this file -- it already knows
      // whether the stored reference is an S3 key or a local path, and
      // already has its own path-traversal protection for the local-fallback
      // case. Reading raw local disk directly here (the old code) silently
      // broke every download once S3 storage was configured (PR #482):
      // saveRemediatedFile returns an S3 key like
      // "job-storage/{jobId}/remediated/{fileName}", which this method used
      // to misinterpret as a path relative to local EPUB_STORAGE_PATH,
      // always missing (ENOENT) since S3 mode never writes there.
      let fileBuffer: Buffer | null;
      try {
        if (output?.remediatedFileUrl && typeof output.remediatedFileUrl === 'string') {
          fileBuffer = await fileStorageService.downloadFile(output.remediatedFileUrl);
        } else {
          // Fallback for older jobs whose output never recorded
          // remediatedFileUrl -- getRemediatedFile already tries both the
          // plain-filename and _remediated-suffix naming conventions, across
          // whichever backend (S3 or local) is currently configured.
          fileBuffer = await fileStorageService.getRemediatedFile(jobId, fileName);
        }
      } catch (downloadError) {
        // Only a RECOGNIZED not-found signature becomes a 404 -- an S3
        // AccessDenied/network error, or a local EACCES/EIO, must reach the
        // outer catch as a 500 instead. Collapsing every storage failure
        // into 404 (the original version of this fix) would misreport a
        // real operational outage as "file doesn't exist" (CodeRabbit
        // finding on PR #559, confirmed real).
        if (!isRemediatedFileNotFoundError(downloadError)) {
          throw downloadError;
        }
        logger.info('Remediated PDF not found', {
          jobId,
          error: downloadError instanceof Error ? downloadError.message : String(downloadError),
        });
        res.status(404).json({
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: 'Remediated PDF not found',
          },
        });
        return;
      }

      if (!fileBuffer) {
        logger.info('Remediated PDF not found', { jobId });
        res.status(404).json({
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: 'Remediated PDF not found',
          },
        });
        return;
      }

      // Dated at download time, not at some earlier internal event (the
      // job's own completedAt, or the last auto-remediation round) -- a
      // manual Full QC retag can land after either of those, so "now" is
      // the only timestamp that's always at least as fresh as the file
      // actually being sent. See generateHandoffNote's own doc comment for
      // why this convention exists (S4 Carlisle handoff, 2026-11-17).
      const versionStamp = new Date().toISOString().slice(0, 10);
      const downloadFileName = fileName.replace('.pdf', `_v${versionStamp}.pdf`);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${downloadFileName}"`);
      res.setHeader('Content-Length', fileBuffer.length);
      res.send(fileBuffer);

      logger.info(`[PDF Remediation] Downloaded remediated PDF for job ${jobId}`);
    } catch (error) {
      logger.error('Failed to download remediated PDF', { error, jobId: req.params.jobId });
      res.status(500).json({
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to download remediated PDF',
        },
      });
    }
  }

  /**
   * A short, factual cover note for handing a remediated file to an
   * external QC partner (e.g. S4 Carlisle) -- built to close a real,
   * recurring confusion: without a stated "as of" state, an external
   * reviewer has no way to tell whether a finding they're about to flag was
   * already fixed by the time they're looking, or fixed days after (S4's
   * own Round 3 re-flagged several items PRs #809-824 had already
   * resolved, simply because the review and the fix landed close enough in
   * time that neither side could tell which came first).
   *
   * Every field here is read from the job's own real, current records --
   * nothing is inferred or templated. The one thing this endpoint
   * deliberately does NOT claim: whether a human completed a manual Full
   * QC structure-tag review pass. There's no system-of-record for that
   * today (see structure-tag-inventory.service.ts's own header comment on
   * the feature's current limits), so the caller (PdfAuditResultsPage) is
   * the one that gates generation on an explicit human confirmation
   * checkbox rather than this endpoint silently asserting it happened.
   *
   * GET /api/v1/pdf/:jobId/remediation/handoff-note
   */
  async getHandoffNote(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });
      if (!job) {
        return res.status(404).json({ success: false, error: { code: 'JOB_NOT_FOUND', message: 'Job not found or access denied' } });
      }

      const input = job.input as { fileName?: string } | null;
      const output = job.output as {
        score?: number;
        combinedIssues?: Array<{ code: string; triage?: { disposition?: string } }>;
        auditReport?: { issues?: AuditIssue[] };
      } | null;
      const fileName = input?.fileName || 'document.pdf';

      const autoRun = await prisma.pdfAutoRemediationRun.findUnique({ where: { jobId } });

      // "Mark reviewed": individually reviewed issues, listed separately
      // from remainingIssues above -- a reviewed guidance-only/manual-
      // review issue is still outstanding work (Ninja didn't fix it), so it
      // stays counted in remainingIssues' own aggregate; this is purely an
      // additive list of which specific ones already have a human decision
      // recorded, for the handoff note's own reader. auditReport.issues
      // (not combinedIssues, which carries no pageNumber) supplies page/code
      // per issueId -- same source applySuggestion/markReviewed use.
      const reviewedRows = await prisma.aiAnalysis.findMany({
        where: { jobId, reviewedAt: { not: null } },
        orderBy: { reviewedAt: 'desc' },
      });
      const auditIssuesForReview = output?.auditReport?.issues ?? [];
      // Joined by fingerprint, not r.issueId directly -- issueId is a
      // per-audit sequential counter (buildIssueFingerprint's own doc
      // comment), so a re-audit between when the review was recorded and
      // this handoff note being requested can leave the stored row's
      // issueId pointing at a different, reassigned finding. Falls back to
      // the row's own issueId only if its fingerprint no longer matches
      // anything in the current audit report (e.g. the finding was fully
      // resolved and no longer appears at all).
      const auditIssueByFingerprint = new Map(
        auditIssuesForReview.map((i) => [buildIssueFingerprint(i), i] as const)
      );
      const reviewerNamesForHandoff = await resolveReviewerNames(reviewedRows.map((r) => r.reviewedBy));
      const reviewedIssues = reviewedRows.map((r) => {
        const auditIssue = r.issueFingerprint ? auditIssueByFingerprint.get(r.issueFingerprint) : undefined;
        return {
          issueId: auditIssue?.id ?? r.issueId,
          code: auditIssue?.code ?? null,
          page: auditIssue?.pageNumber ?? null,
          decision: r.reviewDecision,
          reason: r.reviewReason,
          reviewedByName: r.reviewedBy ? (reviewerNamesForHandoff.get(r.reviewedBy) ?? null) : null,
          reviewedAt: r.reviewedAt,
        };
      });

      // Opportunistic, not required -- the most recent TeamReview row for
      // this job, if this tenant's team uses that separate sign-off
      // feature. Real, verifiable (reviewer identity + timestamp come from
      // an actual DB row, same source getActiveReviewBlock's download gate
      // already trusts), so worth surfacing when present; its absence
      // means nothing (most jobs, including this one, have no team review
      // at all -- it's gated to TEAM_LEADER/ADMIN writers, not every job).
      const latestTeamReview = await prisma.teamReview.findFirst({
        where: { jobId },
        orderBy: { reviewedAt: 'desc' },
        include: { reviewer: { select: { firstName: true, lastName: true, email: true } } },
      });

      // Keyed on (code, disposition) together, not code alone -- the same
      // code can carry different dispositions across its own instances
      // (MATTERHORN-13-001 is the real example: some instances are
      // auto-resolved pending approval, others are plain manual review),
      // and collapsing them into one count would hide which subset is
      // which.
      const issuesByCodeAndDisposition = new Map<string, { code: string; disposition: string; count: number }>();
      for (const issue of output?.combinedIssues ?? []) {
        const disposition = issue.triage?.disposition ?? 'unknown';
        const key = `${issue.code}::${disposition}`;
        const existing = issuesByCodeAndDisposition.get(key);
        if (existing) {
          existing.count++;
        } else {
          issuesByCodeAndDisposition.set(key, { code: issue.code, disposition, count: 1 });
        }
      }
      const remainingIssues = [...issuesByCodeAndDisposition.values()].sort((a, b) => b.count - a.count);

      return res.status(200).json({
        success: true,
        data: {
          fileName,
          generatedAt: new Date().toISOString(),
          score: output?.score ?? null,
          totalRemaining: output?.combinedIssues?.length ?? 0,
          remainingIssues,
          reviewedIssues,
          autoRemediation: autoRun ? {
            roundsCompleted: autoRun.autoRoundsCompleted,
            maxRounds: autoRun.autoMaxRounds,
            stopReason: autoRun.autoStopReason,
            costSpentUsd: autoRun.autoCostSpentUsd,
            stoppedAt: autoRun.autoStoppedAt,
          } : null,
          teamReview: latestTeamReview ? {
            outcome: latestTeamReview.outcome,
            reviewedAt: latestTeamReview.reviewedAt,
            reviewedBy: [latestTeamReview.reviewer.firstName, latestTeamReview.reviewer.lastName].filter(Boolean).join(' ')
              || latestTeamReview.reviewer.email,
            notes: latestTeamReview.notes,
          } : null,
        },
      });
    } catch (error) {
      logger.error('Failed to generate handoff note', { error, jobId: req.params.jobId });
      return res.status(500).json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to generate handoff note' } });
    }
  }

  /**
   * Re-audit a remediated PDF and compare with original results
   * POST /api/v1/pdf/:jobId/remediation/re-audit
   *
   * @param req - Request with uploaded remediated PDF file
   * @param res - Response with comparison results
   */
  async reauditPdf(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required',
            details: null,
          },
        });
      }

      // Verify job exists and belongs to user's tenant
      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found or access denied',
            details: null,
          },
        });
      }

      // Verify job is a PDF audit job
      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_JOB_TYPE',
            message: 'Job is not a PDF accessibility audit',
            details: null,
          },
        });
      }

      // Verify file was uploaded
      if (!req.file || req.file.size === 0) {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_FILE',
            message: 'No file uploaded or file is empty',
            details: null,
          },
        });
      }

      // Validate file size (100MB limit, matching multer config)
      const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB
      if (req.file.size > MAX_FILE_SIZE) {
        return res.status(413).json({
          success: false,
          data: {},
          error: {
            code: 'FILE_TOO_LARGE',
            message: 'File exceeds 100MB limit',
            details: { maxSize: MAX_FILE_SIZE, actualSize: req.file.size },
          },
        });
      }

      // Validate PDF magic bytes
      const buffer = req.file.buffer;
      const magicBytes = buffer.slice(0, 5).toString('ascii');

      logger.info(`[Re-Audit] File validation`, {
        fileName: req.file.originalname,
        fileSize: buffer.length,
        mimeType: req.file.mimetype,
        magicBytes,
      });

      if (!magicBytes.startsWith('%PDF-')) {
        logger.error(`[Re-Audit] Invalid PDF magic bytes`, {
          expected: '%PDF-',
          received: magicBytes,
        });

        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_PDF',
            message: 'Invalid PDF file: file does not contain PDF magic bytes',
            details: null,
          },
        });
      }

      // Awaited explicitly (not `return this.runReauditCycle(...)`) so a
      // rejection from inside it is still caught by this method's own
      // try/catch below, matching this function's pre-refactor behavior --
      // an un-awaited returned promise's rejection would instead propagate
      // past this try block entirely, bypassing the clean 500 response.
      return await this.runReauditCycle(req, res, jobId, job, buffer, req.file.originalname);
    } catch (error) {
      logger.error('Failed to re-audit PDF', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to re-audit PDF',
          details: null,
        },
      });
    }
  }

  /**
   * POST /api/v1/pdf/:jobId/remediation/re-audit-from-file
   *
   * Same verification as reauditPdf, for a file already uploaded through
   * the generic presigned-S3 flow (POST /files/presign -> PUT directly to
   * S3 -> POST /files/:fileId/confirm) instead of a direct multipart body
   * to this service.
   *
   * reauditPdf's own direct-multipart upload shares this backend's
   * CloudFront distribution, which has AWSManagedRulesCommonRuleSet
   * actively enforced (not just counted) -- the same WAF this codebase's
   * main PDF upload was already migrated off of for exactly this reason
   * (see CLAUDE.md's "WAF Blocking File Uploads"). This route alone had
   * never been moved onto the presigned-S3 pattern. Confirmed live,
   * 2026-11-05: an operator's "Upload Fixed PDF" attempt with a 15MB PDF
   * produced a browser-side "Network Error" and left zero trace in this
   * service's own logs across two separate attempts -- the request never
   * reached the Express app at all, consistent with an edge-level block.
   */
  async reauditFromFile(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const { fileId } = req.body as { fileId?: string };
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: null },
        });
      }

      if (!fileId) {
        return res.status(400).json({
          success: false,
          data: {},
          error: { code: 'INVALID_REQUEST', message: 'fileId is required', details: null },
        });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });
      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: { code: 'JOB_NOT_FOUND', message: 'Job not found or access denied', details: null },
        });
      }

      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          data: {},
          error: { code: 'INVALID_JOB_TYPE', message: 'Job is not a PDF accessibility audit', details: null },
        });
      }

      // Scoped to this tenant (not just any fileId) -- the presigned-upload
      // flow already scopes file creation to req.user's own tenant, but
      // nothing stops an operator from passing an arbitrary fileId here.
      const file = await prisma.file.findFirst({ where: { id: fileId, tenantId } });
      if (!file || file.status !== 'UPLOADED' || !file.storagePath) {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_FILE',
            message: 'File not found, or its upload was never confirmed (POST /files/:fileId/confirm)',
            details: null,
          },
        });
      }

      const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB, matching reauditPdf's own cap
      if (file.size > MAX_FILE_SIZE) {
        return res.status(413).json({
          success: false,
          data: {},
          error: {
            code: 'FILE_TOO_LARGE',
            message: 'File exceeds 100MB limit',
            details: { maxSize: MAX_FILE_SIZE, actualSize: file.size },
          },
        });
      }

      const buffer = await s3Service.getFileBuffer(file.storagePath);
      const magicBytes = buffer.slice(0, 5).toString('ascii');

      logger.info(`[Re-Audit] File validation (from presigned upload)`, {
        fileName: file.originalName,
        fileSize: buffer.length,
        mimeType: file.mimeType,
        magicBytes,
      });

      if (!magicBytes.startsWith('%PDF-')) {
        logger.error(`[Re-Audit] Invalid PDF magic bytes`, {
          expected: '%PDF-',
          received: magicBytes,
        });

        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'INVALID_PDF',
            message: 'Invalid PDF file: file does not contain PDF magic bytes',
            details: null,
          },
        });
      }

      // See reauditPdf's own comment on why this must be awaited, not
      // returned bare.
      return await this.runReauditCycle(req, res, jobId, job, buffer, file.originalName);
    } catch (error) {
      logger.error('Failed to re-audit PDF from file', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to re-audit PDF',
          details: null,
        },
      });
    }
  }

  /**
   * Shared by reauditPdf and reauditFromFile once each has its own
   * trusted `buffer` + `originalFileName` in hand (multipart vs. fetched
   * from S3 after a presigned upload) -- everything downstream of "we have
   * real PDF bytes to verify" is identical regardless of how they arrived.
   */
  private async runReauditCycle(
    req: AuthenticatedRequest,
    res: Response,
    jobId: string,
    job: Job,
    buffer: Buffer,
    originalFileName: string
  ): Promise<Response> {
    // Acquire the remediation-cycle lock before starting the (potentially
    // multi-minute) re-audit -- prevents this upload-based verification
    // from interleaving with an in-flight apply-fixes/re-audit/AI-analysis
    // cycle on the same job, which previously produced job.output writes
    // with no ordering guarantee.
    const lock = await remediationCycleLockService.acquireLock(
      jobId,
      req.user!.id,
      'reaudit_pdf_upload'
    );
    if (!lock.acquired) {
      return res.status(409).json({
        success: false,
        data: {},
        error: {
          code: 'REMEDIATION_CYCLE_IN_PROGRESS',
          message: 'Another remediation cycle is already in progress for this job.',
          details: { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source },
        },
      });
    }
    const cycleNumber = lock.cycleNumber!;
    const cycleStartedAt = new Date();
    const heartbeat = remediationCycleLockService.startHeartbeat(jobId, cycleNumber);

    try {
      // Run re-audit and comparison
      logger.info(`[Re-Audit] Starting for job ${jobId}`, {
        fileName: originalFileName,
        fileSize: buffer.length,
      });

      const comparisonResult = await pdfReauditService.reauditAndCompare(
        jobId,
        buffer,
        originalFileName
      );

      // Only a genuinely successful re-audit gets to overwrite the canonical
      // file and report verification complete. reauditAndCompare can resolve
      // with success: false (e.g. a magic-valid but otherwise malformed PDF)
      // instead of throwing -- treating that as a completed verification
      // would both discard the previous good remediated file and falsely
      // tell the checklist the fix landed, with misleading zero-valued
      // metrics to back it up.
      let remediatedPath: string | undefined;
      if (comparisonResult.success) {
        // Save under the job's own canonical filename, not the upload's --
        // reauditCurrentFile and AI re-analysis look the file up later by
        // the job's original fileName (falling back to 'document.pdf'), so
        // storing it under whatever the operator happened to name their
        // local copy (e.g. "manually-fixed.pdf") would make it unreachable
        // to every downstream consumer.
        const jobInput = job.input as { fileName?: string } | null;
        const canonicalFileName = jobInput?.fileName || 'document.pdf';
        remediatedPath = await fileStorageService.saveRemediatedFile(jobId, canonicalFileName, buffer);
      }

      // Re-fetch immediately before writing rather than reusing the
      // pre-audit `job` snapshot: reauditAndCompare's own mid-flight
      // progress writes (postRemediationProgress) land on the live row
      // while this call is awaited, and spreading the stale snapshot here
      // would silently discard them.
      const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
      const latestOutput = (latestJob?.output as Record<string, unknown> | null) ?? {};

      // Update job output with comparison data
      // Type assertion needed because Prisma's InputJsonValue is strict,
      // but the data is valid JSON that Prisma will serialize correctly
      await prisma.job.update({
        where: { id: jobId },
        data: {
          output: {
            ...latestOutput,
            // The fresh audit (score, matterhornSummary, issues) must replace the
            // stale prior one — otherwise the results page keeps showing whatever
            // was there before this re-audit, regardless of what actually changed.
            ...(comparisonResult.success && comparisonResult.reauditReport ? { auditReport: comparisonResult.reauditReport } : {}),
            reauditComparison: comparisonResult,
            lastReauditAt: new Date().toISOString(),
            // Same shape as applyAll's automatic post-remediation re-audit
            // (pdf-ai-analysis.controller.ts) -- the guided-remediation
            // checklist's re-audit steps key off these fields regardless of
            // whether the re-audit was triggered automatically or, as here,
            // by uploading a manually-fixed PDF. Only written on success --
            // see the comment above remediatedPath for why a failed
            // verification must not claim completion.
            ...(comparisonResult.success ? {
              remediatedFileUrl: remediatedPath,
              postRemediationStatus: 'complete',
              postRemediationAudit: {
                runAt: new Date().toISOString(),
                resolved: comparisonResult.metrics.resolvedCount,
                remaining: comparisonResult.metrics.remainingCount,
                regressions: comparisonResult.metrics.regressionCount,
                resolutionRate: comparisonResult.metrics.resolutionRate,
              },
            } : {}),
          } as unknown as Prisma.InputJsonObject,
          updatedAt: new Date(),
        },
      });

      await remediationCycleHistoryService.logEvent({
        jobId,
        cycleNumber,
        action: 'reaudit',
        source: 'reaudit_pdf_upload',
        status: comparisonResult.success ? 'completed' : 'failed',
        resolvedCount: comparisonResult.metrics.resolvedCount,
        remainingCount: comparisonResult.metrics.remainingCount,
        regressionCount: comparisonResult.metrics.regressionCount,
        regressionDetailsJson: buildRegressionDetailsJson(comparisonResult.comparison),
        resolutionRate: comparisonResult.metrics.resolutionRate,
        errorMessage: comparisonResult.success ? undefined : comparisonResult.error,
        triggeredBy: req.user!.id,
        startedAt: cycleStartedAt,
      });

      logger.info(`[Re-Audit] Completed for job ${jobId}`, {
        resolvedCount: comparisonResult.metrics.resolvedCount,
        remainingCount: comparisonResult.metrics.remainingCount,
        regressionCount: comparisonResult.metrics.regressionCount,
        resolutionRate: comparisonResult.metrics.resolutionRate,
      });

      return res.status(200).json({
        success: true,
        data: comparisonResult,
        error: {
          code: null,
          message: null,
          details: null,
        },
      });
    } catch (err) {
      // reauditAndCompare, file storage, or the job.output write can throw
      // outright (not just resolve with success: false) -- without this,
      // that path skips logEvent entirely and the history log silently
      // omits an exceptional failure even though it's presented as a log
      // of every completed-or-failed action.
      await remediationCycleHistoryService.logEvent({
        jobId,
        cycleNumber,
        action: 'reaudit',
        source: 'reaudit_pdf_upload',
        status: 'failed',
        errorMessage: err instanceof Error ? err.message : String(err),
        triggeredBy: req.user!.id,
        startedAt: cycleStartedAt,
      });
      throw err;
    } finally {
      remediationCycleLockService.stopHeartbeat(heartbeat);
      await remediationCycleLockService.releaseLock(jobId, cycleNumber);
    }
  }

  /**
   * Re-run the audit against the job's current server-side file — the
   * remediated version if one exists, otherwise the original. No upload
   * needed. Unlike reauditPdf (which compares an externally-uploaded file
   * against the original), this is for "did my applied fixes actually
   * change the score/Matterhorn numbers" directly from the results page.
   * POST /api/v1/pdf/:jobId/remediation/re-audit-current
   */
  async reauditCurrentFile(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: null },
        });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });

      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: { code: 'JOB_NOT_FOUND', message: 'Job not found or access denied', details: null },
        });
      }

      if (job.type !== 'PDF_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          data: {},
          error: { code: 'INVALID_JOB_TYPE', message: 'Job is not a PDF accessibility audit', details: null },
        });
      }

      const input = job.input as { fileName?: string };
      const fileName = input?.fileName || 'document.pdf';

      const buffer = (await fileStorageService.getRemediatedFile(jobId, fileName))
        ?? (await fileStorageService.getFile(jobId, fileName));

      if (!buffer) {
        return res.status(404).json({
          success: false,
          data: {},
          error: { code: 'FILE_NOT_FOUND', message: 'No stored PDF found for this job', details: null },
        });
      }

      const lock = await remediationCycleLockService.acquireLock(
        jobId,
        req.user!.id,
        'reaudit_current_file'
      );
      if (!lock.acquired) {
        return res.status(409).json({
          success: false,
          data: {},
          error: {
            code: 'REMEDIATION_CYCLE_IN_PROGRESS',
            message: 'Another remediation cycle is already in progress for this job.',
            details: { lockedAt: lock.lockedAt, lockedBy: lock.lockedBy, source: lock.source },
          },
        });
      }
      const cycleNumber = lock.cycleNumber!;
      const cycleStartedAt = new Date();
      const heartbeat = remediationCycleLockService.startHeartbeat(jobId, cycleNumber);

      try {
        logger.info(`[Re-Audit] Re-running audit against current stored file for job ${jobId}`);

        const comparisonResult = await pdfReauditService.reauditAndCompare(jobId, buffer, fileName);

        // Re-fetch immediately before writing rather than reusing the
        // pre-audit `job` snapshot -- see the identical fix/comment in
        // reauditPdf above for why.
        const latestJob = await prisma.job.findUnique({ where: { id: jobId } });
        const latestOutput = (latestJob?.output as Record<string, unknown> | null) ?? {};

        await prisma.job.update({
          where: { id: jobId },
          data: {
            output: {
              ...latestOutput,
              ...(comparisonResult.success && comparisonResult.reauditReport ? { auditReport: comparisonResult.reauditReport } : {}),
              reauditComparison: comparisonResult,
              lastReauditAt: new Date().toISOString(),
              // Matches reauditPdf/applyAll's shape on success so the
              // guided-remediation checklist and the remediation-cycle
              // history log see a consistent set of fields regardless of
              // which of the three re-audit entry points ran.
              ...(comparisonResult.success ? {
                postRemediationStatus: 'complete',
                postRemediationAudit: {
                  runAt: new Date().toISOString(),
                  resolved: comparisonResult.metrics.resolvedCount,
                  remaining: comparisonResult.metrics.remainingCount,
                  regressions: comparisonResult.metrics.regressionCount,
                  resolutionRate: comparisonResult.metrics.resolutionRate,
                },
              } : {}),
            } as unknown as Prisma.InputJsonObject,
            updatedAt: new Date(),
          },
        });

        await remediationCycleHistoryService.logEvent({
          jobId,
          cycleNumber,
          action: 'reaudit',
          source: 'reaudit_current_file',
          status: comparisonResult.success ? 'completed' : 'failed',
          resolvedCount: comparisonResult.metrics.resolvedCount,
          remainingCount: comparisonResult.metrics.remainingCount,
          regressionCount: comparisonResult.metrics.regressionCount,
          regressionDetailsJson: buildRegressionDetailsJson(comparisonResult.comparison),
          resolutionRate: comparisonResult.metrics.resolutionRate,
          errorMessage: comparisonResult.success ? undefined : comparisonResult.error,
          triggeredBy: req.user!.id,
          startedAt: cycleStartedAt,
        });

        logger.info(`[Re-Audit] Completed for job ${jobId}`, {
          resolvedCount: comparisonResult.metrics.resolvedCount,
          remainingCount: comparisonResult.metrics.remainingCount,
          regressionCount: comparisonResult.metrics.regressionCount,
          resolutionRate: comparisonResult.metrics.resolutionRate,
        });

        return res.status(200).json({
          success: true,
          data: comparisonResult,
          error: { code: null, message: null, details: null },
        });
      } catch (err) {
        // See the identical fix/comment in reauditPdf above -- an exception
        // here (not just a resolved success: false) must still leave a
        // failed history record behind.
        await remediationCycleHistoryService.logEvent({
          jobId,
          cycleNumber,
          action: 'reaudit',
          source: 'reaudit_current_file',
          status: 'failed',
          errorMessage: err instanceof Error ? err.message : String(err),
          triggeredBy: req.user!.id,
          startedAt: cycleStartedAt,
        });
        throw err;
      } finally {
        remediationCycleLockService.stopHeartbeat(heartbeat);
        await remediationCycleLockService.releaseLock(jobId, cycleNumber);
      }
    } catch (error) {
      logger.error('Failed to re-audit current PDF', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to re-audit PDF',
          details: null,
        },
      });
    }
  }

  /**
   * List the append-only remediation-cycle history for a job, grouped into
   * "Run N" buckets by cycleNumber -- lets the guided-remediation checklist
   * show what happened across repeated apply-fixes/re-audit/re-analyze
   * loops instead of a single overwritten summary.
   * GET /api/v1/pdf/:jobId/remediation/history
   */
  async getRemediationHistory(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: null },
        });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });
      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: { code: 'JOB_NOT_FOUND', message: 'Job not found or access denied', details: null },
        });
      }

      const events = await remediationCycleHistoryService.listForJob(jobId);
      const cycles = new Map<number, typeof events>();
      for (const event of events) {
        if (!cycles.has(event.cycleNumber)) cycles.set(event.cycleNumber, []);
        cycles.get(event.cycleNumber)!.push(event);
      }
      const runs = [...cycles.entries()]
        .sort(([a], [b]) => a - b)
        .map(([cycleNumber, cycleEvents]) => ({ cycleNumber, events: cycleEvents }));

      return res.status(200).json({
        success: true,
        data: { runs },
        error: { code: null, message: null, details: null },
      });
    } catch (error) {
      logger.error('Failed to fetch remediation history', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch remediation history',
          details: null,
        },
      });
    }
  }

  /**
   * Groups a job's permanently-failed AiAnalysis suggestions by
   * (suggestionType, reason), classifying each group so an operator can see
   * WHY a batch of fixes failed without pulling raw JSON from the
   * remediation-cycle-history endpoint by hand. Pivots over
   * AiAnalysis.lastErrorReason directly (not applyErrorsJson), so this
   * reflects a job's FULL failure history, not just whichever single cycle
   * event happened to be captured (and capped at 50 entries).
   * GET /api/v1/pdf/:jobId/remediation/apply-failures
   */
  async getApplyFailureReport(req: AuthenticatedRequest, res: Response): Promise<Response> {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: null },
        });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });
      if (!job) {
        return res.status(404).json({
          success: false,
          data: {},
          error: { code: 'JOB_NOT_FOUND', message: 'Job not found or access denied', details: null },
        });
      }

      // QC brief Theme B (internal 2026-11-23 QC brief):
      // a row previously marked 'applied' whose identical finding was
      // re-detected on a later audit -- status has already been reset to
      // pending/approved (see resolveSuggestionStatus), so it would never
      // show up in the 'failed' query above; it didn't fail to apply, it
      // succeeded and the problem persisted anyway. Doesn't fit the
      // existing (suggestionType, lastErrorReason)-grouped shape below (no
      // failure reason at all), so it's its own separate bucket, enriched
      // against the job's CURRENT audit report (by fingerprint, since
      // issueId churns across re-audits) for code/pageNumber/element --
      // AiAnalysis rows don't store those directly.
      const appliedButUnresolvedRows = await prisma.aiAnalysis.findMany({
        where: { jobId, appliedButUnresolved: true },
        select: { issueId: true, suggestionType: true, issueFingerprint: true, appliedAt: true },
      });
      const currentIssues = ((job.output as Record<string, unknown> | null)?.auditReport as { issues?: AuditIssue[] } | undefined)?.issues ?? [];
      const issueByFingerprint = new Map(currentIssues.map((i) => [buildIssueFingerprint(i), i]));
      const appliedButUnresolvedItems = appliedButUnresolvedRows.map((row) => {
        const matchedIssue = row.issueFingerprint ? issueByFingerprint.get(row.issueFingerprint) : undefined;
        return {
          issueId: row.issueId,
          suggestionType: row.suggestionType,
          issueFingerprint: row.issueFingerprint,
          appliedAt: row.appliedAt,
          code: matchedIssue?.code ?? null,
          pageNumber: matchedIssue?.pageNumber ?? null,
          element: matchedIssue?.element ?? null,
        };
      });

      // QC brief Theme B3: a requiresManualReview row (a complex diagram/
      // chart whose short-alt baseline already auto-applied) whose long
      // description no human has reviewed yet -- status alone can't
      // identify this (it's already 'applied' the instant the baseline
      // auto-applies), so this is its own bucket, same enrichment pattern
      // as appliedButUnresolved above.
      const unresolvedManualReviewRows = await prisma.aiAnalysis.findMany({
        where: { jobId, requiresManualReview: true, manualReviewCompletedAt: null },
        select: { issueId: true, suggestionType: true, issueFingerprint: true, value: true, extendedAlt: true, guidance: true },
      });
      const unresolvedManualReviewItems = unresolvedManualReviewRows.map((row) => {
        const matchedIssue = row.issueFingerprint ? issueByFingerprint.get(row.issueFingerprint) : undefined;
        return {
          issueId: row.issueId,
          suggestionType: row.suggestionType,
          issueFingerprint: row.issueFingerprint,
          value: row.value,
          extendedAlt: row.extendedAlt,
          // QC D-24: a rebuilt table's cell text left outside it (page, cell, sample).
          guidance: row.guidance,
          code: matchedIssue?.code ?? null,
          pageNumber: matchedIssue?.pageNumber ?? null,
          element: matchedIssue?.element ?? null,
        };
      });

      const failures = await prisma.aiAnalysis.findMany({
        where: { jobId, status: 'failed' },
        select: { issueId: true, suggestionType: true, lastErrorReason: true },
      });

      interface FailureGroup {
        suggestionType: string;
        reason: string;
        issueIds: string[];
      }
      const groupsByKey = new Map<string, FailureGroup>();
      for (const failure of failures) {
        // lastErrorReason is only null for rows that failed before this
        // column existed -- grouped together rather than dropped, so an
        // older job's failures still show up in the report (just without a
        // specific reason to classify).
        const reason = failure.lastErrorReason ?? 'Unknown error (failed before failure reasons were recorded)';
        const key = `${failure.suggestionType}\u0000${reason}`;
        const existing = groupsByKey.get(key);
        if (existing) {
          existing.issueIds.push(failure.issueId);
        } else {
          groupsByKey.set(key, { suggestionType: failure.suggestionType, reason, issueIds: [failure.issueId] });
        }
      }

      // Surfaces the groups most worth an operator's attention first:
      // genuine unknowns, then probably-stale, then correctly-declined
      // (lowest priority -- working as intended, nothing to act on).
      const CATEGORY_PRIORITY: Record<string, number> = {
        needs_investigation: 0,
        likely_resolved: 1,
        correctly_skipped: 2,
      };
      const groups = [...groupsByKey.values()]
        .map((group) => {
          const classification = classifyApplyFailureReason(group.reason);
          return {
            suggestionType: group.suggestionType,
            reason: group.reason,
            category: classification.category,
            categoryLabel: classification.categoryLabel,
            explanation: classification.explanation,
            count: group.issueIds.length,
            issueIds: group.issueIds,
          };
        })
        .sort((a, b) => {
          const categoryDiff = (CATEGORY_PRIORITY[a.category] ?? 99) - (CATEGORY_PRIORITY[b.category] ?? 99);
          return categoryDiff !== 0 ? categoryDiff : b.count - a.count;
        });

      return res.status(200).json({
        success: true,
        data: {
          totalFailed: failures.length,
          groups,
          // Listed ahead of `groups` in the operator-facing UI -- "we thought
          // this was fixed and it wasn't" is the most actionable thing here.
          appliedButUnresolved: { count: appliedButUnresolvedItems.length, items: appliedButUnresolvedItems },
          unresolvedManualReviewFigures: { count: unresolvedManualReviewItems.length, items: unresolvedManualReviewItems },
        },
        error: { code: null, message: null, details: null },
      });
    } catch (error) {
      logger.error('Failed to fetch apply failure report', {
        error: error instanceof Error ? error.message : 'Unknown error',
        jobId: req.params.jobId,
      });

      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch apply failure report',
          details: null,
        },
      });
    }
  }
}

// Export singleton instance
export const pdfRemediationController = new PdfRemediationController();
