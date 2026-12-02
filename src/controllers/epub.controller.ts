import { Request, Response } from 'express';
import { nanoid } from 'nanoid';
import { FileStatus } from '@prisma/client';
import { epubAuditService } from '../services/epub/epub-audit.service';
import {
  enqueueEpubAudit, startEpubReaudit, getEpubReauditState, type EpubReauditState,
  loadReauditUpload, ReauditFileError,
} from '../services/epub/epub-audit-job.service';
import { remediationService } from '../services/epub/remediation.service';
import { autoRemediationService } from '../services/epub/auto-remediation.service';
import { fileStorageService } from '../services/storage/file-storage.service';
import { epubModifier } from '../services/epub/epub-modifier.service';
import { epubComparisonService } from '../services/epub/epub-comparison.service';
import { batchRemediationService } from '../services/epub/batch-remediation.service';
import { epubExportService } from '../services/epub/epub-export.service';
import { epubSpineService } from '../services/epub/epub-spine.service';
import { s3Service } from '../services/s3.service';
import prisma from '../lib/prisma';
import { logger } from '../lib/logger';
import { getAllSnapshots, clearSnapshots } from '../utils/issue-flow-logger';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { ComparisonService, mapFixTypeToChangeType, extractWcagCriteria, extractWcagLevel } from '../services/comparison';
import { workflowService } from '../services/workflow/workflow.service';
import { workflowConfigService } from '../services/workflow/workflow-config.service';
import { gateAiAltText } from '../utils/prh-ai-gate';
import { getActiveReviewBlock } from '../services/team-review/review-gate.service';

const comparisonService = new ComparisonService(prisma);

/**
 * Validate the imageAlts payload supplied for PRH-COVER-ALT-EMPTY
 * quick-fix requests. Returns null when the payload is well-formed
 * (non-empty array, every entry has a non-empty imageSrc and a
 * non-whitespace altText). Returns a human-readable error string
 * when the payload is malformed — the caller renders that as a 400.
 *
 * PRH's rule is that the cover image MUST have explicit alt text;
 * an empty / whitespace-only altText is the precise failure mode
 * the validator is designed to catch, so accepting it here would
 * defeat the rule. Same applies to imageAlts entries whose imageSrc
 * is missing — without a target there's nothing for addAltText to
 * write into.
 */
function validateCoverAltPayload(
  imageAlts: Array<{ imageSrc?: string; altText?: string }> | undefined,
): string | null {
  if (!imageAlts || imageAlts.length === 0) {
    return 'PRH-COVER-ALT-EMPTY requires options.imageAlts with at least one { imageSrc, altText } entry — cover image must have explicit alt text, never decorative.';
  }
  for (let i = 0; i < imageAlts.length; i += 1) {
    const entry = imageAlts[i];
    if (!entry.imageSrc || entry.imageSrc.trim().length === 0) {
      return `PRH-COVER-ALT-EMPTY: options.imageAlts[${i}].imageSrc must be a non-empty string identifying the cover image.`;
    }
    if (!entry.altText || entry.altText.trim().length === 0) {
      return `PRH-COVER-ALT-EMPTY: options.imageAlts[${i}].altText must be non-empty (e.g. "Cover for [Book Title]"). PRH forbids empty or whitespace-only cover alt.`;
    }
  }
  return null;
}

