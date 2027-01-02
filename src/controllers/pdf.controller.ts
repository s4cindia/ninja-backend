import { Request, Response, NextFunction } from 'express';
import { nanoid } from 'nanoid';
import { Prisma, FileStatus } from '@prisma/client';
import fs from 'fs/promises';
import { validateFilePath } from '../utils/path-validator';
import { areQueuesAvailable, getAccessibilityQueue, JOB_TYPES } from '../queues';
import { config } from '../config';
import { pdfParserService } from '../services/pdf/pdf-parser.service';
import { textExtractorService } from '../services/pdf/text-extractor.service';
import { imageExtractorService } from '../services/pdf/image-extractor.service';
import { structureAnalyzerService } from '../services/pdf/structure-analyzer.service';
import { pdfAuditService } from '../services/pdf/pdf-audit.service';
import {
  AUTO_APPLY_THRESHOLD_TYPES,
  buildIssueFingerprint,
  resolveAltTextAutoApplyThreshold,
  resolveFirstPassModes,
  type AltTextAutoApplyThreshold,
  type JobOptionSnapshotField,
  type JobOptionsSnapshot,
} from '../services/pdf/ai-analysis.service';
import { buildAltTextAutoApplyReport } from '../services/pdf/alt-text-auto-apply-report';
import type { AuditIssue } from '../services/audit/base-audit.service';
import { fileStorageService } from '../services/storage/file-storage.service';
import { s3Service } from '../services/s3.service';
import prisma from '../lib/prisma';
import { logger } from '../lib/logger';
import { AuthenticatedRequest } from '../types/authenticated-request';
import { reScanJobSchema } from '../schemas/pdf.schemas';
import { resolveAssignedOwner, JobOwnerAssignment } from '../utils/team-roster';
import { notificationService } from '../services/notification/notification.service';
import { emailService } from '../services/email/email.service';
import { AppError } from '../utils/app-error';
import { parseEpubIsbnField, resolveProduceAccessibleEpub } from '../services/epub-from-pdf/epub-settings';
import { resolveFullAutoMode, resolveEscalateOnStall } from '../services/pdf/auto-remediation-loop.service';
import { getEffectiveAiRemediationConfig } from '../services/pdf/ai-remediation-tenant-config.service';
import { parseAltTextAutoApplyThresholdField } from '../services/pdf/alt-text-threshold-field';

/**
 * Fires the "you've been assigned a new title" notification (in-app +
 * email) -- a no-op for the overwhelming majority of uploads (plain
 * self-uploads, where resolveAssignedOwner's assignedById is null). The
 * same link shape team-review.routes.ts's own jobLink() uses for its
 * notifications (one URL regardless of status -- the results page
 * itself already branches on processing/complete/failed), hardcoded to
 * the PDF route here since both call sites that use this are PDF-only
 * upload paths. Both channels are independently fire-and-forget, same
 * "nice-to-have, never the critical path" contract as every other
 * notification call in this codebase -- a failure in either (or both)
 * must never fail the upload itself, and one channel's failure must
 * never block the other.
 */