export const epubController = {
  async getJob(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const job = await prisma.job.findFirst({
        where: {
          id: jobId,
          tenantId,
        },
        select: {
          id: true,
          type: true,
          status: true,
          input: true,
          output: true,
          createdAt: true,
          updatedAt: true,
          completedAt: true,
        },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found',
        });
      }

      const input = job.input as { fileName?: string } | null;
      const output = job.output as { fileName?: string; epubTitle?: string } | null;

      return res.json({
        success: true,
        data: {
          ...job,
          fileName: input?.fileName || output?.fileName || 'Unknown',
          title: output?.epubTitle || input?.fileName || 'Untitled Document',
        },
      });
    } catch (error) {
      logger.error('Failed to fetch job', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to fetch job',
      });
    }
  },

  async auditEPUB(req: Request, res: Response) {
    try {
      const job = req.job;
      const { jobId } = req.params;

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found or access denied',
        });
      }

      if (job.type !== 'EPUB_ACCESSIBILITY') {
        return res.status(400).json({
          success: false,
          error: 'Job is not an EPUB accessibility audit',
        });
      }

      const input = job.input as { filePath?: string; fileName?: string; buffer?: string };
      if (!input.buffer) {
        return res.status(400).json({
          success: false,
          error: 'No EPUB file buffer found in job input',
        });
      }

      const buffer = Buffer.from(input.buffer, 'base64');
      const fileName = input.fileName || 'document.epub';

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'PROCESSING', startedAt: new Date() },
      });

      const result = await epubAuditService.runAudit(buffer, jobId, fileName);

      return res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      logger.error('EPUB audit failed', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'EPUB audit failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },

  async auditFromBuffer(req: AuthenticatedRequest, res: Response) {
    const tenantId = req.user?.tenantId;
    const userId = req.user?.id;
    let jobId: string | undefined;

    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: 'No EPUB file uploaded',
        });
      }

      if (!tenantId || !userId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const job = await prisma.job.create({
        data: {
          id: nanoid(),
          tenantId,
          userId,
          type: 'EPUB_ACCESSIBILITY',
          status: 'PROCESSING',
          input: {
            fileName: req.file.originalname,
            mimeType: req.file.mimetype,
            size: req.file.size,
          },
          startedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      jobId = job.id;

      await fileStorageService.saveFile(job.id, req.file.originalname, req.file.buffer);

      const result = await epubAuditService.runAudit(
        req.file.buffer,
        job.id,
        req.file.originalname
      );

      await prisma.job.update({
        where: { id: job.id },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          output: JSON.parse(JSON.stringify(result)),
        },
      });

      try {
        await remediationService.createRemediationPlan(job.id);
        logger.info(`Auto-created remediation plan for job ${job.id}`);
      } catch (remediationError) {
        logger.warn(`Failed to auto-create remediation plan for job ${job.id}: ${remediationError instanceof Error ? remediationError.message : 'Unknown error'}`);
      }

      // ═══════════════════════════════════════════════════════════════
      // 🔄 Sprint 9: Create File record and Workflow for this EPUB
      // ═══════════════════════════════════════════════════════════════
      let workflowId: string | undefined;
      try {
        // Create a File record for this EPUB (needed for workflow)
        const storagePath = process.env.EPUB_STORAGE_PATH || '/tmp/epub-storage';
        const fileRecord = await prisma.file.create({
          data: {
            id: nanoid(),
            tenantId,
            filename: `${nanoid()}_${req.file.originalname}`,
            originalName: req.file.originalname,
            mimeType: req.file.mimetype || 'application/epub+zip',
            size: req.file.size,
            path: `${storagePath}/${job.id}/${req.file.originalname}`,
            status: 'UPLOADED',
          },
        });
        logger.info(`[EPUB Controller] Created File record ${fileRecord.id} for job ${job.id}`);

        // Check if workflow is enabled for this tenant
        const shouldCreate = await workflowConfigService.shouldCreateWorkflow(tenantId);

        if (shouldCreate) {
          // Create workflow for this file
          const workflow = await workflowService.createWorkflow(fileRecord.id, userId);
          workflowId = workflow.id;
          logger.info(`[EPUB Controller] Workflow created: ${workflowId}, state: ${workflow.currentState}`);
        } else {
          logger.info(`[EPUB Controller] Workflow disabled for tenant ${tenantId}, skipping creation`);
        }
      } catch (workflowError) {
        // Don't fail the EPUB audit if workflow creation fails
        logger.error(`[EPUB Controller] Failed to create workflow for job ${job.id}`, workflowError);
      }

      return res.json({
        success: true,
        data: {
          ...result,
          jobId: job.id,
          workflowId, // Include workflow ID in response
        },
      });
    } catch (error) {
      logger.error('EPUB audit from buffer failed', error instanceof Error ? error : undefined);

      if (jobId) {
        await prisma.job.update({
          where: { id: jobId },
          data: {
            status: 'FAILED',
            completedAt: new Date(),
            error: error instanceof Error ? error.message : 'Unknown error',
          },
        }).catch(() => {});
      }

      return res.status(500).json({
        success: false,
        error: 'EPUB audit failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },

  async auditFromFileId(req: AuthenticatedRequest, res: Response) {
    const tenantId = req.user?.tenantId;
    const userId = req.user?.id;
    const { fileId } = req.body;
    let previousFileStatus: FileStatus | null = null;

    try {
      if (!tenantId || !userId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      if (!fileId) {
        return res.status(400).json({
          success: false,
          error: 'fileId is required',
        });
      }

      const atomicUpdate = await prisma.file.updateMany({
        where: {
          id: fileId,
          tenantId,
          status: 'UPLOADED',
        },
        data: { status: 'PROCESSING' },
      });

      if (atomicUpdate.count === 0) {
        const existingFile = await prisma.file.findFirst({
          where: { id: fileId, tenantId },
        });

        if (!existingFile) {
          return res.status(404).json({
            success: false,
            error: 'File not found',
          });
        }

        return res.status(400).json({
          success: false,
          error: `File not ready for processing. Status: ${existingFile.status}`,
        });
      }

      previousFileStatus = FileStatus.UPLOADED;

      const fileRecord = await prisma.file.findUnique({
        where: { id: fileId },
      });

      if (!fileRecord) {
        await prisma.file.update({
          where: { id: fileId },
          data: { status: FileStatus.UPLOADED },
        }).catch(() => {});
        return res.status(500).json({
          success: false,
          error: 'File record not found after update',
        });
      }

      const job = await prisma.job.create({
        data: {
          id: nanoid(),
          tenantId,
          userId,
          type: 'EPUB_ACCESSIBILITY',
          status: 'QUEUED',
          input: {
            fileId: fileRecord.id,
            fileName: fileRecord.originalName,
            mimeType: fileRecord.mimeType,
            size: fileRecord.size,
            storageType: fileRecord.storageType,
            storagePath: fileRecord.storagePath,
          },
          updatedAt: new Date(),
        },
      });

      res.status(202).json({
        success: true,
        data: {
          jobId: job.id,
          status: 'QUEUED',
          message: 'Audit job queued. Poll GET /api/v1/jobs/:jobId for status.',
        },
      });

      enqueueEpubAudit(job, fileRecord).catch(async (error) => {
        logger.error(`Failed to start the audit for job ${job.id}: ${error instanceof Error ? error.message : 'Unknown error'}`);
        await prisma.job.update({
          where: { id: job.id },
          data: { status: 'FAILED', error: error instanceof Error ? error.message : 'Unknown error', completedAt: new Date() },
        }).catch(() => {});
        await prisma.file.update({ where: { id: fileRecord.id }, data: { status: FileStatus.ERROR } }).catch(() => {});
      });

    } catch (error) {
      logger.error(`EPUB audit from fileId failed: ${error instanceof Error ? error.message : 'Unknown error'}`);

      // FIX 1: Roll back file status when request handler fails
      if (previousFileStatus) {
        await prisma.file.update({
          where: { id: fileId },
          data: { status: previousFileStatus },
        }).catch(() => {});
      }

      return res.status(500).json({
        success: false,
        error: 'EPUB audit failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },

  async getAuditResult(req: Request, res: Response) {
    try {
      const job = req.job;

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found or access denied',
        });
      }

      if (job.status !== 'COMPLETED') {
        return res.json({
          success: true,
          data: {
            status: job.status,
            message: job.status === 'PROCESSING' ? 'Audit in progress' : 'Audit not started',
          },
        });
      }

      const output = job.output as Record<string, unknown> | null;
      const combinedIssues = output?.combinedIssues as Array<Record<string, unknown>> | undefined;

      logger.info('\nAPI RESPONSE - AUDIT RESULTS:');
      logger.info(`  Job ID: ${job.id}`);
      logger.info(`  Combined issues count: ${combinedIssues?.length || 0}`);

      if (combinedIssues && combinedIssues.length > 0) {
        const bySource: Record<string, number> = {};
        combinedIssues.forEach(issue => {
          const src = (issue.source as string) || 'unknown';
          bySource[src] = (bySource[src] || 0) + 1;
        });
        logger.info(`  By Source: ${JSON.stringify(bySource)}`);

        logger.info('  All issues being returned:');
        combinedIssues.forEach((issue, i) => {
          const code = issue.code as string || 'UNKNOWN';
          const source = issue.source as string || 'unknown';
          const location = issue.location as string || 'N/A';
          logger.info(`    ${i + 1}. [${source}] ${code} @ ${location}`);
        });
      }

      return res.json({
        success: true,
        data: job.output,
      });
    } catch (error) {
      logger.error('Failed to get audit result', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to retrieve audit result',
      });
    }
  },

  async createRemediationPlan(req: Request, res: Response) {
    const { jobId } = req.params;

    logger.info('\n' + '='.repeat(70));
    logger.info('API: CREATE REMEDIATION PLAN');
    logger.info('='.repeat(70));
    logger.info(`Job ID: ${jobId}`);

    clearSnapshots();

    try {
      const plan = await remediationService.createRemediationPlan(jobId);

      logger.info('\nFINAL VALIDATION:');
      logger.info(`  Plan total tasks: ${plan.stats.pending}`);
      logger.info(`  By Source: EPUBCheck=${plan.stats.bySource?.epubCheck || 0}, ACE=${plan.stats.bySource?.ace || 0}, JS Auditor=${plan.stats.bySource?.jsAuditor || 0}`);
      logger.info(`  By Classification: Auto=${plan.stats.autoFixable}, QuickFix=${plan.stats.quickFixable}, Manual=${plan.stats.manualRequired}`);

      logger.info('\nTASK TYPES IN RESPONSE:');
      plan.tasks.forEach((task, i) => {
        logger.info(`  ${i + 1}. [${task.type}] ${task.issueCode} @ ${task.location || 'N/A'}`);
      });

      if (plan.tallyValidation && !plan.tallyValidation.isValid) {
        logger.error('TALLY VALIDATION FAILED - Issues may be missing');
        logger.info('\nALL SNAPSHOTS:');
        getAllSnapshots().forEach(snap => {
          logger.info(`  ${snap.stage}: ${snap.count} issues`);
        });
      } else {
        logger.info(`All issues included in plan`);
      }

      const responseData = {
        jobId: plan.jobId,
        fileName: plan.fileName,
        totalIssues: plan.totalIssues,
        tasks: plan.tasks,
        stats: plan.stats,
        tally: {
          audit: plan.auditTally ? {
            total: plan.auditTally.grandTotal,
            bySource: plan.auditTally.bySource,
            bySeverity: plan.auditTally.bySeverity,
          } : null,
          plan: plan.planTally ? {
            total: plan.planTally.grandTotal,
            bySource: plan.planTally.bySource,
            byClassification: plan.planTally.byClassification,
          } : null,
          validation: plan.tallyValidation ? {
            isValid: plan.tallyValidation.isValid,
            errors: plan.tallyValidation.errors,
            discrepancies: plan.tallyValidation.discrepancies,
          } : null,
        },
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
        _debug: process.env.NODE_ENV === 'development' ? {
          snapshots: getAllSnapshots(),
        } : undefined,
      };

      return res.json({
        success: true,
        data: responseData,
      });
    } catch (error) {
      logger.error('Failed to create remediation plan', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to create remediation plan',
      });
    }
  },

  async getRemediationPlan(req: Request, res: Response) {
    try {
      const { jobId } = req.params;
      const plan = await remediationService.getRemediationPlan(jobId);

      if (!plan) {
        return res.status(404).json({
          success: false,
          error: 'Remediation plan not found',
        });
      }

      return res.json({
        success: true,
        data: {
          jobId: plan.jobId,
          fileName: plan.fileName,
          totalIssues: plan.totalIssues,
          tasks: plan.tasks,
          stats: plan.stats,
          tally: {
            audit: plan.auditTally ? {
              total: plan.auditTally.grandTotal,
              bySource: plan.auditTally.bySource,
              bySeverity: plan.auditTally.bySeverity,
            } : null,
            plan: plan.planTally ? {
              total: plan.planTally.grandTotal,
              bySource: plan.planTally.bySource,
              byClassification: plan.planTally.byClassification,
            } : null,
            validation: plan.tallyValidation ? {
              isValid: plan.tallyValidation.isValid,
              errors: plan.tallyValidation.errors,
              discrepancies: plan.tallyValidation.discrepancies,
            } : null,
          },
          createdAt: plan.createdAt,
          updatedAt: plan.updatedAt,
        },
      });
    } catch (error) {
      logger.error('Failed to get remediation plan', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to get remediation plan',
      });
    }
  },

  async getSimilarIssuesGrouping(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      // Verify tenant access to the job
      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found or access denied',
        });
      }

      const grouping = await remediationService.getSimilarIssuesGrouping(jobId);

      return res.json({
        success: true,
        data: grouping,
      });
    } catch (error) {
      logger.error('Failed to group similar issues', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to group similar issues',
      });
    }
  },

  async startRemediation(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      // Verify tenant access to the job
      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found or access denied',
        });
      }

      const autoFixResults = await remediationService.autoApplyHighConfidenceFixes(jobId);

      const plan = await remediationService.getRemediationPlan(jobId);

      return res.json({
        success: true,
        data: {
          plan,
          autoFixResults,
          message: `${autoFixResults.applied} issues were automatically fixed`,
        },
      });
    } catch (error) {
      logger.error('Failed to start remediation', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to start remediation',
      });
    }
  },

  async getRemediationSummary(req: Request, res: Response) {
    try {
      const { jobId } = req.params;
      const summary = await remediationService.getRemediationSummary(jobId);

      return res.json({
        success: true,
        data: summary,
      });
    } catch (error) {
      logger.error('Failed to get remediation summary', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get remediation summary',
      });
    }
  },

  async updateTaskStatus(req: Request, res: Response) {
    try {
      const { jobId, taskId } = req.params;
      const { status, resolution, resolvedBy, notes, completionMethod } = req.body;

      if (!status) {
        return res.status(400).json({
          success: false,
          error: 'Status is required',
        });
      }

      const task = await remediationService.updateTaskStatus(
        jobId,
        taskId,
        status,
        resolution,
        resolvedBy,
        { notes, completionMethod }
      );

      return res.json({
        success: true,
        data: task,
      });
    } catch (error) {
      logger.error('Failed to update task', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to update task',
      });
    }
  },

  async markManualTaskFixed(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId, taskId } = req.params;
      const { notes, resolution } = req.body;
      const verifiedBy = req.user?.email || req.user?.id || 'user';

      const task = await remediationService.markManualTaskFixed(
        jobId,
        taskId,
        { notes, verifiedBy, resolution }
      );

      logger.info(`Manual task ${taskId} marked as fixed by ${verifiedBy}`);

      return res.json({
        success: true,
        data: task,
        message: 'Task marked as manually fixed',
      });
    } catch (error) {
      logger.error('Failed to mark task as fixed', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to mark task as fixed',
      });
    }
  },

  /**
   * Re-audits a remediated EPUB (5a-2). The re-audit runs on the worker as
   * its own job; this waits up to REAUDIT_WAIT_MS for it, so a quick one
   * answers exactly as before. A longer one answers 202 with its
   * reauditJobId, to poll at GET /epub/job/:jobId/reaudit/:reauditJobId.
   */
  async reauditEpub(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;

      // The EPUB comes as a multipart upload (direct callers), or as { fileId } of a file
      // uploaded through the presigned S3 flow (the frontend, like its other uploads; see
      // loadReauditUpload).
      let upload: { buffer: Buffer; originalname: string };
      if (req.file) {
        upload = { buffer: req.file.buffer, originalname: req.file.originalname };
      } else {
        const fileId = (req.body as { fileId?: unknown } | undefined)?.fileId;
        if (typeof fileId !== 'string' || !fileId.trim()) {
          return res.status(400).json({
            success: false,
            error: 'No EPUB file uploaded. Please upload the remediated EPUB file.',
          });
        }
        const tenantId = req.user?.tenantId;
        if (!tenantId) {
          return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        try {
          upload = await loadReauditUpload(fileId.trim(), tenantId);
        } catch (error) {
          if (error instanceof ReauditFileError) {
            return res.status(error.status).json({ success: false, error: error.message });
          }
          throw error;
        }
      }

      logger.info(`[Re-audit] Starting re-audit for job ${jobId}, file: ${upload.originalname}`);
      const { reauditJobId } = await startEpubReaudit(jobId, upload);

      const deadline = Date.now() + REAUDIT_WAIT_MS;
      let state = await getEpubReauditState(jobId, reauditJobId);
      while (state && (state.status === 'QUEUED' || state.status === 'PROCESSING') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, REAUDIT_POLL_MS));
        state = await getEpubReauditState(jobId, reauditJobId);
      }
      return sendReauditState(res, jobId, reauditJobId, state);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Re-audit failed';
      logger.error('Re-audit failed to start', error instanceof Error ? error : undefined);
      return res.status(500).json({ success: false, error: message });
    }
  },

  /** GET /epub/job/:jobId/reaudit/:reauditJobId -- a queued re-audit's status, or its result. */
  async getReauditResult(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId, reauditJobId } = req.params;
      const state = await getEpubReauditState(jobId, reauditJobId);
      return sendReauditState(res, jobId, reauditJobId, state);
    } catch (error) {
      logger.error('Failed to read re-audit result', error instanceof Error ? error : undefined);
      return res.status(500).json({ success: false, error: 'Failed to read the re-audit result' });
    }
  },

  async transferToAcr(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;

      const result = await remediationService.transferToAcr(jobId);

      logger.info(`[ACR Transfer] Job ${jobId}: ${result.transferredTasks} tasks transferred`);

      return res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      logger.error('ACR transfer failed', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to transfer to ACR workflow',
      });
    }
  },

  async getAcrWorkflow(req: AuthenticatedRequest, res: Response) {
    try {
      const { acrWorkflowId } = req.params;
      const tenantId = req.user?.tenantId;

      const workflow = await remediationService.getAcrWorkflow(acrWorkflowId, tenantId);

      if (!workflow) {
        return res.status(404).json({
          success: false,
          error: 'ACR workflow not found',
        });
      }

      return res.json({
        success: true,
        data: workflow,
      });
    } catch (error) {
      logger.error('Failed to get ACR workflow', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get ACR workflow',
      });
    }
  },

  async updateAcrCriteria(req: AuthenticatedRequest, res: Response) {
    try {
      const { acrWorkflowId, criteriaId } = req.params;
      const { status, notes } = req.body;
      const tenantId = req.user?.tenantId;
      const verifiedBy = req.user?.email || req.user?.id || 'user';

      if (!status || !['verified', 'failed', 'not_applicable'].includes(status)) {
        return res.status(400).json({
          success: false,
          error: 'Status must be one of: verified, failed, not_applicable',
        });
      }

      const result = await remediationService.updateAcrCriteriaStatus(
        acrWorkflowId,
        criteriaId,
        status,
        verifiedBy,
        notes,
        tenantId
      );

      return res.json({
        success: true,
        data: result,
        message: `Criteria ${criteriaId} updated to ${status}`,
      });
    } catch (error) {
      logger.error('Failed to update ACR criteria', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to update ACR criteria',
      });
    }
  },

  async runAutoRemediation(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found',
        });
      }

      const input = job.input as { fileName?: string } | null;
      const fileName = input?.fileName || 'document.epub';

      let epubBuffer = await fileStorageService.getRemediatedFile(jobId, fileName);
      if (!epubBuffer) {
        epubBuffer = await fileStorageService.getFile(jobId, fileName);
      }
      if (!epubBuffer) {
        return res.status(400).json({
          success: false,
          error: 'EPUB file not found. File may have been deleted or not uploaded.',
        });
      }

      const result = await autoRemediationService.runAutoRemediation(
        epubBuffer,
        jobId,
        fileName
      );

      await fileStorageService.saveRemediatedFile(
        jobId,
        result.remediatedFileName,
        result.remediatedBuffer
      );
      epubSpineService.clearCache(jobId);

      return res.json({
        success: true,
        data: {
          jobId: result.jobId,
          originalFileName: result.originalFileName,
          remediatedFileName: result.remediatedFileName,
          totalIssuesFixed: result.totalIssuesFixed,
          totalIssuesFailed: result.totalIssuesFailed,
          modifications: result.modifications,
          downloadUrl: `/api/v1/epub/job/${jobId}/download-remediated`,
          startedAt: result.startedAt,
          completedAt: result.completedAt,
        },
      });
    } catch (error) {
      logger.error('Auto-remediation failed', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Auto-remediation failed',
      });
    }
  },

  async getSupportedFixes(_req: Request, res: Response) {
    try {
      const codes = autoRemediationService.getSupportedIssueCodes();

      return res.json({
        success: true,
        data: {
          supportedCodes: codes,
          descriptions: {
            'EPUB-META-001': 'Add missing language declaration',
            'EPUB-META-002': 'Add accessibility feature metadata',
            'EPUB-META-003': 'Add accessibility summary',
            'EPUB-META-004': 'Add access mode metadata',
            'EPUB-SEM-001': 'Add lang attribute to HTML elements',
            'EPUB-SEM-002': 'Fix empty links with aria-label',
            'EPUB-SEM-003': 'Add ARIA roles to epub:type elements',
            'EPUB-IMG-001': 'Mark images without alt as decorative',
            'EPUB-STRUCT-002': 'Add headers to simple tables',
            'EPUB-STRUCT-003': 'Fix heading hierarchy',
            'EPUB-STRUCT-004': 'Add ARIA landmarks',
            'EPUB-NAV-001': 'Add skip navigation links',
            'EPUB-NAV-002': 'Add unique aria-labels to navigation landmarks',
            'EPUB-FIG-001': 'Add figure/figcaption structure',
            'PRH-COVER-ALT-EMPTY': 'Add cover image alt text (e.g. "Cover for [Book Title]")',
          },
        },
      });
    } catch (error) {
      logger.error('Failed to get supported fixes', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to get supported fixes',
      });
    }
  },

  async downloadRemediatedFile(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found',
        });
      }

      const reviewBlock = await getActiveReviewBlock(jobId);
      if (reviewBlock) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'BLOCKED_NEEDS_CORRECTION',
            message: 'This job is blocked from shipment: the most recent QC review flagged it as needing correction.',
            details: reviewBlock,
          },
        });
      }

      const output = job.output as { autoRemediation?: { remediatedFileName?: string } } | null;
      const remediatedFileName = output?.autoRemediation?.remediatedFileName;

      if (!remediatedFileName) {
        return res.status(404).json({
          success: false,
          error: 'No remediated file available. Run auto-remediation first.',
        });
      }

      const fileBuffer = await fileStorageService.getRemediatedFile(jobId, remediatedFileName);
      if (!fileBuffer) {
        return res.status(404).json({
          success: false,
          error: 'Remediated file not found on disk',
        });
      }

      res.setHeader('Content-Type', 'application/epub+zip');
      res.setHeader('Content-Disposition', `attachment; filename="${remediatedFileName}"`);
      res.setHeader('Content-Length', fileBuffer.length);
      return res.send(fileBuffer);
    } catch (error) {
      logger.error('Failed to download remediated file', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to download remediated file',
      });
    }
  },

  async applySpecificFix(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const { fixCode, options } = req.body;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      if (!fixCode) {
        return res.status(400).json({
          success: false,
          error: 'fixCode is required',
        });
      }

      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found',
        });
      }

      const input = job.input as { fileName?: string; filename?: string; fileId?: string; workflowId?: string };
      let originalFileName = input?.fileName || input?.filename || 'upload.epub';
      let remediatedFileName = originalFileName.replace(/\.epub$/i, '_remediated.epub');

      // Try to load from remediated file first (to preserve previous fixes)
      // Fall back to original if no remediated file exists yet
      let epubBuffer = await fileStorageService.getRemediatedFile(jobId, remediatedFileName);
      if (!epubBuffer) {
        epubBuffer = await fileStorageService.getFile(jobId, originalFileName);
      }

      // Agentic workflow fallback: file is stored via the File model (S3 in staging, local path in dev)
      if (!epubBuffer && input?.fileId) {
        const agenticFile = await prisma.file.findUnique({
          where: { id: input.fileId },
          select: { storageType: true, storagePath: true, path: true, tenantId: true, filename: true, originalName: true },
        });
        if (agenticFile) {
          originalFileName = agenticFile.originalName || agenticFile.filename;
          remediatedFileName = originalFileName.replace(/\.epub$/i, '_remediated.epub');

          // Prefer already-remediated version from workflow stateData if it exists
          if (input.workflowId) {
            const wf = await prisma.workflowInstance.findUnique({
              where: { id: input.workflowId },
              select: { stateData: true },
            });
            const sd = (wf?.stateData as { remediatedFilePath?: string }) ?? {};
            if (sd.remediatedFilePath) {
              try {
                if (agenticFile.storageType === 'S3') {
                  epubBuffer = await s3Service.getFileBuffer(sd.remediatedFilePath);
                } else {
                  const fsModule = await import('fs/promises');
                  epubBuffer = await fsModule.readFile(sd.remediatedFilePath);
                }
              } catch { /* fall through to original */ }
            }
          }

          // Fall back to original file
          if (!epubBuffer) {
            if (agenticFile.storageType === 'S3' && agenticFile.storagePath) {
              epubBuffer = await s3Service.getFileBuffer(agenticFile.storagePath);
            } else if (agenticFile.path) {
              try {
                const fsModule = await import('fs/promises');
                epubBuffer = Buffer.from(await fsModule.readFile(agenticFile.path));
              } catch { /* not found */ }
            }
          }
        }
      }

      if (!epubBuffer) {
        return res.status(404).json({
          success: false,
          error: 'EPUB file not found',
        });
      }

      const zip = await epubModifier.loadEPUB(epubBuffer);

      type ModificationResult = {
        success: boolean;
        filePath: string;
        modificationType: string;
        description: string;
        before?: string;
        after?: string;
      };
      let results: ModificationResult[] = [];

      switch (fixCode) {
        case 'EPUB-META-001':
          results = [await epubModifier.addLanguage(zip, options?.language)];
          break;
        case 'EPUB-META-002':
          results = await epubModifier.addAccessibilityMetadata(zip, options?.features);
          break;
        case 'EPUB-META-003':
          results = [await epubModifier.addAccessibilitySummary(zip, options?.summary)];
          break;
        case 'EPUB-SEM-001':
          results = await epubModifier.addHtmlLangAttributes(zip, options?.language);
          break;
        case 'EPUB-SEM-002':
          results = await epubModifier.fixEmptyLinks(zip);
          break;
        case 'EPUB-IMG-001':
          if (options?.imageAlts) {
            results = await epubModifier.addAltText(zip, options.imageAlts);
          } else {
            results = await epubModifier.addDecorativeAltAttributes(zip);
          }
          break;
        case 'PRH-COVER-ALT-EMPTY': {
          // Cover-image alt is REQUIRED by PRH — never marked decorative.
          // The FE quick-fix dialog must supply `options.imageAlts`
          // with at least one { imageSrc, altText } entry, where
          // altText is non-empty after trim. Reject the request
          // rather than falling back to addDecorativeAltAttributes —
          // that would silently mark the cover as decorative. Also
          // reject per-entry empty altText / imageSrc, otherwise a
          // payload like [{ imageSrc: '...', altText: '   ' }] would
          // produce empty alt and defeat the very rule we enforce.
          const validation = validateCoverAltPayload(options?.imageAlts);
          if (validation) {
            return res.status(400).json({ success: false, error: validation });
          }
          // Non-null assertion is safe — validateCoverAltPayload
          // returns null only when imageAlts is a non-empty array.
          results = await epubModifier.addAltText(zip, options!.imageAlts!);
          break;
        }
        case 'EPUB-STRUCT-002':
          results = await epubModifier.addTableHeaders(zip);
          break;
        case 'EPUB-STRUCT-003':
          results = await epubModifier.fixHeadingHierarchy(zip);
          break;
        case 'EPUB-STRUCT-004':
          results = await epubModifier.addAriaLandmarks(zip);
          break;
        case 'EPUB-NAV-001':
          results = await epubModifier.addSkipNavigation(zip);
          break;
        case 'EPUB-FIG-001':
          results = await epubModifier.addFigureStructure(zip);
          break;
        case 'EPUB-SEM-003':
          // Add ARIA roles to epub:type elements (Quick Fix)
          if (options?.changes && Array.isArray(options.changes)) {
            const epubTypesToFix = options.changes.map((change: { epubType: string; role: string }) => ({
              epubType: change.epubType,
              role: change.role,
            }));
            results = await epubModifier.addAriaRolesToEpubTypes(zip, epubTypesToFix);
          } else {
            return res.status(400).json({
              success: false,
              error: 'EPUB-SEM-003 requires options.changes array with epubType and role',
            });
          }
          break;
        case 'EPUB-NAV-002':
          // Add aria-labels to nav landmarks (Quick Fix)
          results = await epubModifier.addNavAriaLabels(zip, {
            toc: options?.tocLabel,
            landmarks: options?.landmarksLabel,
            pageList: options?.pageListLabel,
          });
          break;
        default:
          return res.status(400).json({
            success: false,
            error: `Unknown fix code: ${fixCode}`,
          });
      }

      const modifiedBuffer = await epubModifier.saveEPUB(zip);
      await fileStorageService.saveRemediatedFile(jobId, remediatedFileName, modifiedBuffer);
      epubSpineService.clearCache(jobId);

      // Filter results to only the target file if specified (prevents logging duplicate changes)
      const targetFile = options?.targetFile;
      let resultsToLog = results.filter(r => r.success);
      
      if (targetFile) {
        // Normalize paths for comparison (remove leading slashes, handle OEBPS prefix)
        const normalizeFilePath = (path: string) => {
          return path.replace(/^\/+/, '').replace(/^OEBPS\//, '');
        };
        const normalizedTarget = normalizeFilePath(targetFile);
        // Use exact normalized path comparison to prevent false positives (e.g., chapter1.xhtml matching chapter10.xhtml)
        resultsToLog = resultsToLog.filter(r => normalizeFilePath(r.filePath) === normalizedTarget);
        logger.info(`[SPECIFIC-FIX] Filtering to target file: ${targetFile}, matched ${resultsToLog.length} of ${results.filter(r => r.success).length} results`);
      }
      
      // Check for existing changes to prevent duplicates
      const existingChanges = await prisma.remediationChange.findMany({
        where: { jobId, ruleId: fixCode },
        select: { filePath: true }
      });
      const existingFilePaths = new Set(existingChanges.map(c => c.filePath));
      const newResultsToLog = resultsToLog.filter(r => !existingFilePaths.has(r.filePath));
      
      if (newResultsToLog.length < resultsToLog.length) {
        logger.info(`[SPECIFIC-FIX] Skipping ${resultsToLog.length - newResultsToLog.length} already logged changes`);
      }
      
      logger.info(`[SPECIFIC-FIX] Logging ${newResultsToLog.length} new changes for fixCode: ${fixCode}`);
      
      for (const result of newResultsToLog) {
        try {
          await comparisonService.logChange({
            jobId,
            ruleId: fixCode,
            filePath: result.filePath,
            changeType: mapFixTypeToChangeType(fixCode),
            description: result.description,
            beforeContent: result.before,
            afterContent: result.after,
            severity: 'MAJOR',
            wcagCriteria: extractWcagCriteria(fixCode),
            wcagLevel: extractWcagLevel(fixCode),
            appliedBy: req.user?.email || 'user',
          });
          logger.info(`[SPECIFIC-FIX] Logged change for ${result.filePath}`);
        } catch (logError) {
          logger.error(`[SPECIFIC-FIX] Failed to log change: ${logError instanceof Error ? logError.message : String(logError)} (jobId=${jobId}, filePath=${result.filePath})`);
        }
      }

      return res.json({
        success: true,
        data: {
          fixCode,
          results,
          changesLogged: newResultsToLog.length,
          downloadUrl: `/api/v1/epub/job/${jobId}/download-remediated`,
        },
      });
    } catch (error) {
      logger.error('Failed to apply specific fix', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to apply fix',
      });
    }
  },

  async getComparison(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found',
        });
      }

      const input = job.input as { fileName?: string };
      const fileName = input?.fileName || 'upload.epub';

      const originalBuffer = await fileStorageService.getFile(jobId, fileName);
      const remediatedBuffer = await fileStorageService.getRemediatedFile(jobId, fileName);

      if (!originalBuffer || !remediatedBuffer) {
        return res.status(404).json({
          success: false,
          error: 'Both original and remediated files required',
        });
      }

      const comparison = await epubComparisonService.compareEPUBs(
        originalBuffer,
        remediatedBuffer,
        jobId,
        fileName
      );

      return res.json({
        success: true,
        data: comparison,
      });
    } catch (error) {
      logger.error('Failed to generate comparison', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to generate comparison',
      });
    }
  },

  async getComparisonSummary(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: 'Job not found',
        });
      }

      const input = job.input as { fileName?: string };
      const fileName = input?.fileName || 'upload.epub';

      const originalBuffer = await fileStorageService.getFile(jobId, fileName);
      const remediatedBuffer = await fileStorageService.getRemediatedFile(jobId, fileName);

      if (!originalBuffer || !remediatedBuffer) {
        return res.status(404).json({
          success: false,
          error: 'Both original and remediated files required',
        });
      }

      const comparison = await epubComparisonService.compareEPUBs(
        originalBuffer,
        remediatedBuffer,
        jobId,
        fileName
      );

      return res.json({
        success: true,
        data: {
          jobId: comparison.jobId,
          originalFileName: comparison.originalFileName,
          remediatedFileName: comparison.remediatedFileName,
          summary: comparison.summary,
          modifications: comparison.modifications,
          generatedAt: comparison.generatedAt,
        },
      });
    } catch (error) {
      logger.error('Failed to generate comparison summary', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to generate comparison',
      });
    }
  },

  async createBatch(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobIds, options } = req.body;
      const tenantId = req.user?.tenantId;
      const userId = req.user?.id;

      if (!tenantId || !userId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      if (!jobIds || !Array.isArray(jobIds) || jobIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'jobIds array is required',
        });
      }

      if (jobIds.length > 100) {
        return res.status(400).json({
          success: false,
          error: 'Maximum 100 jobs per batch',
        });
      }

      const batch = await batchRemediationService.createBatch(
        jobIds,
        tenantId,
        userId,
        options || {}
      );

      return res.status(201).json({
        success: true,
        data: batch,
      });
    } catch (error) {
      logger.error('Failed to create batch', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to create batch',
      });
    }
  },

  async startBatch(req: AuthenticatedRequest, res: Response) {
    try {
      const { batchId } = req.params;
      const { options } = req.body;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const batch = await batchRemediationService.getBatchStatus(batchId, tenantId);

      if (!batch) {
        return res.status(404).json({
          success: false,
          error: 'Batch not found',
        });
      }

      if (batch.status !== 'pending') {
        return res.status(400).json({
          success: false,
          error: `Batch cannot be started (status: ${batch.status})`,
        });
      }

      batchRemediationService.processBatch(batchId, tenantId, options || {})
        .catch(err => logger.error(`Batch ${batchId} processing error`, err));

      return res.json({
        success: true,
        data: { ...batch, status: 'processing' },
        message: 'Batch processing started',
      });
    } catch (error) {
      logger.error('Failed to start batch', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to start batch',
      });
    }
  },

  async getBatchStatus(req: AuthenticatedRequest, res: Response) {
    try {
      const { batchId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const batch = await batchRemediationService.getBatchStatus(batchId, tenantId);

      if (!batch) {
        return res.status(404).json({
          success: false,
          error: 'Batch not found',
        });
      }

      return res.json({
        success: true,
        data: batch,
      });
    } catch (error) {
      logger.error('Failed to get batch status', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get batch status',
      });
    }
  },

  async cancelBatch(req: AuthenticatedRequest, res: Response) {
    try {
      const { batchId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const batch = await batchRemediationService.cancelBatch(batchId, tenantId);

      return res.json({
        success: true,
        data: batch,
        message: 'Batch cancelled',
      });
    } catch (error) {
      logger.error('Failed to cancel batch', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to cancel batch',
      });
    }
  },

  async retryBatchJob(req: AuthenticatedRequest, res: Response) {
    try {
      const { batchId, jobId } = req.params;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const job = await batchRemediationService.retryJob(batchId, jobId, tenantId);

      return res.json({
        success: true,
        data: job,
        message: 'Job retry completed',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to retry job';
      logger.error(`Failed to retry batch job: ${message}`);
      return res.status(400).json({
        success: false,
        error: message,
      });
    }
  },

  async listBatches(req: AuthenticatedRequest, res: Response) {
    try {
      const tenantId = req.user?.tenantId;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      if (limit < 1 || limit > 100) {
        return res.status(400).json({
          success: false,
          error: 'Limit must be between 1 and 100',
        });
      }

      const { batches, total } = await batchRemediationService.listBatches(
        tenantId,
        page,
        limit
      );

      return res.json({
        success: true,
        data: {
          batches,
          total,
          page,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      logger.error('Failed to list batches', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to list batches',
      });
    }
  },

  async exportRemediated(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;
      const includeOriginal = req.query.includeOriginal === 'true';
      const includeComparison = req.query.includeComparison === 'true';
      const includeReport = req.query.includeReport === 'true';
      // PRH conformance bundling defaults to true (soft on-by-default
      // for any export — service skips silently on non-PRH jobs).
      // FE can opt out with ?includePrhConformance=false on the rare
      // case it doesn't want the extra files.
      const includePrhConformance = req.query.includePrhConformance !== 'false';

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const reviewBlock = await getActiveReviewBlock(jobId);
      if (reviewBlock) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'BLOCKED_NEEDS_CORRECTION',
            message: 'This job is blocked from shipment: the most recent QC review flagged it as needing correction.',
            details: reviewBlock,
          },
        });
      }

      const result = await epubExportService.exportRemediated(jobId, tenantId, {
        includeOriginal,
        includeComparison,
        includeReport,
        includePrhConformance,
      });

      res.setHeader('Content-Type', result.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Content-Length', result.size);

      return res.send(result.buffer);
    } catch (error) {
      logger.error('Failed to export remediated EPUB', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to export',
      });
    }
  },

  /**
   * Preflight check used by the FE before triggering an export.
   * Returns whether the job has outstanding P1/P2 PRH issues that
   * the operator should confirm before delivery. Non-PRH jobs
   * return { applicable: false } so the FE can hide the PRH UI.
   *
   * Soft warning, not a hard block — the FE renders a confirmation
   * dialog listing outstanding issues; operator can override and
   * proceed to export.
   */
  async getPrhExportPreflight(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }
      // Defence-in-depth: verify the job belongs to this tenant.
      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId }, select: { id: true } });
      if (!job) {
        return res.status(404).json({ success: false, error: 'Job not found' });
      }

      const preflight = await epubExportService.getPrhConformancePreflight(jobId);
      return res.json({ success: true, data: preflight });
    } catch (error) {
      logger.error('PRH export preflight failed', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Preflight check failed',
      });
    }
  },

  async exportBatch(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobIds, options } = req.body;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      if (!jobIds || !Array.isArray(jobIds) || jobIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'jobIds array is required',
        });
      }

      if (jobIds.length > 100) {
        return res.status(400).json({
          success: false,
          error: 'Maximum 100 jobs per export',
        });
      }

      const result = await epubExportService.exportBatch(jobIds, tenantId, options || {});

      res.setHeader('Content-Type', result.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Content-Length', result.size);

      return res.send(result.buffer);
    } catch (error) {
      logger.error('Failed to export batch', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to export batch',
      });
    }
  },

  async getAccessibilityReport(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;
      const format = req.query.format as string || 'json';

      if (!tenantId) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
      }

      const report = await epubExportService.generateAccessibilityReport(jobId, tenantId);

      if (format === 'md' || format === 'markdown') {
        const md = epubExportService.generateReportMarkdown(report);
        res.setHeader('Content-Type', 'text/markdown');
        return res.send(md);
      }

      return res.json({
        success: true,
        data: report,
      });
    } catch (error) {
      logger.error('Failed to generate report', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to generate report',
      });
    }
  },

  async applyQuickFix(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const { issueId, changes, fixCode, taskId, options } = req.body;
      const tenantId = req.user?.tenantId;

      logger.debug(`applyQuickFix called: jobId=${jobId}, fixCode=${fixCode}, taskId=${taskId}, issueId=${issueId}`);

      if (!tenantId) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });
      if (!job) {
        return res.status(404).json({ success: false, error: 'Job not found' });
      }

      const input = job.input as { fileName?: string };
      const originalFileName = input?.fileName || 'upload.epub';
      const remediatedFileName = originalFileName.replace(/\.epub$/i, '_remediated.epub');

      let epubBuffer = await fileStorageService.getRemediatedFile(jobId, remediatedFileName);
      if (!epubBuffer) {
        epubBuffer = await fileStorageService.getFile(jobId, originalFileName);
      }

      if (!epubBuffer) {
        return res.status(404).json({ success: false, error: 'EPUB file not found' });
      }

      const zip = await epubModifier.loadEPUB(epubBuffer);

      type ModificationResult = {
        success: boolean;
        filePath: string;
        modificationType: string;
        description: string;
        before?: string;
        after?: string;
      };

      let results: ModificationResult[] = [];
      let modifiedFiles: string[] = [];
      let hasErrors = false;

      const epubTypesToFix: Array<{ epubType: string; role: string }> = [];

      if (fixCode === 'EPUB-SEM-003' || fixCode === 'EPUB-TYPE-HAS-MATCHING-ROLE') {
        if (options?.epubTypes && Array.isArray(options.epubTypes)) {
          epubTypesToFix.push(...options.epubTypes);
        } else if (options?.epubType && options?.role) {
          epubTypesToFix.push({ epubType: options.epubType, role: options.role });
        }
      }

      if (changes && Array.isArray(changes)) {
        for (const change of changes) {
          const epubTypeMatch = change.oldContent?.match(/epub:type="([^"]+)"/);
          const roleMatch = change.content?.match(/role="([^"]+)"/) || change.newContent?.match(/role="([^"]+)"/);

          if (epubTypeMatch && roleMatch) {
            const epubType = epubTypeMatch[1];
            const role = roleMatch[1];

            if (!epubTypesToFix.find(e => e.epubType === epubType)) {
              epubTypesToFix.push({ epubType, role });
            }
          }
        }
      }

      if (epubTypesToFix.length > 0) {
        logger.debug(`Using EPUB-TYPE case with regex method: ${epubTypesToFix.length} types to fix`);

        results = await epubModifier.addAriaRolesToEpubTypes(zip, epubTypesToFix);
        logger.debug(`addAriaRolesToEpubTypes completed: ${results.length} modifications`);

        if (results.length > 0) {
          const modifiedBuffer = await epubModifier.saveEPUB(zip);
          await fileStorageService.saveRemediatedFile(jobId, remediatedFileName, modifiedBuffer);
          epubSpineService.clearCache(jobId);

          for (const result of results.filter(r => r.success)) {
            try {
              await comparisonService.logChange({
                jobId,
                taskId: taskId || undefined,
                issueId: issueId || undefined,
                ruleId: fixCode || 'EPUB-SEM-003',
                filePath: result.filePath,
                changeType: 'add-aria-role',
                description: result.description,
                beforeContent: result.before,
                afterContent: result.after,
                severity: 'MAJOR',
                wcagCriteria: extractWcagCriteria(fixCode || 'EPUB-SEM-003'),
                wcagLevel: extractWcagLevel(fixCode || 'EPUB-SEM-003'),
                appliedBy: req.user?.email || 'user',
              });
            } catch (logError) {
              logger.warn(`Failed to log remediation change: ${logError instanceof Error ? logError.message : String(logError)} (jobId=${jobId})`);
            }
          }
        }

        let tasksAutoCompleted = 0;
        try {
          const plan = await remediationService.getRemediationPlan(jobId);

          if (plan?.tasks && Array.isArray(plan.tasks)) {
            const relatedTasks = plan.tasks.filter((t: { status?: string; issueCode?: string; id?: string }) => {
              if (t.status === 'completed') return false;

              const issueCode = String(t.issueCode || '').toUpperCase();
              const isEpubTypeIssue =
                issueCode.includes('EPUB-TYPE') ||
                issueCode.includes('EPUB_TYPE') ||
                issueCode.includes('MATCHING-ROLE') ||
                issueCode.includes('MATCHING_ROLE') ||
                issueCode === 'EPUB-SEM-003';

              return isEpubTypeIssue;
            });

            logger.debug(`Found ${relatedTasks.length} epub:type tasks to auto-complete`);

            for (const task of relatedTasks) {
              try {
                await remediationService.updateTaskStatus(
                  jobId,
                  task.id,
                  'completed',
                  `Auto-completed: ARIA roles added to all epub:type elements`,
                  req.user?.email || 'system'
                );
                tasksAutoCompleted++;
                logger.debug(`Auto-completed task: ${task.id} (${task.issueCode})`);
              } catch (err) {
                logger.error(`Failed to auto-complete task ${task.id}`, err instanceof Error ? err : undefined);
              }
            }
          }
        } catch (err) {
          logger.error('Auto-complete error', err instanceof Error ? err : undefined);
        }

        logger.debug(`Total tasks auto-completed: ${tasksAutoCompleted}`);

        return res.json({
          success: true,
          data: {
            results,
            modificationsCount: results.length,
            tasksAutoCompleted,
            message: `Applied ${results.length} fixes, auto-completed ${tasksAutoCompleted} tasks`,
            downloadUrl: `/api/v1/epub/job/${jobId}/download-remediated`,
          },
        });
      }

      if (changes && Array.isArray(changes) && changes.length > 0) {
        logger.info(`Applying quick fix for job ${jobId}, issue ${issueId}`);
        logger.info(`Changes: ${JSON.stringify(changes, null, 2)}`);

        const result = await epubModifier.applyQuickFix(zip, changes, jobId, issueId);
        results = result.results;
        modifiedFiles = result.modifiedFiles;
        hasErrors = result.hasErrors;
      } else {
        return res.status(400).json({
          success: false,
          error: 'Either fixCode with options or changes array is required',
        });
      }

      if (modifiedFiles.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'No files were modified',
          data: { results },
        });
      }

      const modifiedBuffer = await epubModifier.saveEPUB(zip);
      await fileStorageService.saveRemediatedFile(jobId, remediatedFileName, modifiedBuffer);
      epubSpineService.clearCache(jobId);

      const successfulResults = results.filter(r => r.success);
      logger.info(`[QUICKFIX-LOG] Total results: ${results.length}, Successful: ${successfulResults.length}`);
      
      for (const result of successfulResults) {
        logger.info(`[QUICKFIX-LOG] Logging change for file: ${result.filePath}`);
        logger.info(`[QUICKFIX-LOG] changeType: ${mapFixTypeToChangeType(fixCode || 'quick-fix')}`);
        logger.info(`[QUICKFIX-LOG] description: ${result.description}`);
        logger.info(`[QUICKFIX-LOG] before length: ${result.before?.length || 0}, after length: ${result.after?.length || 0}`);
        
        try {
          const changeData = {
            jobId,
            taskId: taskId || undefined,
            issueId: issueId || undefined,
            ruleId: fixCode || undefined,
            filePath: result.filePath,
            changeType: mapFixTypeToChangeType(fixCode || 'quick-fix'),
            description: result.description,
            beforeContent: result.before,
            afterContent: result.after,
            severity: 'MAJOR' as const,
            wcagCriteria: extractWcagCriteria(fixCode || ''),
            wcagLevel: extractWcagLevel(fixCode || ''),
            appliedBy: req.user?.email || 'user',
          };
          logger.info(`[QUICKFIX-LOG] Calling comparisonService.logChange with: ${JSON.stringify(changeData, null, 2)}`);
          
          const logResult = await comparisonService.logChange(changeData);
          logger.info(`[QUICKFIX-LOG] logChange result: ${JSON.stringify(logResult)}`);
        } catch (logError) {
          logger.error(`[QUICKFIX-LOG] Failed to log remediation change: ${logError instanceof Error ? logError.message : String(logError)} (jobId=${jobId})`);
        }
      }

      const successCount = results.filter(r => r.success).length;
      const failCount = results.filter(r => !r.success).length;

      let tasksUpdated = 0;
      if (successCount > 0) {
        try {
          const taskToUpdate = taskId || issueId;
          if (taskToUpdate) {
            const plan = await remediationService.getRemediationPlan(jobId);
            const task = plan?.tasks.find((t: { id?: string; issueId?: string }) => t.id === taskToUpdate || t.issueId === taskToUpdate);
            if (task) {
              await remediationService.updateTaskStatus(
                jobId,
                task.id,
                'completed',
                'Quick fix applied',
                req.user?.email || req.user?.id || 'user',
                { completionMethod: 'auto' }
              );
              tasksUpdated = 1;
              logger.debug(`Task ${task.id} marked as completed`);
            }
          }
        } catch (taskError) {
          logger.error('Failed to update task status', taskError instanceof Error ? taskError : undefined);
        }
      }

      return res.json({
        success: !hasErrors,
        data: {
          success: failCount === 0,
          successCount,
          failCount,
          modifiedFiles,
          results,
          tasksUpdated,
          downloadUrl: `/api/v1/epub/job/${jobId}/download-remediated`,
        },
      });
    } catch (error) {
      logger.error('applyQuickFix error', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to apply fix',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },

  async scanEpubTypes(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const tenantId = req.user?.tenantId;

      logger.debug(`scanEpubTypes called: jobId=${jobId}, tenantId=${tenantId}`);

      if (!tenantId) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const job = await prisma.job.findFirst({ where: { id: jobId, tenantId } });
      if (!job) {
        return res.status(404).json({ success: false, error: 'Job not found' });
      }

      const input = job.input as { fileName?: string } | null;
      const fileName = input?.fileName || 'document.epub';

      let epubBuffer = await fileStorageService.getRemediatedFile(
        jobId,
        fileName.replace(/\.epub$/i, '_remediated.epub')
      );

      if (!epubBuffer) {
        epubBuffer = await fileStorageService.getFile(jobId, fileName);
      }

      if (!epubBuffer) {
        return res.status(404).json({ success: false, error: 'EPUB file not found' });
      }

      const zip = await epubModifier.loadEPUB(epubBuffer);
      const result = await epubModifier.scanEpubTypes(zip);

      logger.debug(`scanEpubTypes result: ${result.epubTypes.length} epub:types found`);

      return res.json({ success: true, data: result });
    } catch (error) {
      logger.error('scanEpubTypes error', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: 'Failed to scan file',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },

  async markTaskFixed(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId, taskId } = req.params;
      const { resolution } = req.body;

      const task = await remediationService.updateTaskStatus(
        jobId,
        taskId,
        'completed',
        resolution || 'Marked as fixed via Quick Fix Panel',
        req.user?.email || 'system'
      );

      return res.json({ success: true, data: task });
    } catch (error) {
      logger.error('markTaskFixed error', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to mark task as fixed',
      });
    }
  },

  async applyBatchQuickFix(req: AuthenticatedRequest, res: Response) {
    try {
      const { jobId } = req.params;
      const { taskIds, issueIds, fixCode, fixType, options } = req.body;
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      const ids = taskIds || issueIds;
      const code = fixCode || fixType;

      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ 
          success: false, 
          error: 'taskIds/issueIds array is required and must not be empty' 
        });
      }

      if (!code) {
        return res.status(400).json({ success: false, error: 'fixCode/fixType is required' });
      }

      logger.info(`[Batch Quick Fix] Applying ${code} to ${ids.length} tasks in job ${jobId}`);

      const job = await prisma.job.findFirst({
        where: { id: jobId, tenantId },
      });

      if (!job) {
        return res.status(404).json({ success: false, error: 'Job not found' });
      }

      const input = job.input as { fileName?: string };
      const originalFileName = input?.fileName || 'upload.epub';
      const remediatedFileName = originalFileName.replace(/\.epub$/i, '_remediated.epub');

      let epubBuffer = await fileStorageService.getRemediatedFile(jobId, remediatedFileName);
      if (!epubBuffer) {
        epubBuffer = await fileStorageService.getFile(jobId, originalFileName);
      }

      if (!epubBuffer) {
        return res.status(404).json({ success: false, error: 'EPUB file not found' });
      }

      const zip = await epubModifier.loadEPUB(epubBuffer);

      const results: { 
        successful: Array<{ taskId: string; filePath: string; description: string }>;
        failed: Array<{ taskId: string; error: string }>;
        totalAttempted: number;
      } = {
        successful: [],
        failed: [],
        totalAttempted: ids.length
      };

      type ModificationResult = {
        success: boolean;
        filePath: string;
        modificationType: string;
        description: string;
        before?: string;
        after?: string;
      };
      let allResults: ModificationResult[] = [];

      switch (code) {
        case 'EPUB-META-001':
          allResults = [await epubModifier.addLanguage(zip, options?.language)];
          break;
        case 'EPUB-META-002':
          allResults = await epubModifier.addAccessibilityMetadata(zip, options?.features);
          break;
        case 'EPUB-META-003':
          allResults = [await epubModifier.addAccessibilitySummary(zip, options?.summary)];
          break;
        case 'EPUB-SEM-001':
          allResults = await epubModifier.addHtmlLangAttributes(zip, options?.language);
          break;
        case 'EPUB-SEM-002':
          allResults = await epubModifier.fixEmptyLinks(zip);
          break;
        case 'EPUB-IMG-001':
          if (options?.imageAlts) {
            allResults = await epubModifier.addAltText(zip, options.imageAlts);
          } else {
            allResults = await epubModifier.addDecorativeAltAttributes(zip);
          }
          break;
        case 'PRH-COVER-ALT-EMPTY': {
          // Same contract as the applyQuickFix arm — cover image alt
          // is REQUIRED, every entry must carry a non-empty imageSrc
          // and a non-whitespace altText (empty alt would silently
          // defeat the rule).
          const validation = validateCoverAltPayload(options?.imageAlts);
          if (validation) {
            return res.status(400).json({ success: false, error: validation });
          }
          allResults = await epubModifier.addAltText(zip, options!.imageAlts!);
          break;
        }
        case 'EPUB-STRUCT-002':
          allResults = await epubModifier.addTableHeaders(zip);
          break;
        case 'EPUB-STRUCT-003':
          allResults = await epubModifier.fixHeadingHierarchy(zip);
          break;
        case 'EPUB-STRUCT-004':
          allResults = await epubModifier.addAriaLandmarks(zip);
          break;
        case 'EPUB-NAV-001':
          allResults = await epubModifier.addSkipNavigation(zip);
          break;
        case 'EPUB-FIG-001':
          allResults = await epubModifier.addFigureStructure(zip);
          break;
        default:
          return res.status(400).json({ success: false, error: `Unknown fix code: ${code}` });
      }

      const successfulResults = allResults.filter(r => r.success);
      const successfulFilePaths = new Set(successfulResults.map(r => r.filePath));

      // Fetch plan once outside the loop to avoid redundant DB queries
      const plan = await remediationService.getRemediationPlan(jobId);

      for (const taskId of ids) {
        try {
          const task = plan?.tasks.find((t: { id: string }) => t.id === taskId);

          if (!task) {
            results.failed.push({ taskId, error: 'Task not found' });
            continue;
          }

          const normalizeFilePath = (p: string) => p.replace(/^\/+/, '').replace(/^OEBPS\//, '');
          const taskFilePath = task.filePath || '';
          const taskFileNormalized = normalizeFilePath(taskFilePath);

          // Use exact normalized path comparison to prevent false positives
          const matchingResult = successfulResults.find(r => 
            normalizeFilePath(r.filePath) === taskFileNormalized
          );

          // Only mark completed if this specific task's file was fixed
          const taskFileWasFixed = matchingResult || successfulFilePaths.has(taskFilePath);
          
          if (taskFileWasFixed) {
            await remediationService.updateTaskStatus(
              jobId,
              taskId,
              'completed',
              `Applied via batch quick fix: ${code}`,
              req.user?.email || 'system'
            );

            // Update Issue record only if task has a valid issueId and verify job ownership
            if (task.issueId) {
              try {
                // Verify issue belongs to this job via validationResult chain before updating
                const issue = await prisma.issue.findFirst({
                  where: { id: task.issueId },
                  include: { validationResult: { select: { jobId: true } } }
                });
                
                if (issue && issue.validationResult.jobId === jobId) {
                  await prisma.issue.update({
                    where: { id: task.issueId },
                    data: {
                      status: 'FIXED',
                      fixedAt: new Date(),
                      fixedBy: req.user?.email || 'system'
                    }
                  });
                  logger.debug(`[Batch Quick Fix] Updated issue status to FIXED: ${task.issueId}`);
                } else {
                  logger.warn(`[Batch Quick Fix] Issue not found or does not belong to job: ${task.issueId}`);
                }
              } catch (issueUpdateError) {
                // Issue may not exist, log but don't fail
                logger.warn(`[Batch Quick Fix] Could not update Issue record: ${task.issueId}: ${issueUpdateError instanceof Error ? issueUpdateError.message : String(issueUpdateError)}`);
              }
            }

            results.successful.push({
              taskId,
              filePath: taskFilePath,
              description: matchingResult?.description || `Applied ${code}`
            });
          } else {
            results.failed.push({ taskId, error: 'No matching fix result for this task\'s file' });
          }
        } catch (taskError) {
          logger.error(`[Batch Quick Fix] Error processing task ${taskId}`, taskError instanceof Error ? taskError : undefined);
          results.failed.push({ 
            taskId, 
            error: taskError instanceof Error ? taskError.message : 'Unknown error' 
          });
        }
      }

      if (results.successful.length > 0) {
        const modifiedBuffer = await epubModifier.saveEPUB(zip);
        await fileStorageService.saveRemediatedFile(jobId, remediatedFileName, modifiedBuffer);
        epubSpineService.clearCache(jobId);
        logger.info(`[Batch Quick Fix] Saved remediated EPUB after ${results.successful.length} fixes`);

        for (const result of successfulResults) {
          try {
            await comparisonService.logChange({
              jobId,
              ruleId: code,
              filePath: result.filePath,
              changeType: mapFixTypeToChangeType(code),
              description: result.description,
              beforeContent: result.before,
              afterContent: result.after,
              severity: 'MAJOR',
              wcagCriteria: extractWcagCriteria(code),
              wcagLevel: extractWcagLevel(code),
              appliedBy: req.user?.email || 'user',
            });
          } catch (logError) {
            logger.warn(`[Batch Quick Fix] Failed to log change for ${result.filePath}: ${logError instanceof Error ? logError.message : String(logError)}`);
          }
        }
      }

      logger.info(`[Batch Quick Fix] Results: ${results.successful.length} successful, ${results.failed.length} failed`);

      return res.json({
        success: true,
        data: {
          results,
          message: `Applied fixes to ${results.successful.length} of ${results.totalAttempted} tasks`,
          downloadUrl: `/api/v1/epub/job/${jobId}/download-remediated`,
        },
      });
    } catch (error) {
      logger.error('[Batch Quick Fix] Error', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to apply batch fixes',
      });
    }
  },

  async getImage(req: Request, res: Response) {
    try {
      const { jobId } = req.params;
      const imagePath = req.params[0] || req.query.path as string;

      if (!imagePath) {
        return res.status(400).json({
          success: false,
          error: 'imagePath is required',
        });
      }

      logger.info(`[Image] Serving image for job ${jobId}: ${imagePath}`);

      const { epubContentService } = await import('../services/epub/epub-content.service');

      const authReq = req as AuthenticatedRequest;
      const userId = authReq.user?.id;

      const contentResult = await epubContentService.getContent(jobId, imagePath, userId);

      if (!contentResult) {
        return res.status(404).json({
          success: false,
          error: 'Image not found in EPUB',
        });
      }

      if (!contentResult.contentType.startsWith('image/')) {
        return res.status(400).json({
          success: false,
          error: 'Requested file is not an image',
        });
      }

      const isBase64 = contentResult.contentType.includes('base64');
      const imageBuffer = isBase64
        ? Buffer.from(contentResult.content, 'base64')
        : Buffer.from(contentResult.content);

      const mimeType = contentResult.contentType.replace(';base64', '');

      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      return res.send(imageBuffer);
    } catch (error) {
      logger.error('[Image] Failed to serve image', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to serve image',
      });
    }
  },

  async getAsset(req: Request, res: Response) {
    try {
      const { jobId } = req.params;
      const assetPath = decodeURIComponent(req.params[0] || req.query.path as string || '');

      if (!assetPath) {
        return res.status(400).json({
          success: false,
          error: 'Asset path is required',
        });
      }

      // Security: prevent path traversal
      if (assetPath.includes('..') || assetPath.startsWith('/')) {
        logger.warn(`[Asset] Path traversal attempt blocked for job ${jobId}: ${assetPath}`);
        return res.status(400).json({
          success: false,
          error: 'Invalid asset path',
        });
      }

      logger.info(`[Asset] Serving asset for job ${jobId}: ${assetPath}`);

      const { epubContentService } = await import('../services/epub/epub-content.service');

      const authReq = req as AuthenticatedRequest;
      const userId = authReq.user?.id;

      const contentResult = await epubContentService.getContent(jobId, assetPath, userId);

      if (!contentResult) {
        return res.status(404).json({
          success: false,
          error: 'Asset not found in EPUB',
        });
      }

      const isBase64 = contentResult.contentType.includes('base64');
      const assetBuffer = isBase64
        ? Buffer.from(contentResult.content, 'base64')
        : Buffer.from(contentResult.content);

      const mimeType = contentResult.contentType.replace(';base64', '');

      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      return res.send(assetBuffer);
    } catch (error) {
      logger.error('[Asset] Failed to serve asset', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to serve asset',
      });
    }
  },

  async generateImageAltText(req: Request, res: Response) {
    try {
      const { jobId } = req.params;
      const { imagePath, imageType } = req.body;

      logger.info(`[Alt Text] Request received for job ${jobId}`, {
        imagePath,
        imageType,
        body: JSON.stringify(req.body),
      });

      if (!imagePath) {
        logger.warn(`[Alt Text] Missing imagePath in request body: ${JSON.stringify(req.body)}`);
        return res.status(400).json({
          success: false,
          error: 'imagePath is required. Send { imagePath: "OEBPS/images/file.png", imageType: "informative" }',
        });
      }

      // PRH UK AI policy gate (Style Guide Appendix 7). When the
      // job is PRH-UK AND the tenant has not flipped the
      // aiAltTextEnabled flag, this returns a 403 with the
      // structured PRH_AI_DISABLED payload and bails out.
      if (await gateAiAltText(req, res, jobId)) return;

      logger.info(`[Alt Text] Generating for job ${jobId}, image: ${imagePath}`);

      const { epubContentService } = await import('../services/epub/epub-content.service');
      const { photoAltGenerator } = await import('../services/alt-text/photo-alt-generator.service');

      const authReq = req as AuthenticatedRequest;
      const userId = authReq.user?.id;

      const contentResult = await epubContentService.getContent(jobId, imagePath, userId);

      if (!contentResult) {
        return res.status(404).json({
          success: false,
          error: 'Image not found in EPUB',
        });
      }

      if (!contentResult.contentType.startsWith('image/')) {
        return res.status(400).json({
          success: false,
          error: 'Requested file is not an image',
        });
      }

      const isBase64 = contentResult.contentType.includes('base64');
      const imageBuffer = isBase64
        ? Buffer.from(contentResult.content, 'base64')
        : Buffer.from(contentResult.content);

      const mimeType = contentResult.contentType.replace(';base64', '');

      const altTextResult = await photoAltGenerator.generateAltText(imageBuffer, mimeType);

      let longDescription = altTextResult.extendedAlt;
      let imageClassification = imageType || 'informative';

      if (imageType === 'complex') {
        const complexPrompt = `
This is a complex image that requires detailed description.
Provide a comprehensive description (300-500 words) suitable for aria-describedby.
Include:
- Overall purpose and structure
- Key data points or information
- Trends, patterns, or relationships
- Any text visible in the image
- Context for understanding the image

Return JSON only (no markdown):
{
  "longDescription": "detailed prose description",
  "imageType": "BAR_CHART|LINE_CHART|PIE_CHART|FLOWCHART|DIAGRAM|TABLE|INFOGRAPHIC|OTHER"
}
`;
        try {
          const { GoogleGenerativeAI } = await import('@google/generative-ai');
          const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
          const model = genAI.getGenerativeModel({ model: 'gemini-1.5-pro' });

          const imagePart = {
            inlineData: {
              data: imageBuffer.toString('base64'),
              mimeType,
            },
          };

          const result = await model.generateContent([complexPrompt, imagePart]);
          const response = await result.response;
          const text = response.text();
          const parsed = JSON.parse(text.replace(/```json\n?|\n?```/g, ''));

          longDescription = parsed.longDescription || longDescription;
          imageClassification = parsed.imageType || 'COMPLEX';
        } catch (complexError) {
          logger.warn('[Alt Text] Complex description generation failed, using extended alt', complexError instanceof Error ? complexError : undefined);
        }
      }

      logger.info(`[Alt Text] Generated for ${imagePath}: confidence=${altTextResult.confidence}, flags=${altTextResult.flags.join(',')}`);

      return res.json({
        success: true,
        data: {
          shortAlt: altTextResult.shortAlt,
          longDescription,
          confidence: altTextResult.confidence,
          flags: altTextResult.flags,
          imageType: imageClassification,
          needsReview: photoAltGenerator.needsHumanReview(altTextResult),
          generatedAt: altTextResult.generatedAt,
          model: altTextResult.aiModel,
        },
      });
    } catch (error) {
      logger.error('[Alt Text] Generation failed', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to generate alt text',
      });
    }
  },

  async getFixTemplate(req: Request, res: Response) {
    try {
      const { issueCode } = req.params;
      const { suggestion } = req.query;

      if (!issueCode) {
        return res.status(400).json({
          success: false,
          error: 'issueCode parameter is required',
        });
      }

      const { fixTemplateService } = await import('../services/epub/fix-template.service');
      const template = fixTemplateService.getTemplate(issueCode, suggestion as string | undefined);

      return res.json({
        success: true,
        data: template,
      });
    } catch (error) {
      logger.error('[Fix Template] Failed to get template', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get fix template',
      });
    }
  },

  async getAllFixTemplates(_req: Request, res: Response) {
    try {
      const { fixTemplateService } = await import('../services/epub/fix-template.service');
      const templates = fixTemplateService.getAllTemplates();

      return res.json({
        success: true,
        data: templates,
        count: templates.length,
      });
    } catch (error) {
      logger.error('[Fix Templates] Failed to get all templates', error instanceof Error ? error : undefined);
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get fix templates',
      });
    }
  },
};

/** How long POST /reaudit waits for the worker before answering 202 (under CloudFront's 30 s origin timeout). */
const REAUDIT_WAIT_MS = 20_000;
const REAUDIT_POLL_MS = 1_000;

interface ReauditComparison {
  originalIssues: number;
  newIssues: number;
  resolved: number;
  newIssuesFound: unknown[];
  coverage?: unknown;
  score?: number;
  scoreComplete?: boolean;
  scoreIncompleteReason?: string;
}

/**
 * Answers with a re-audit's state. A finished one uses the same response
 * as the old synchronous endpoint (plus reauditJobId and the score with its
 * completeness); an unfinished one is a 202 to poll.
 */
function sendReauditState(res: Response, jobId: string, reauditJobId: string, state: EpubReauditState | null) {
  if (!state) return res.status(404).json({ success: false, error: 'Re-audit not found for this job' });
  if (state.status === 'FAILED') {
    return res.status(500).json({ success: false, error: state.error, data: { reauditJobId, status: 'FAILED' } });
  }
  if (state.status !== 'COMPLETED') {
    return res.status(202).json({
      success: true,
      data: { reauditJobId, status: state.status, pollUrl: `/api/v1/epub/job/${jobId}/reaudit/${reauditJobId}` },
      message: 'Re-audit is running; poll pollUrl for the result.',
    });
  }

  const result = state.result as unknown as ReauditComparison;
  logger.info(`[Re-audit] ${reauditJobId}: ${result.resolved} issues resolved`);
  const isFullyCompliant = result.newIssues === 0;
  const message = isFullyCompliant
    ? 'All issues fixed - EPUB is fully compliant'
    : `Remediation incomplete: ${result.newIssues} issue(s) remain`;
  return res.json({
    success: isFullyCompliant,
    message,
    data: {
      reauditJobId,
      status: 'COMPLETED',
      originalIssues: result.originalIssues,
      fixedIssues: result.resolved,
      newIssues: result.newIssuesFound.length,
      remainingIssues: result.newIssues,
      auditCoverage: result.coverage,
      remainingIssuesList: result.newIssuesFound,
      score: result.score,
      scoreComplete: result.scoreComplete,
      ...(result.scoreIncompleteReason !== undefined && { scoreIncompleteReason: result.scoreIncompleteReason }),
    },
    error: !isFullyCompliant ? { message } : null,
    errorCode: !isFullyCompliant ? 'REMEDIATION_INCOMPLETE' : undefined,
    // Include raw result for backward compatibility
    rawResult: result,
  });
}