export function notifyJobAssignment(assignment: JobOwnerAssignment, tenantId: string, jobId: string, fileName: string): void {
  if (!assignment.assignedById) return;

  notificationService
    .createNotification({
      userId: assignment.ownerId,
      tenantId,
      type: 'JOB_ASSIGNED',
      title: 'New title assigned to you',
      message: `"${fileName}" was assigned to you by your Team Leader and is now being audited.`,
      data: { jobId },
      link: `/pdf/audit/${jobId}`,
    })
    .catch((err) => {
      logger.error(`[PDF] Failed to create JOB_ASSIGNED notification for job ${jobId}: ${err instanceof Error ? err.message : String(err)}`);
    });

  (async () => {
    const [assignee, assignedBy] = await Promise.all([
      prisma.user.findUnique({ where: { id: assignment.ownerId }, select: { email: true, firstName: true, lastName: true } }),
      prisma.user.findUnique({ where: { id: assignment.assignedById! }, select: { firstName: true, lastName: true } }),
    ]);
    if (!assignee) return;
    await emailService.sendJobAssignedEmail({
      assigneeName: `${assignee.firstName} ${assignee.lastName}`.trim(),
      assigneeEmail: assignee.email,
      assignedByName: assignedBy ? `${assignedBy.firstName} ${assignedBy.lastName}`.trim() : undefined,
      fileName,
      jobUrl: `${process.env.APP_URL || ''}/pdf/audit/${jobId}`,
    });
  })().catch((err) => {
    logger.error(`[PDF] Failed to send JOB_ASSIGNED email for job ${jobId}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * Parses an optional boolean request-field that may arrive as a real
 * boolean (a plain JSON POST) or as the string 'true'/'false' (a
 * multipart/form-data field -- multer never produces real booleans for
 * non-file fields). Anything else (undefined, '', a typo) is treated as
 * "not given" -- null, not false -- so the caller still inherits whatever
 * tenant/job default applies, rather than silently forcing it off.
 */
function parseBooleanField(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

export class PdfController {
  async parse(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);

      await pdfParserService.close(parsedPdf);

      res.json({
        success: true,
        data: {
          filePath: parsedPdf.filePath,
          fileSize: parsedPdf.fileSize,
          structure: parsedPdf.structure,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async getMetadata(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);
      const metadata = parsedPdf.structure.metadata;
      await pdfParserService.close(parsedPdf);

      res.json({
        success: true,
        data: metadata,
      });
    } catch (error) {
      next(error);
    }
  }

  async validateBasics(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);
      const { metadata } = parsedPdf.structure;

      const issues: Array<{ type: string; severity: string; message: string }> = [];

      if (!metadata.isTagged) {
        issues.push({
          type: 'not-tagged',
          severity: 'critical',
          message: 'PDF is not tagged. Tagged PDFs are essential for accessibility.',
        });
      }

      if (!metadata.language) {
        issues.push({
          type: 'missing-language',
          severity: 'major',
          message: 'Document language is not specified (WCAG 3.1.1).',
        });
      }

      if (!metadata.title) {
        issues.push({
          type: 'missing-title',
          severity: 'minor',
          message: 'Document title is not set in metadata.',
        });
      }

      if (!metadata.hasOutline && parsedPdf.structure.pageCount > 10) {
        issues.push({
          type: 'missing-bookmarks',
          severity: 'minor',
          message: 'Document has no bookmarks/outline. Consider adding for navigation.',
        });
      }

      await pdfParserService.close(parsedPdf);

      res.json({
        success: true,
        data: {
          isTagged: metadata.isTagged,
          hasLanguage: !!metadata.language,
          hasTitle: !!metadata.title,
          hasOutline: metadata.hasOutline,
          pageCount: parsedPdf.structure.pageCount,
          issues,
          passesBasicChecks: issues.filter(i => i.severity === 'critical').length === 0,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async extractText(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath, options = {} } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const documentText = await textExtractorService.extractFromFile(safePath, options);

      res.json({
        success: true,
        data: {
          totalPages: documentText.totalPages,
          totalWords: documentText.totalWords,
          totalCharacters: documentText.totalCharacters,
          languages: documentText.languages,
          readingOrder: documentText.readingOrder,
          fullText: documentText.fullText,
          pages: documentText.pages.map(p => ({
            pageNumber: p.pageNumber,
            wordCount: p.wordCount,
            characterCount: p.characterCount,
            text: p.text,
            lineCount: p.lines.length,
            blockCount: p.blocks.length,
          })),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async extractPage(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath, options = {} } = req.body;
      const pageNumber = parseInt(req.params.pageNumber, 10);

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      if (isNaN(pageNumber) || pageNumber < 1) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid page number' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);
      
      try {
        const [pageText] = await textExtractorService.extractPages(parsedPdf, [pageNumber], options);
        
        res.json({
          success: true,
          data: pageText,
        });
      } finally {
        await pdfParserService.close(parsedPdf);
      }
    } catch (error) {
      next(error);
    }
  }

  async getTextStats(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const documentText = await textExtractorService.extractFromFile(safePath, {
        includePositions: false,
        includeFontInfo: false,
        groupIntoLines: true,
        groupIntoBlocks: true,
        normalizeWhitespace: true,
      });

      const headingCount = documentText.pages.reduce(
        (sum, p) => sum + p.lines.filter(l => l.isHeading).length, 0
      );
      
      const blockTypes = documentText.pages.flatMap(p => p.blocks.map(b => b.type));
      const blockTypeCounts = blockTypes.reduce((acc, type) => {
        acc[type] = (acc[type] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);

      res.json({
        success: true,
        data: {
          totalPages: documentText.totalPages,
          totalWords: documentText.totalWords,
          totalCharacters: documentText.totalCharacters,
          languages: documentText.languages,
          readingOrder: documentText.readingOrder,
          headingCount,
          blockTypeCounts,
          averageWordsPerPage: Math.round(documentText.totalWords / documentText.totalPages),
          averageCharactersPerPage: Math.round(documentText.totalCharacters / documentText.totalPages),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async extractImages(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath, options = {} } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);

      const extractionOptions = {
        includeBase64: options.includeBase64 ?? false,
        maxImageSize: options.maxImageSize ?? 512,
        pageRange: options.pageRange,
        minWidth: options.minWidth ?? 20,
        minHeight: options.minHeight ?? 20,
      };

      const documentImages = await imageExtractorService.extractFromFile(safePath, extractionOptions);

      res.json({
        success: true,
        data: {
          totalImages: documentImages.totalImages,
          imageFormats: documentImages.imageFormats,
          imagesWithAltText: documentImages.imagesWithAltText,
          imagesWithoutAltText: documentImages.imagesWithoutAltText,
          decorativeImages: documentImages.decorativeImages,
          pages: documentImages.pages.map(p => ({
            pageNumber: p.pageNumber,
            totalImages: p.totalImages,
            images: p.images.map(img => ({
              id: img.id,
              position: img.position,
              dimensions: img.dimensions,
              format: img.format,
              colorSpace: img.colorSpace,
              fileSizeBytes: img.fileSizeBytes,
              hasAlpha: img.hasAlpha,
              altText: img.altText,
              isDecorative: img.isDecorative,
              ...(extractionOptions.includeBase64 && img.base64 ? { base64: img.base64, mimeType: img.mimeType } : {}),
            })),
          })),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async getImageById(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;
      const { imageId } = req.params;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);
      
      try {
        const image = await imageExtractorService.getImageById(parsedPdf, imageId, true);
        
        if (!image) {
          return res.status(404).json({
            success: false,
            error: { message: 'Image not found' },
          });
        }
        
        res.json({
          success: true,
          data: image,
        });
      } finally {
        await pdfParserService.close(parsedPdf);
      }
    } catch (error) {
      next(error);
    }
  }

  async getImageStats(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);
      
      try {
        const stats = await imageExtractorService.getImageStats(parsedPdf);
        
        res.json({
          success: true,
          data: stats,
        });
      } finally {
        await pdfParserService.close(parsedPdf);
      }
    } catch (error) {
      next(error);
    }
  }

  async analyzeStructure(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath, options = {} } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const structure = await structureAnalyzerService.analyzeFromFile(safePath, options);

      res.json({
        success: true,
        data: structure,
      });
    } catch (error) {
      next(error);
    }
  }

  async analyzeHeadings(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);

      try {
        const headings = await structureAnalyzerService.getHeadingsOnly(parsedPdf);

        res.json({
          success: true,
          data: headings,
        });
      } finally {
        await pdfParserService.close(parsedPdf);
      }
    } catch (error) {
      next(error);
    }
  }

  async analyzeTables(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);

      try {
        const tables = await structureAnalyzerService.getTablesOnly(parsedPdf);

        res.json({
          success: true,
          data: {
            totalTables: tables.length,
            tables,
          },
        });
      } finally {
        await pdfParserService.close(parsedPdf);
      }
    } catch (error) {
      next(error);
    }
  }

  async analyzeLinks(req: Request, res: Response, next: NextFunction) {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: { message: 'filePath is required' },
        });
      }

      const safePath = await validateFilePath(filePath);
      const parsedPdf = await pdfParserService.parse(safePath);

      try {
        const links = await structureAnalyzerService.getLinksOnly(parsedPdf);

        res.json({
          success: true,
          data: {
            totalLinks: links.length,
            linksWithDescriptiveText: links.filter(l => l.hasDescriptiveText).length,
            linksWithIssues: links.filter(l => l.issues.length > 0).length,
            links,
          },
        });
      } finally {
        await pdfParserService.close(parsedPdf);
      }
    } catch (error) {
      next(error);
    }
  }

  async auditFromBuffer(req: AuthenticatedRequest, res: Response) {
    const tenantId = req.user?.tenantId;
    const userId = req.user?.id;
    let jobId: string | undefined;

    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'PDF_FILE_MISSING',
            message: 'No PDF file uploaded',
            details: 'Request must include a PDF file in multipart/form-data format',
          },
        });
      }

      if (!tenantId || !userId) {
        return res.status(401).json({
          success: false,
          data: {},
          error: {
            code: 'AUTHENTICATION_REQUIRED',
            message: 'Authentication required',
            details: 'Valid tenant and user credentials are required',
          },
        });
      }

      let assignment: JobOwnerAssignment;
      try {
        assignment = await resolveAssignedOwner(userId, req.body?.assigneeUserId);
      } catch (assignError) {
        if (assignError instanceof AppError) {
          return res.status(assignError.statusCode).json({
            success: false,
            data: {},
            error: { code: assignError.code, message: assignError.message },
          });
        }
        throw assignError;
      }

      // Full Auto Mode upload-time override. This route is multipart/
      // form-data (multer) -- every non-file field, including this one,
      // arrives in req.body as a STRING ('true'/'false'), never a real
      // boolean, so parseBooleanField below handles both forms (the
      // fileId-based /audit-file route below is plain JSON and gets a real
      // boolean already, but is parsed the same lenient way for safety).
      const fullAutoMode = parseBooleanField(req.body?.fullAutoMode);
      // Same upload-time-override shape as fullAutoMode above -- null/omitted
      // inherits the tenant's own aiRemediation.autoEscalateOnStallDefault.
      // Only matters in practice when fullAutoMode also resolves true for
      // this file: that's the one path where Auto Mode starts itself with
      // nobody available to set this afterward via the per-job Settings menu
      // before the run's own escalation check (resolved once, at loop start)
      // already locked in the tenant default.
      const autoEscalateOnStall = parseBooleanField(req.body?.autoEscalateOnStall);
      // Per-file "Full QC" override -- null/omitted inherits the tenant's
      // own aiRemediation.fullQCDefault setting (see resolveFullQC in
      // auto-remediation-loop.service.ts). Gates visibility of the
      // page-by-page structure-tag review mode on this job's Audit Results
      // page; set only here, at upload time.
      const fullQC = parseBooleanField(req.body?.fullQC);
      // "Also produce accessible EPUB" + the publisher's EPUB ISBN (both
      // optional; null flag inherits aiRemediation.epubFromPdfDefault). A
      // malformed ISBN is refused here, before any job exists.
      const produceAccessibleEpub = parseBooleanField(req.body?.produceAccessibleEpub);
      let epubIsbn: string | null;
      try {
        epubIsbn = parseEpubIsbnField(req.body?.epubIsbn) ?? null;
      } catch (isbnError) {
        if (isbnError instanceof AppError) {
          return res.status(isbnError.statusCode).json({
            success: false,
            data: {},
            error: { code: isbnError.code, message: isbnError.message },
          });
        }
        throw isbnError;
      }
      // Per-job alt-text auto-apply threshold (OFF/HIGH/HIGH_MEDIUM/NEVER);
      // omitted or empty inherits the tenant's aiRemediation setting. A value
      // this code doesn't know is refused here, before any job exists.
      let altTextAutoApplyThreshold: AltTextAutoApplyThreshold | null;
      try {
        altTextAutoApplyThreshold = parseAltTextAutoApplyThresholdField(req.body?.altTextAutoApplyThreshold);
      } catch (thresholdError) {
        if (thresholdError instanceof AppError) {
          return res.status(thresholdError.statusCode).json({
            success: false,
            data: {},
            error: { code: thresholdError.code, message: thresholdError.message },
          });
        }
        throw thresholdError;
      }

      const { jobId: newJobId } = await createAndEnqueuePdfAuditJob(req.file, tenantId, userId, {
        assignment, fullAutoMode, autoEscalateOnStall, fullQC, produceAccessibleEpub, epubIsbn, altTextAutoApplyThreshold,
      });
      jobId = newJobId;
      notifyJobAssignment(assignment, tenantId, jobId, req.file.originalname);

      return res.status(202).json({
        success: true,
        data: {
          jobId,
          status: 'QUEUED',
          message: 'Audit job queued. Poll GET /api/v1/jobs/:jobId for status.',
        },
      });
    } catch (error) {
      logger.error('PDF audit from buffer failed:', error instanceof Error ? error : undefined);

      if (jobId) {
        try {
          await prisma.job.update({
            where: { id: jobId },
            data: {
              status: 'FAILED',
              completedAt: new Date(),
              output: {
                error: error instanceof Error ? error.message : 'Unknown error',
              },
            },
          });
        } catch (updateError) {
          logger.error('Failed to update job status to FAILED:', updateError instanceof Error ? updateError : undefined);
        }
      }

      const errorMessage = error instanceof Error ? error.message : 'Failed to audit PDF';
      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'PDF_AUDIT_FAILED',
          message: errorMessage,
          details: error instanceof Error ? error.stack : undefined,
        },
      });
    }
  }

  async reScanJob(req: AuthenticatedRequest, res: Response) {
    try {
      // Validate route params
      const paramsValidation = reScanJobSchema.params.safeParse(req.params);
      if (!paramsValidation.success) {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request parameters',
            details: paramsValidation.error.issues,
          },
        });
      }

      // Validate request body
      const bodyValidation = reScanJobSchema.body.safeParse(req.body);
      if (!bodyValidation.success) {
        return res.status(400).json({
          success: false,
          data: {},
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: bodyValidation.error.issues,
          },
        });
      }

      const { jobId } = paramsValidation.data;
      const { scanLevel, customValidators } = bodyValidation.data;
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

      // Get the original file
      const jobInput = job.input as { fileName?: string } | null;
      const fileName = jobInput?.fileName || 'document.pdf';
      const buffer = await fileStorageService.getFile(jobId, fileName);

      if (!buffer) {
        return res.status(404).json({
          success: false,
          error: 'PDF file not found',
        });
      }

      // Update job to processing
      await prisma.job.update({
        where: { id: jobId },
        data: {
          status: 'PROCESSING',
          startedAt: new Date(),
          updatedAt: new Date(),
        },
      });

      // Re-run audit with new scan level
      logger.info(`[reScanJob] Starting audit for job ${jobId} with scan level: ${scanLevel}`);
      const result = await pdfAuditService.runAuditFromBuffer(
        buffer,
        jobId,
        fileName,
        scanLevel,
        customValidators
      );
      logger.info(`[reScanJob] Audit completed for job ${jobId}. Updating database to COMPLETED...`);

      // Update job with new results
      const updatedJob = await prisma.job.update({
        where: { id: jobId },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          output: JSON.parse(JSON.stringify({
            fileName,
            auditReport: result,
            scanLevel,
          })) as Prisma.InputJsonObject,
        },
      });
      logger.info(`[reScanJob] Database updated for job ${jobId}. Status: ${updatedJob.status}`);

      // Ensure an AcrJob record exists so the re-scanned PDF appears in the ACR workflow.
      // Multiple AcrJob records per jobId are intentional (finalized reports are versioned).
      // This creates one only when none exists. The non-atomic findFirst+create pattern is
      // shared with the EPUB acr.service.ts implementation; a concurrent race would at most
      // produce an extra draft record, which is non-fatal and caught below.
      try {
        const existingAcrJob = await prisma.acrJob.findFirst({ where: { jobId } });
        if (!existingAcrJob) {
          await prisma.acrJob.create({
            data: {
              jobId,
              tenantId,
              userId: job.userId,
              edition: 'WCAG21-AA',
              documentTitle: fileName,
              documentType: 'PDF',
              status: 'draft',
            },
          });
        }
      } catch (acrErr) {
        logger.warn('[reScanJob] Failed to upsert AcrJob record (non-fatal)', acrErr instanceof Error ? acrErr.message : String(acrErr));
      }

      return res.status(200).json({
        success: true,
        data: {
          jobId,
          scanLevel,
          auditReport: result,
        },
      });
    } catch (error) {
      logger.error('PDF re-scan failed:', error instanceof Error ? error : undefined);

      // Mark job as FAILED before returning error
      const jobId = req.params.jobId;
      if (jobId) {
        try {
          await prisma.job.update({
            where: { id: jobId },
            data: {
              status: 'FAILED',
              completedAt: new Date(),
              output: {
                error: error instanceof Error ? error.message : 'Unknown error',
              },
            },
          });
        } catch (updateError) {
          logger.error('Failed to update job status to FAILED:', updateError instanceof Error ? updateError : undefined);
        }
      }

      const errorMessage = error instanceof Error ? error.message : 'Failed to re-scan PDF';
      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'PDF_RESCAN_FAILED',
          message: errorMessage,
          details: error instanceof Error ? error.stack : null,
        },
      });
    }
  }

  async getAuditResult(req: Request, res: Response) {
    try {
      const job = req.job;
      const viewerId = req.user?.id;

      if (!job) {
        return res.status(404).json({
          success: false,
          data: null,
          error: {
            code: 'JOB_NOT_FOUND',
            message: 'Job not found or access denied',
            details: null,
          },
        });
      }

      if (job.status !== 'COMPLETED') {
        // job.error was previously dropped here entirely, so a FAILED job's
        // real reason (e.g. "PDF file exceeds maximum size of 500MB") never
        // reached the frontend -- it fell back to a generic "Audit failed.
        // Please try again." with nothing to act on (real incident,
        // 2026-09-25).
        let message = 'Audit not started';
        if (job.status === 'PROCESSING') message = 'Audit in progress';
        else if (job.status === 'FAILED') message = job.error || 'Audit failed';

        return res.json({
          success: true,
          data: {
            status: job.status,
            message,
            error: job.error ?? null,
          },
        });
      }

      const input = job.input as Record<string, unknown> | null;
      const output = job.output as Record<string, unknown> | null;
      const auditReport = output?.auditReport as Record<string, unknown> | undefined;

      // Extract additional data from metadata and job
      if (auditReport) {
        const metadata = auditReport.metadata as Record<string, unknown> | undefined;
        const matterhornSummary = metadata?.matterhornSummary;

        // Extract page count from metadata
        const pageCount = (metadata?.pageCount as number) || (auditReport.pageCount as number) || 1;

        // Debug: Log sample issues to check if pageNumber is present
        const issues = auditReport.issues as Array<Record<string, unknown>> | undefined;
        if (issues && issues.length > 0) {
          logger.debug(`[DEBUG] Total issues: ${issues.length}`);
          logger.debug(`[DEBUG] First issue: ${JSON.stringify(issues[0], null, 2)}`);

          // Find and log an alt-text issue
          const altTextIssue = issues.find(i => i.source === 'pdf-alttext');
          if (altTextIssue) {
            logger.debug(`[DEBUG] Sample alt-text issue: ${JSON.stringify(altTextIssue, null, 2)}`);
          }

          // Find and log a table issue
          const tableIssue = issues.find(i => i.source === 'pdf-table');
          if (tableIssue) {
            logger.debug(`[DEBUG] Sample table issue: ${JSON.stringify(tableIssue, null, 2)}`);
          }
        }

        // Theme A, QC brief (internal 2026-11-23 QC brief):
        // the frontend pairs an AiAnalysis suggestion to its issue purely by
        // issueId (PdfAuditResultsPage.tsx), which churns across re-audits --
        // attaches each issue's own stable fingerprint here so the frontend
        // can instead pair by fingerprint (matching s.issueFingerprint,
        // already returned on every AiAnalysis row), a defense-in-depth
        // layer on top of the backend's own stale-row clearing
        // (clearStaleRowForReusedId).
        const issuesWithFingerprint = issues?.map((issue) => ({
          ...issue,
          fingerprint: buildIssueFingerprint(issue as unknown as AuditIssue),
        }));

        // isOwner/teamReviews let the frontend decide whether to show the
        // Team Review panel (TEAM_LEADER-only write, never the owning
        // Executive's own job) and its history -- this route is the only
        // one a teammate's authorizeJobForReview grant actually reaches
        // with the full audit payload, so this is where that needs to live
        // rather than on the generic /jobs/:id status endpoint (which
        // isn't team-scoped at all, see job.controller.ts's listTeamJobs
        // doc comment).
        const isOwner = viewerId != null && job.userId === viewerId;
        const teamReviews = await prisma.teamReview.findMany({
          where: { jobId: job.id },
          orderBy: { reviewedAt: 'desc' },
          include: {
            reviewer: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        });
        // Mirrors review-gate.service.ts's getActiveReviewBlock exactly
        // (teamReviews[0] is the most recent row, same ordering) so the UI
        // can show the blocked state without a second round trip -- keep
        // both in sync if that gate's definition of "blocked" ever changes.
        const reviewBlocked = teamReviews.length > 0 && teamReviews[0].outcome === 'NEEDS_CORRECTION';

        // Job options recorded at upload (release item 1, 2026-12-31 scope
        // note) -- override/tenantDefault/effective for the three per-job
        // override columns that already exist (fullAutoMode/
        // autoEscalateOnStall/produceAccessibleEpub use the same resolvers
        // as GET/PATCH /pdf/:jobId/settings, so this always matches that
        // endpoint's own numbers). Contrast/link auto-apply have no per-job
        // column -- effectiveAiRemediationModes is already frozen per
        // analysis pass (ai-analysis.service.ts), so this reads that
        // instead of adding a new field: firstPass is the upload-time
        // analysis's own modes, lastPass only appears when a later pass
        // (escalation, a tenant-config change mid-job) actually changed it.
        //
        // PR #1186 review finding: tenantDefault/effective below used to be
        // recomputed from the tenant's settings at REQUEST time, so a
        // tenant config change after this job finished silently rewrote
        // what it's shown to have run under. writeJobOptionsSnapshot
        // (ai-analysis.service.ts) now freezes all four fields at the same
        // moment effectiveAiRemediationModes itself is frozen, onto
        // Job.output.jobOptionsSnapshot; read that first. Only a job whose
        // last pass predates this snapshot existing falls back to the old
        // live recompute, marked with fromLiveTenantSettings so the caller
        // can tell the difference.
        const jobOptionsSnapshot = output?.jobOptionsSnapshot as JobOptionsSnapshot | undefined;
        const firstPassModes = output?.effectiveAiRemediationModesFirstPass as
          { colorContrastMode?: string; linkTextMode?: string } | undefined;
        const lastPassModes = output?.effectiveAiRemediationModes as
          { colorContrastMode?: string; linkTextMode?: string } | undefined;
        // CodeRabbit finding: a job analysed before effectiveAiRemediationModesFirstPass
        // existed has lastPassModes but no firstPassModes -- same fallback as
        // resolveFirstPassModes's write-time backfill, applied here for jobs whose
        // stored output was never rewritten by a later pass to pick it up.
        const displayedFirstPassModes = resolveFirstPassModes(firstPassModes, lastPassModes, lastPassModes);
        const contrastOrLinkModeChanged = !!displayedFirstPassModes && !!lastPassModes &&
          (displayedFirstPassModes.colorContrastMode !== lastPassModes.colorContrastMode ||
            displayedFirstPassModes.linkTextMode !== lastPassModes.linkTextMode);
        const contrastAndLinkAutoApply = {
          firstPass: displayedFirstPassModes
            ? { colorContrastMode: displayedFirstPassModes.colorContrastMode, linkTextMode: displayedFirstPassModes.linkTextMode }
            : null,
          lastPass: contrastOrLinkModeChanged
            ? { colorContrastMode: lastPassModes!.colorContrastMode, linkTextMode: lastPassModes!.linkTextMode }
            : null,
        };
        let jobOptions: {
          fullAutoMode: JobOptionSnapshotField<boolean>;
          autoEscalateOnStall: JobOptionSnapshotField<boolean>;
          produceAccessibleEpub: JobOptionSnapshotField<boolean>;
          contrastAndLinkAutoApply: typeof contrastAndLinkAutoApply;
          altTextAutoApplyThreshold: JobOptionSnapshotField<AltTextAutoApplyThreshold>;
          fromLiveTenantSettings?: true;
        };
        if (jobOptionsSnapshot) {
          jobOptions = {
            fullAutoMode: jobOptionsSnapshot.fullAutoMode,
            autoEscalateOnStall: jobOptionsSnapshot.autoEscalateOnStall,
            produceAccessibleEpub: jobOptionsSnapshot.produceAccessibleEpub,
            contrastAndLinkAutoApply,
            altTextAutoApplyThreshold: jobOptionsSnapshot.altTextAutoApplyThreshold,
          };
        } else {
          // Predates the snapshot: the only source left is today's tenant
          // settings, which may not be what this job actually ran under.
          const aiRemediationConfig = await getEffectiveAiRemediationConfig(job.tenantId);
          jobOptions = {
            fullAutoMode: {
              override: job.fullAutoMode,
              tenantDefault: aiRemediationConfig.fullAutoModeDefault,
              effective: resolveFullAutoMode(job.fullAutoMode, aiRemediationConfig.fullAutoModeDefault),
            },
            autoEscalateOnStall: {
              override: job.autoEscalateOnStall,
              tenantDefault: aiRemediationConfig.autoEscalateOnStallDefault,
              effective: resolveEscalateOnStall(job.autoEscalateOnStall, aiRemediationConfig.autoEscalateOnStallDefault),
            },
            produceAccessibleEpub: {
              override: job.produceAccessibleEpub,
              tenantDefault: aiRemediationConfig.epubFromPdfDefault,
              effective: resolveProduceAccessibleEpub(job.produceAccessibleEpub, aiRemediationConfig.epubFromPdfDefault),
            },
            contrastAndLinkAutoApply,
            altTextAutoApplyThreshold: {
              override: job.altTextAutoApplyThreshold as AltTextAutoApplyThreshold | null,
              tenantDefault: resolveAltTextAutoApplyThreshold(aiRemediationConfig.altTextAutoApplyThreshold),
              effective: job.altTextAutoApplyThreshold
                ? resolveAltTextAutoApplyThreshold(job.altTextAutoApplyThreshold)
                : resolveAltTextAutoApplyThreshold(aiRemediationConfig.altTextAutoApplyThreshold),
            },
            fromLiveTenantSettings: true,
          };
        }

        // The alt-text auto-apply threshold and every AI alt draft's
        // confidence and decision (alt-text-auto-apply-report.ts): from the
        // decisions each pass recorded, with the live rows giving each one's
        // current status, and standing in for jobs analysed before the
        // record existed.
        const altDraftRows = await prisma.aiAnalysis.findMany({
          where: { jobId: job.id, suggestionType: { in: [...AUTO_APPLY_THRESHOLD_TYPES] } },
          select: {
            issueId: true, issueFingerprint: true, suggestionType: true, model: true,
            confidence: true, applyMode: true, status: true, altReviewCause: true, confidenceSignals: true,
          },
          orderBy: { issueId: 'asc' },
        });
        const altTextAutoApply = buildAltTextAutoApplyReport(output?.altTextAutoApply, output?.altTextAutoApplyLog, altDraftRows);

        return res.json({
          success: true,
          data: {
            id: job.id,
            jobId: job.id,
            fileName: input?.fileName || output?.fileName || auditReport.fileName || 'Unknown',
            fileSize: input?.size || 0,
            pageCount,
            status: 'completed',
            createdAt: job.createdAt,
            completedAt: job.completedAt,
            scanLevel: output?.scanLevel || 'basic', // Include scan level
            taggerSource: output?.taggerSource ?? null,
            autoTagStatus: output?.autoTagStatus ?? null,
            autoTagError: output?.autoTagError ?? null,
            hasTaggingReport: output?.hasTaggingReport ?? false,
            hasWordExport: output?.hasWordExport ?? false,
            autoTagElementCounts: output?.autoTagElementCounts ?? null,
            autoTagSkipReason: output?.autoTagSkipReason ?? null,
            structureTreeCompleteness: output?.structureTreeCompleteness ?? null,
            retagOutcome: output?.retagOutcome ?? null,
            // Seam C only -- observability for the zone-detection cache
            // (zone-detection-cache.service.ts), since it degrades silently
            // to normal (non-deterministic) detection on any infra failure.
            // See SeamCTagResult.zoneDetectionCache.
            zoneDetectionCache: output?.zoneDetectionCache ?? null,
            // Count of draftComplexImageBaseline's hasGroundedWordOverlap
            // guard rejecting an otherwise-real drafted shortAlt this round
            // -- see AiSuggestionResult.altTextGuardRejected's own doc
            // comment. Exposed here (not buried in CloudWatch) so this
            // guard's real false-reject rate can be measured per title.
            altTextGuardRejections: (output?.aiAnalysisStats as { altTextGuardRejections?: number } | undefined)?.altTextGuardRejections ?? null,
            // generateWithLanguageEnforcement's own rejections (item 5
            // follow-up, 2026-12-03) -- see AiSuggestionResult.altTextLanguageRejected's
            // own doc comment. Same "measure the false-reject rate per
            // title" reasoning as altTextGuardRejections above.
            altTextLanguageRejections: (output?.aiAnalysisStats as { altTextLanguageRejections?: number } | undefined)?.altTextLanguageRejections ?? null,
            // A Gemini safety-filter block surviving one retry with the
            // document's own /Title and /Subject added as context -- see
            // AiSuggestionResult.altTextSafetyBlockedAfterRetry's own doc
            // comment. Same "measure per title" reasoning as the two above.
            altTextSafetyBlockedAfterRetry: (output?.aiAnalysisStats as { altTextSafetyBlockedAfterRetry?: number } | undefined)?.altTextSafetyBlockedAfterRetry ?? null,
            // The tenant's alt-text auto-apply threshold as the last analysis
            // pass applied it, plus each AI alt draft's confidence and
            // whether the threshold applied or held it. Null for a job with
            // neither.
            altTextAutoApply,
            // How round 1 of the last Auto Mode run used the upload-time
            // analysis: issues reused vs analysed again, or why nothing was
            // reused (AnalysisReuseRecord, round1-reuse.ts). Null before any
            // Auto Mode run.
            analysisReuse: (output?.analysisReuse as unknown) ?? null,
            // The upload-time analysis's own AI cost (USD), kept by every
            // later pass: part of the job's recorded spend, reported apart
            // from the Auto Mode budget. Null for a job analysed before it
            // was recorded.
            uploadAnalysisCostUsd: (output?.aiAnalysisStats as { uploadAnalysisCostUsd?: number } | undefined)?.uploadAnalysisCostUsd ?? null,
            // Last-known stage + RSS before a hard container kill (the
            // documented OOM class on 377-544 page documents) -- a crash
            // can't log at the moment of death, so this heartbeat's own
            // `at` timestamp, cross-referenced against when the job's
            // status actually went stale, is the only evidence of what the
            // process was doing right before it vanished. See
            // AutoRemediationLoopService.writeMemoryHeartbeat's own doc
            // comment (auto-remediation-loop.service.ts).
            memoryHeartbeat: (output?.memoryHeartbeat as unknown) ?? null,
            // Real err.message + first stack frame for the Auto Mode
            // loop's own last 'error' stop, written by
            // AutoRemediationLoopService.startAutoLoop's finally block --
            // see that write site's own doc comment (auto-remediation-
            // loop.service.ts) for why this exists.
            autoLoopLastError: (output?.autoLoopLastError as unknown) ?? null,
            ...auditReport,
            ...(issuesWithFingerprint ? { issues: issuesWithFingerprint } : {}),
            matterhornSummary,
            isOwner,
            teamReviews,
            reviewBlocked,
            jobOptions,
          },
        });
      }

      // Check if job is COMPLETED but auditReport is missing
      if (job.status === 'COMPLETED' && !auditReport) {
        return res.status(404).json({
          success: false,
          data: {},
          error: {
            code: 'AUDIT_REPORT_NOT_FOUND',
            message: 'Audit report not found for completed job',
            details: null,
          },
        });
      }

      return res.json({
        success: true,
        data: auditReport,
      });
    } catch (error) {
      logger.error('Failed to get PDF audit result:', error);
      const errorMessage = error instanceof Error ? error.message : 'Failed to retrieve audit result';
      return res.status(500).json({
        success: false,
        data: {},
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: errorMessage,
          details: error instanceof Error ? error.stack : null,
        },
      });
    }
  }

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

      // Atomically update file status from UPLOADED to PROCESSING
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

      // Full Auto Mode upload-time override -- null/omitted inherits the
      // tenant's own aiRemediation.fullAutoModeDefault setting (resolved
      // lazily by accessibility.processor.ts once the initial audit + AI
      // analysis complete, not frozen here). Same lightweight
      // inline-validation precedent as forceAutoTag elsewhere in this file
      // -- not worth a dedicated Zod schema for one optional boolean.
      const fullAutoMode = parseBooleanField(req.body?.fullAutoMode);
      // See auditFromBuffer's own comment on this same field -- only matters
      // in practice alongside fullAutoMode: true, since that's the one path
      // where nobody will be on the Audit Results page in time to set this
      // via the per-job Settings menu before the auto-started run reads it.
      const autoEscalateOnStall = parseBooleanField(req.body?.autoEscalateOnStall);
      // Per-file "Full QC" override -- see auditFromBuffer's own comment.
      const fullQC = parseBooleanField(req.body?.fullQC);
      // EPUB flag + ISBN -- see auditFromBuffer's own comment. File status
      // is rolled back on a bad ISBN, same as on a bad assignee below.
      const produceAccessibleEpub = parseBooleanField(req.body?.produceAccessibleEpub);
      let epubIsbn: string | null;
      try {
        epubIsbn = parseEpubIsbnField(req.body?.epubIsbn) ?? null;
      } catch (isbnError) {
        if (isbnError instanceof AppError) {
          await prisma.file.update({ where: { id: fileId }, data: { status: FileStatus.UPLOADED } }).catch(() => {});
          return res.status(isbnError.statusCode).json({
            success: false,
            error: isbnError.message,
            code: isbnError.code,
          });
        }
        throw isbnError;
      }
      // Per-job alt-text auto-apply threshold -- see auditFromBuffer's own
      // comment. File status is rolled back on a bad value, as on a bad ISBN.
      let altTextAutoApplyThreshold: AltTextAutoApplyThreshold | null;
      try {
        altTextAutoApplyThreshold = parseAltTextAutoApplyThresholdField(req.body?.altTextAutoApplyThreshold);
      } catch (thresholdError) {
        if (thresholdError instanceof AppError) {
          await prisma.file.update({ where: { id: fileId }, data: { status: FileStatus.UPLOADED } }).catch(() => {});
          return res.status(thresholdError.statusCode).json({
            success: false,
            error: thresholdError.message,
            code: thresholdError.code,
          });
        }
        throw thresholdError;
      }

      let assignment: JobOwnerAssignment;
      try {
        assignment = await resolveAssignedOwner(userId, req.body?.assigneeUserId);
      } catch (assignError) {
        if (assignError instanceof AppError) {
          await prisma.file.update({ where: { id: fileId }, data: { status: FileStatus.UPLOADED } }).catch(() => {});
          return res.status(assignError.statusCode).json({
            success: false,
            error: assignError.message,
          });
        }
        throw assignError;
      }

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
          userId: assignment.ownerId,
          assignedById: assignment.assignedById,
          assignedAt: assignment.assignedAt,
          fullAutoMode,
          autoEscalateOnStall,
          fullQC,
          produceAccessibleEpub,
          epubIsbn,
          altTextAutoApplyThreshold,
          type: 'PDF_ACCESSIBILITY',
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

      // Mirrors file.controller.ts's EPUB triggerAudit, which has always
      // set this for EPUB jobs -- PDF jobs never did, which is exactly why
      // Files.tsx's "view results" action (keyed off this field) silently
      // had nothing to navigate to for a completed PDF audit. Set at
      // creation (not completion), same "most recent job for this file"
      // semantics as the EPUB path, not "most recent completed job".
      await prisma.file.update({
        where: { id: fileRecord.id },
        data: { latestJobId: job.id },
      }).catch((err: unknown) => {
        logger.warn(`[PDF] Failed to set latestJobId on file ${fileRecord.id} for job ${job.id}: ${err instanceof Error ? err.message : 'Unknown error'}`);
      });

      res.status(202).json({
        success: true,
        data: {
          jobId: job.id,
          status: 'QUEUED',
          message: 'Audit job queued. Poll GET /api/v1/jobs/:jobId for status.',
        },
      });
      notifyJobAssignment(assignment, tenantId, job.id, fileRecord.originalName);

      // Route through the same BullMQ pipeline as direct-buffer uploads
      // (auditFromBuffer) so both upload paths get identical processing —
      // auto-tagging (Seam-C/Adobe), AI analysis, everything. Passes
      // assignment.ownerId (not the raw caller userId) -- the worker's own
      // eventual JOB_COMPLETED notification must go to whoever actually
      // owns this job now, not whoever triggered the upload.
      enqueuePdfAuditFromFile(job.id, fileRecord, tenantId, assignment.ownerId).catch(async (error) => {
        logger.error(`[PDF] Failed to enqueue audit for job ${job.id} (fileId ${fileId}): ${error instanceof Error ? error.message : 'Unknown error'}`);
        await prisma.job.update({
          where: { id: job.id },
          data: { status: 'FAILED', error: error instanceof Error ? error.message : 'Unknown error', completedAt: new Date() },
        }).catch(() => {});
        await prisma.file.update({
          where: { id: fileRecord.id },
          data: { status: FileStatus.ERROR },
        }).catch(() => {});
      });

    } catch (error) {
      logger.error(`PDF audit from fileId failed: ${error instanceof Error ? error.message : 'Unknown error'}`);

      // Roll back file status when request handler fails
      if (previousFileStatus) {
        await prisma.file.update({
          where: { id: fileId },
          data: { status: previousFileStatus },
        }).catch(() => {});
      }

      return res.status(500).json({
        success: false,
        error: 'PDF audit failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }
}

/**
 * Loads a File record's bytes and hands them to the same BullMQ pipeline used
 * by direct-buffer uploads (auditFromBuffer), so the two-step upload flow
 * (upload → fileId → audit) gets identical processing to the one-shot buffer
 * upload — auto-tagging, AI analysis, everything runs from one code path.
 * Falls back to in-process handling if Redis/BullMQ isn't configured.
 */
async function enqueuePdfAuditFromFile(
  jobId: string,
  file: { id: string; originalName: string; storageType: string; storagePath: string | null; path: string | null },
  tenantId: string,
  userId: string
): Promise<void> {
  let fileBuffer: Buffer;
  if (file.storageType === 'S3' && file.storagePath) {
    logger.info(`[PDF] Fetching file from S3 for job ${jobId}: ${file.storagePath}`);
    fileBuffer = await s3Service.getFileBuffer(file.storagePath);
  } else if (file.path) {
    logger.info(`[PDF] Reading file from local path for job ${jobId}: ${file.path}`);
    fileBuffer = await fs.readFile(file.path);
  } else {
    throw new Error('No valid file path available (neither S3 nor local)');
  }

  await fileStorageService.saveFile(jobId, file.originalName, fileBuffer);

  if (areQueuesAvailable()) {
    const queue = getAccessibilityQueue();
    await queue.add(
      'pdf-audit',
      {
        type: JOB_TYPES.PDF_ACCESSIBILITY,
        tenantId,
        userId,
        fileId: file.id,
        options: {
          dbJobId: jobId,
          fileName: file.originalName,
        },
      },
      { jobId }
    );
    logger.info(`[PDF] Job ${jobId} (from fileId ${file.id}) enqueued for async audit`);
  } else {
    logger.warn(`[PDF] Redis not available — processing job ${jobId} in-process`);
    await processAuditFromBufferBackground(jobId, fileBuffer, file.originalName, tenantId, userId, file.id);
  }
}

export const pdfController = new PdfController();

/**
 * Creates a Job row, persists the file, and enqueues it on the same BullMQ
 * pipeline as every other PDF upload path (auditFromBuffer, the two-step
 * fileId flow, and now the Comparison Study trial registration). Extracted
 * so a trial's Ninja side is a normal audit job — not a parallel path that
 * could drift from this one (see PR #452).
 */
export async function createAndEnqueuePdfAuditJob(
  file: { originalname: string; mimetype: string; size: number; buffer?: Buffer },
  tenantId: string,
  userId: string,
  jobOptions?: { forceAutoTag?: boolean; sourceS3Key?: string; assignment?: JobOwnerAssignment; fullAutoMode?: boolean | null; autoEscalateOnStall?: boolean | null; fullQC?: boolean | null; produceAccessibleEpub?: boolean | null; epubIsbn?: string | null; altTextAutoApplyThreshold?: AltTextAutoApplyThreshold | null }
): Promise<{ jobId: string }> {
  // assignment absent (every caller except auditFromBuffer's own
  // Team-Leader-assigns-at-upload path) is a plain self-upload -- ownerId
  // falls back to the caller's own userId, exactly as this always worked.
  const ownerId = jobOptions?.assignment?.ownerId ?? userId;

  // Create job as QUEUED — audit runs asynchronously
  const job = await prisma.job.create({
    data: {
      id: nanoid(),
      tenantId,
      userId: ownerId,
      assignedById: jobOptions?.assignment?.assignedById ?? null,
      assignedAt: jobOptions?.assignment?.assignedAt ?? null,
      fullAutoMode: jobOptions?.fullAutoMode ?? null,
      autoEscalateOnStall: jobOptions?.autoEscalateOnStall ?? null,
      fullQC: jobOptions?.fullQC ?? null,
      produceAccessibleEpub: jobOptions?.produceAccessibleEpub ?? null,
      epubIsbn: jobOptions?.epubIsbn ?? null,
      altTextAutoApplyThreshold: jobOptions?.altTextAutoApplyThreshold ?? null,
      type: 'PDF_ACCESSIBILITY',
      status: 'QUEUED',
      input: {
        fileName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
      },
      updatedAt: new Date(),
    },
  });
  const jobId = job.id;

  // Save to permanent storage immediately so the worker can load it on any
  // retry. When the caller already knows the file's own S3 key (e.g. a
  // comparison-study trial, uploaded via presigned URL before this call),
  // do a server-side S3-to-S3 copy instead of requiring a Buffer -- real
  // incident, comparison-study trial registration (2026-09-25): the
  // previous caller downloaded the whole file into memory purely to hand it
  // to saveFile() here, which re-uploaded that same buffer -- a full
  // download+reupload round trip inside the HTTP request/response cycle
  // that could exceed the server's own timeout or exhaust memory for a
  // large PDF, dropping the connection before ever responding (a generic
  // "Network Error" on the frontend). See saveFileFromS3Key's own doc
  // comment for the fix.
  if (jobOptions?.sourceS3Key) {
    await fileStorageService.saveFileFromS3Key(jobId, file.originalname, jobOptions.sourceS3Key);
  } else {
    if (!file.buffer) throw new Error('createAndEnqueuePdfAuditJob: file.buffer is required when jobOptions.sourceS3Key is not provided');
    await fileStorageService.saveFile(jobId, file.originalname, file.buffer);
  }

  if (areQueuesAvailable()) {
    // Enqueue to BullMQ — worker will pick up and process
    const queue = getAccessibilityQueue();
    await queue.add(
      'pdf-audit',
      {
        type: JOB_TYPES.PDF_ACCESSIBILITY,
        tenantId,
        userId: ownerId,
        options: {
          dbJobId: jobId,
          fileName: file.originalname,
          ...(jobOptions?.forceAutoTag ? { forceAutoTag: true } : {}),
        },
      },
      { jobId } // Use Prisma job ID as BullMQ job ID for unified tracking
    );
    logger.info(`[PDF] Job ${jobId} enqueued for async audit`);

    // Fallback: if BullMQ's blocking connection silently hangs (Upstash TCP drop),
    // jobs can sit in QUEUED forever. After 60s, process in-process as a safety net.
    //
    // Skipped entirely on PROCESS_ROLE=web (the split web/worker deployment,
    // 2026-09-25): running a CPU-heavy audit in-process here is exactly the
    // event-loop-starves-health-checks incident this split exists to
    // prevent, and it would trigger under precisely the condition most
    // likely to cause it -- a backlogged/unhealthy worker fleet. On the web
    // role a stuck-QUEUED job just stays logged for investigation instead.
    if (config.processRole !== 'web') {
      const fallbackJobId = jobId;
      const fallbackFileName = file.originalname;
      const fallbackTenantId = tenantId;
      const fallbackUserId = ownerId;
      setTimeout(async () => {
        try {
          const dbJob = await prisma.job.findUnique({
            where: { id: fallbackJobId },
            select: { status: true },
          });
          if (!dbJob || dbJob.status !== 'QUEUED') return; // BullMQ picked it up
          logger.warn(`[PDF] Job ${fallbackJobId} still QUEUED after 60s — BullMQ worker may be stuck, falling back to in-process`);
          const fileBuffer = await fileStorageService.getFile(fallbackJobId, fallbackFileName);
          if (!fileBuffer) {
            logger.error(`[PDF] Fallback failed: file not found in storage for job ${fallbackJobId}`);
            return;
          }
          processAuditFromBufferBackground(fallbackJobId, fileBuffer, fallbackFileName, fallbackTenantId, fallbackUserId).catch(
            (err: unknown) => logger.error(`[PDF] Fallback audit failed for ${fallbackJobId}: ${err instanceof Error ? err.message : 'Unknown'}`)
          );
        } catch (err) {
          logger.error(`[PDF] Fallback check failed for ${fallbackJobId}: ${err instanceof Error ? err.message : 'Unknown'}`);
        }
      }, 60_000);
    }
  } else if (config.processRole !== 'web') {
    // Fallback: process in-process when Redis is not configured. file.buffer
    // may be absent (the sourceS3Key/copy path above never downloaded one)
    // -- load it from the storage location just written to, same as the
    // 60s BullMQ-stall fallback above already does.
    //
    // Skipped on PROCESS_ROLE=web for the same reason as the fallback
    // above -- see that comment. In a real split deployment Redis should
    // always be configured (both roles need it for BullMQ), so this branch
    // firing on the web role at all would mean Redis itself is down.
    logger.warn(`[PDF] Redis not available — processing job ${jobId} in-process`);
    (file.buffer ? Promise.resolve(file.buffer) : fileStorageService.getFile(jobId, file.originalname))
      .then((buffer) => {
        if (!buffer) throw new Error(`file not found in storage for job ${jobId}`);
        return processAuditFromBufferBackground(jobId, buffer, file.originalname, tenantId, ownerId);
      })
      .catch(async (err: unknown) => {
        // processAuditFromBufferBackground always resolves -- it catches its
        // own errors internally and marks the job FAILED itself. So this
        // only fires for a failure BEFORE that call (e.g. the buffer load
        // above), which happens before any status transition out of
        // QUEUED -- mark it FAILED here so the job doesn't sit QUEUED
        // forever with no active queue to ever pick it up.
        logger.error(`[PDF] In-process audit failed for ${jobId}: ${err instanceof Error ? err.message : 'Unknown'}`);
        try {
          await prisma.job.update({
            where: { id: jobId },
            data: { status: 'FAILED', completedAt: new Date(), error: err instanceof Error ? err.message : 'Unknown error' },
          });
        } catch (updateError) {
          logger.error(`[PDF] Failed to mark job ${jobId} as FAILED:`, updateError instanceof Error ? updateError : undefined);
        }
      });
  } else {
    // PROCESS_ROLE=web with Redis/BullMQ unavailable: no in-process
    // fallback runs (see above), and nothing else will ever pick this job
    // up -- recoverStaleJobs() (src/workers/index.ts) only handles
    // citation documents, not PDF audit jobs. Returning { jobId } here
    // would silently claim success for a job that can never be processed
    // (CodeRabbit catch on PR #615). The caller never gets a jobId to
    // mark it FAILED itself (its own catch block only does that when a
    // jobId was actually returned) since we're throwing instead of
    // returning, so do it here before throwing.
    const message = 'PDF processing is temporarily unavailable (Redis/BullMQ not configured)';
    logger.error(`[PDF] Job ${jobId}: ${message}`);
    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'FAILED', completedAt: new Date(), error: message },
    }).catch((updateError: unknown) =>
      logger.error(`[PDF] Failed to mark job ${jobId} as FAILED:`, updateError instanceof Error ? updateError : undefined)
    );
    throw new Error(message);
  }

  return { jobId };
}

/**
 * In-process fallback for when Redis/BullMQ is not available.
 * Processes a PDF audit from a buffer already saved to permanent storage.
 */
async function processAuditFromBufferBackground(
  jobId: string,
  buffer: Buffer,
  fileName: string,
  tenantId: string,
  userId: string,
  fileId?: string
): Promise<void> {
  // Atomically claim the job — only proceeds if status is still QUEUED.
  // Prevents double-processing if BullMQ worker also picks up the job.
  const claimed = await prisma.job.updateMany({
    where: { id: jobId, status: 'QUEUED' },
    data: { status: 'PROCESSING', startedAt: new Date() },
  });
  if (claimed.count === 0) {
    logger.info(`[PDF] Job ${jobId} already claimed by BullMQ worker — skipping in-process fallback`);
    return;
  }

  try {

    const scanLevel = 'comprehensive';
    const result = await pdfAuditService.runAuditFromBuffer(buffer, jobId, fileName, scanLevel);

    await prisma.job.update({
      where: { id: jobId },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        output: JSON.parse(JSON.stringify({
          fileName,
          auditReport: result,
          scanLevel,
        })) as Prisma.InputJsonObject,
      },
    });

    try {
      await prisma.acrJob.create({
        data: {
          jobId,
          tenantId,
          userId,
          edition: 'WCAG21-AA',
          documentTitle: fileName,
          documentType: 'PDF',
          status: 'draft',
        },
      });
    } catch (acrErr) {
      logger.warn(`[PDF] Failed to create AcrJob (non-fatal): ${acrErr instanceof Error ? acrErr.message : String(acrErr)}`);
    }

    if (fileId) {
      await prisma.file.update({ where: { id: fileId }, data: { status: FileStatus.PROCESSED } }).catch(() => {});
    }

    logger.info(`[PDF] In-process background audit completed for job ${jobId}`);
  } catch (error) {
    logger.error(`[PDF] In-process background audit failed for job ${jobId}: ${error instanceof Error ? error.message : 'Unknown'}`);
    await prisma.job.update({
      where: { id: jobId },
      data: {
        status: 'FAILED',
        completedAt: new Date(),
        error: error instanceof Error ? error.message : 'Unknown error',
      },
    }).catch(() => {});

    if (fileId) {
      await prisma.file.update({ where: { id: fileId }, data: { status: FileStatus.ERROR } }).catch(() => {});
    }
  }
}
