/**
 * PDF Audit Service
 *
 * Main orchestration service for PDF accessibility auditing.
 * Extends BaseAuditService and coordinates validators.
 *
 * Implements US-PDF-1.2 requirements
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import pLimit from 'p-limit';
import { PDFDocument } from 'pdf-lib';
import { logger } from '../../lib/logger';
import { pdfConfig } from '../../config/pdf.config';
import { BaseAuditService, AuditIssue, AuditReport } from '../audit/base-audit.service';
import {
  pdfComprehensiveParserService,
  PdfParseResult,
} from './pdf-comprehensive-parser.service';
import { pdfParserService } from './pdf-parser.service';
import { PdfContrastValidator } from './validators/pdf-contrast.validator';
import { decodePageContent } from './pdf-content-stream-io';
import { resolveColorContrastTargets, trueColorOfRun, genuinelyFailsContrast } from './pdf-contrast-writer.service';
import { findSiblingRuns } from './contrast-content-stream';
import { pdfAltTextValidator } from './validators/pdf-alttext.validator';
import { pdfTableValidator, TABLE_LIKELY_FORMULA_CODE } from './validators/pdf-table.validator';
import { pdfFormulaValidator } from './validators/pdf-formula.validator';
import { pdfFigureStructTreeValidator } from './validators/pdf-figure-structtree.validator';
import { pdfFigureCaptionTreeValidator } from './validators/pdf-figure-caption-tree.validator';
import { pdfInlineFigureTreeValidator } from './validators/pdf-inline-figure-tree.validator';
import { pdfNestedAltValidator } from './validators/pdf-nested-alt.validator';
import { pdfMcidPageMismatchValidator } from './validators/pdf-mcid-page-mismatch.validator';
import { pdfNestedMarkedContentValidator } from './validators/pdf-nested-marked-content.validator';
import { pdfTableTextOutsideCellsValidator } from './validators/pdf-table-text-outside-cells.validator';
import { pdfRoleMapIntegrityValidator } from './validators/pdf-rolemap-integrity.validator';
import { pdfHeaderFooterContentValidator } from './validators/pdf-header-footer-content.validator';
import { pdfReadingOrderFloatValidator } from './validators/pdf-reading-order-float.validator';
import { pdfStructureParentMismatchValidator } from './validators/pdf-structure-parent-mismatch.validator';
import { pdfHeadingStyleMismatchValidator } from './validators/pdf-heading-style-mismatch.validator';
import { pdfSpanIllegalNestingValidator } from './validators/pdf-span-illegal-nesting.validator';
import { pdfTableInParagraphValidator } from './validators/pdf-table-in-paragraph.validator';
import { pdfHeadingInParagraphValidator } from './validators/pdf-heading-in-paragraph.validator';
import { pdfHeadingPlanPlausibilityValidator } from './validators/pdf-heading-plan-plausibility.validator';
import { peekHeadingPlan } from './heading-plan-store';
import { loadFigureAltContext, type FigureAltContext } from './figure-image-classification-store';
import type { HeadingPlan } from './heading-plan';
import { pdfDuplicateFigureTilesValidator } from './validators/pdf-duplicate-figure-tiles.validator';
import { pdfHyphenatedLineBreakValidator } from './validators/pdf-hyphenated-line-break.validator';
import { pdfTableCellTreeValidator } from './validators/pdf-table-cell-tree.validator';
import { pdfFontToUnicodeValidator } from './validators/pdf-font-tounicode.validator';
import { pdfTabOrderValidator } from './validators/pdf-tab-order.validator';
import { pdfTableHeaderScopeValidator } from './validators/pdf-table-header-scope.validator';
import { pdfTableStructValidator } from './validators/pdf-table-struct.validator';
import { pdfStructureValidator } from './validators/pdf-structure.validator';
import { pdfLinkValidator } from './validators/pdf-link.validator';
import { pdfLinkCompletenessValidator } from './validators/pdf-link-completeness.validator';
import { pdfLinkTaggingValidator } from './validators/pdf-link-tagging.validator';
import { pdfTocValidator } from './validators/pdf-toc.validator';
import { pdfLinkDestinationValidator } from './validators/pdf-link-destination.validator';
import { pdfFormValidator } from './validators/pdf-form.validator';
import { pdfBookmarkValidator } from './validators/pdf-bookmark.validator';
import { pdfSupplementalValidator } from './validators/pdf-supplemental.validator';
import { smartTriageService } from './smart-triage/triage.service';
import { veraPdfService } from './verapdf.service';
import { mapVeraPdfFailures } from '../../data/verapdf-matterhorn.map';
import { pdfa11yService } from './pdfa11y.service';
import { mapPdfa11yFailures } from '../../data/pdfa11y-matterhorn.map';
import { ScanLevel, SCAN_LEVEL_CONFIGS, ValidatorType } from '../../types/scan-level.types';

/**
 * Matterhorn Protocol validation result
 */
export interface MatterhornCheckResult {
  checkpointId: string;
  passed: boolean;
  failureCount: number;
  description: string;
  wcagMapping?: string[];
  /**
   * Fraction (0-1) of pages affected by this checkpoint's issues. For
   * document-level concerns (no page-attributable issues, e.g. a missing
   * document title) this is 1 when failed and 0 when passed — the whole
   * document is in scope either way. Undefined only for legacy/test
   * results built without it.
   */
  affectedPageRatio?: number;
}

/**
 * PDF validation result with categorized issues
 */
export interface PdfValidationResult {
  issues: AuditIssue[];
  structureIssues: AuditIssue[];
  altTextIssues: AuditIssue[];
  contrastIssues: AuditIssue[];
  tableIssues: AuditIssue[];
  linkIssues: AuditIssue[];
  formIssues: AuditIssue[];
  bookmarkIssues: AuditIssue[];
  matterhornResults: MatterhornCheckResult[];
  validatorErrors: Array<{
    validator: string;
    error: string;
  }>;
  /**
   * Whether veraPDF/pdfa11y actually EXECUTED for this audit (not just
   * "installed") — Codex finding on PR #577, confirmed real: pac-report.
   * service.ts's TESTABLE_CONDITIONS previously had no way to distinguish
   * "this validator ran and found nothing" from "this validator never ran
   * at all", so a condition only that validator can test would be
   * classified PASS purely because the binary was unavailable for this
   * particular audit — a false PDF/UA-compliance result. Persisted into
   * the final AuditReport's metadata so pac-report.service.ts can read it
   * back later (it runs long after the audit, straight from the DB).
   */
  veraPdfRan: boolean;
  pdfa11yRan: boolean;
  /** Whether PdfLinkTaggingValidator ran to completion (it only runs in the
   *  links lane, and needs the pdf-lib document) -- 28-011 is only
   *  Ninja-testable for an audit where this is true. */
  linkTaggingRan: boolean;
}

/**
 * Base validator interface
 */
interface PdfValidator {
  name: string;
  validate(parsed: PdfParseResult): Promise<AuditIssue[]>;
}

/**
 * Structure validator stub
 * TODO: Replace with actual implementation from feature/pdf-validators branch
 */
class PdfStructureValidatorStub implements PdfValidator {
  name = 'PdfStructureValidator';

  async validate(parsed: PdfParseResult): Promise<AuditIssue[]> {
    const issues: AuditIssue[] = [];

    // Check if PDF is tagged
    if (!parsed.isTagged) {
      issues.push({
        id: 'struct-001',
        source: 'structure-validator',
        severity: 'critical',
        code: 'PDF-UNTAGGED',
        message: 'PDF is not tagged. Tagged PDFs are required for accessibility.',
        wcagCriteria: ['1.3.1', '4.1.2'],
        category: 'structure',
      });
    }

    // Check for document language
    if (!parsed.metadata.language) {
      issues.push({
        id: 'struct-002',
        source: 'structure-validator',
        severity: 'serious',
        code: 'PDF-NO-LANGUAGE',
        message: 'PDF document does not specify a language.',
        wcagCriteria: ['3.1.1'],
        category: 'structure',
      });
    }

    // Check for title
    if (!parsed.metadata.title) {
      issues.push({
        id: 'struct-003',
        source: 'structure-validator',
        severity: 'serious',
        code: 'PDF-NO-TITLE',
        message: 'PDF document does not have a title.',
        wcagCriteria: ['2.4.2'],
        category: 'structure',
      });
    }

    return issues;
  }
}

/**
 * Alt text validator stub
 * TODO: Replace with actual implementation
 */
class PdfAltTextValidatorStub implements PdfValidator {
  name = 'PdfAltTextValidator';

  async validate(parsed: PdfParseResult): Promise<AuditIssue[]> {
    const issues: AuditIssue[] = [];

    // Check images for alt text
    for (const page of parsed.pages) {
      for (const image of page.images) {
        if (!image.hasAltText) {
          issues.push({
            id: `alt-${image.id}`,
            source: 'alt-text-validator',
            severity: 'critical',
            code: 'PDF-IMAGE-NO-ALT',
            message: `Image on page ${page.pageNumber} is missing alternative text.`,
            wcagCriteria: ['1.1.1'],
            location: `Page ${page.pageNumber}, Image ${image.id}`,
            category: 'alt-text',
            element: 'image',
            pageNumber: page.pageNumber,
          });
        }
      }
    }

    return issues;
  }
}

/**
 * Contrast validator stub - DEPRECATED
 * Replaced by PdfContrastValidator from validators/pdf-contrast.validator.ts
 */
// class PdfContrastValidatorStub implements PdfValidator {
//   name = 'PdfContrastValidator';
//
//   async validate(_parsed: PdfParseResult): Promise<AuditIssue[]> {
//     // Stub implementation - actual color contrast validation requires
//     // extracting color information from PDF content streams
//     return [];
//   }
// }

/**
 * Table validator stub
 * TODO: Replace with actual implementation
 */
class PdfTableValidatorStub implements PdfValidator {
  name = 'PdfTableValidator';

  async validate(parsed: PdfParseResult): Promise<AuditIssue[]> {
    const issues: AuditIssue[] = [];

    // Check tables for accessibility
    for (const page of parsed.pages) {
      for (const table of page.tables) {
        if (!table.isAccessible) {
          issues.push({
            id: table.id,
            source: 'table-validator',
            severity: 'serious',
            code: 'PDF-TABLE-INACCESSIBLE',
            message: `Table on page ${page.pageNumber} is not properly structured for accessibility.`,
            wcagCriteria: ['1.3.1'],
            location: `Page ${page.pageNumber}, Table ${table.id}`,
            category: 'table',
            element: 'table',
            suggestion: table.issues.join('; '),
            pageNumber: page.pageNumber,
          });
        }
      }
    }

    return issues;
  }
}

// reconcileContrastFalsePositives' own scope gate, in PDF-space points
// (AuditIssue.boundingBox's own unit, not canvas/RENDER_SCALE-multiplied
// pixels). Comfortably above the real T2.pdf numeric-cluster
// issues this was investigated and validated against (observed
// boundingBox.width ~20-41), comfortably below ordinary multi-word text
// (e.g. "Low contrast text" at 14pt, ~126pt) -- see that method's own doc
// comment for why width, not some other property, is the right gate.
const CROSSCHECK_MAX_BOX_WIDTH = 60;

/**
 * PDF Audit Service
 *
 * Orchestrates PDF accessibility audit workflow
 */
class PdfAuditService extends BaseAuditService<PdfParseResult, PdfValidationResult> {
  private validators: PdfValidator[];

  constructor() {
    super();
    this.validators = [
      new PdfStructureValidatorStub(),
      new PdfAltTextValidatorStub(),
      new PdfContrastValidator(),
      new PdfTableValidatorStub(),
    ];
  }

  /**
   * Parse PDF file
   *
   * @param filePath - Path to PDF file
   * @returns Parsed PDF result
   */
  protected async parse(filePath: string): Promise<PdfParseResult> {
    logger.info(`[PdfAudit] Parsing PDF: ${filePath}`);
    return await pdfComprehensiveParserService.parse(filePath);
  }

  /**
   * Validate parsed PDF
   *
   * Runs all validators and aggregates results
   *
   * @param parsed - Parsed PDF
   * @returns Validation result with categorized issues
   */
  protected async validate(
    parsed: PdfParseResult,
    scanLevel: ScanLevel = 'comprehensive',
    customValidators?: ValidatorType[],
    onValidatorComplete?: (label: string, issuesFound: number, completed: number, total: number, startedAt: Date) => void,
    onAltTextImageProgress?: (completed: number, total: number) => void,
    onContrastPageProgress?: (completed: number, total: number) => void,
    // Real incident, 2026-12-06 (T6, second-baseline capture): a re-audit
    // pass drafted a brand-new AI alt-text suggestion, at real per-round
    // cost, for every image still missing alt text entirely -- re-audit's
    // own comparison (resolved/remaining/regressions) only needs to know
    // such an issue still exists, never a freshly-drafted suggestion
    // string, which the NEXT round's real analyzeJob call drafts again
    // anyway. CodeRabbit finding on PR #992, confirmed real: this must NOT
    // also suppress assessAltTextQuality's AI-based check for images that
    // DO have alt text (does round 1's applied fix actually match the
    // image?) -- that is genuine detection, not drafting, and disabling it
    // would let a still-wrong ALT-TEXT-QUALITY issue be marked resolved.
    // See pdf-alttext.validator.ts's own validate() doc comment for the
    // exact split. Defaults false so every existing caller (the real
    // initial audit) keeps drafting.
    altTextDetectOnly: boolean = false,
    // The job's heading plan, when one is already stored (peekHeadingPlan --
    // never built here). Undefined for any caller that doesn't have a jobId
    // to look one up with (keeps every existing call site unaffected):
    // pdfHeadingPlanPlausibilityValidator treats a missing plan as "nothing
    // to compare against", same as no outline at all.
    headingPlan?: HeadingPlan | null,
    // The job's stored figure classifications and long descriptions
    // (loadFigureAltContext), so the alt-text audit can judge a complex
    // figure's alt length without an AI call. Undefined without a jobId:
    // the normal length rule applies.
    figureAltContext?: FigureAltContext
  ): Promise<PdfValidationResult> {
    logger.info(`[PdfAudit] Running validators...`);

    const result: PdfValidationResult = {
      issues: [],
      structureIssues: [],
      altTextIssues: [],
      contrastIssues: [],
      tableIssues: [],
      linkIssues: [],
      formIssues: [],
      bookmarkIssues: [],
      matterhornResults: [],
      validatorErrors: [],
      veraPdfRan: false,
      pdfa11yRan: false,
      linkTaggingRan: false,
    };

    // Determine which validators to run based on scan level
    const config = SCAN_LEVEL_CONFIGS[scanLevel];
    const validatorsToRun = scanLevel === 'custom' && customValidators
      ? customValidators
      : config.validators;

    logger.info(`[PdfAudit] Scan level: ${scanLevel}, validators: ${validatorsToRun.join(', ')}`);

    // Pre-compute which validators will run (for progress total)
    const willRunStructure = validatorsToRun.includes('structure') || validatorsToRun.includes('headings') ||
      validatorsToRun.includes('reading-order') || validatorsToRun.includes('lists') ||
      validatorsToRun.includes('language') || validatorsToRun.includes('metadata');
    const willRunAltText   = validatorsToRun.includes('alt-text');
    const willRunContrast  = validatorsToRun.includes('contrast');
    const willRunTables    = validatorsToRun.includes('tables');
    const willRunLinks     = validatorsToRun.includes('links');
    const willRunForms     = validatorsToRun.includes('forms');
    const willRunBookmarks    = validatorsToRun.includes('bookmarks');
    const willRunSupplemental = validatorsToRun.includes('supplemental');
    const totalValidators = [
      willRunStructure, willRunAltText, willRunContrast, willRunTables,
      willRunLinks, willRunForms, willRunBookmarks, willRunSupplemental,
    ].filter(Boolean).length;
    let completedValidators = 0;

    // Use real validators if parsedPdf is available, otherwise use stubs
    if (parsed.parsedPdf) {
      logger.info('[PdfAudit] Using real validators with ParsedPDF');
      const parsedPdf = parsed.parsedPdf;

      // Phase 1b: independent validator categories below run concurrently
      // as separate "lanes", dispatched together via Promise.allSettled.
      // Each lane keeps its existing try/catch/onValidatorComplete logic
      // unchanged -- only the DISPATCH is now concurrent instead of one
      // full category finishing before the next starts. Two real
      // dependencies are preserved, not casually parallelized away:
      //
      // 1. Tables needs Formula's OWN result to build confirmedFormulaPages
      //    -- confirmed by reading reconcileFormulaTableOverlap, which only
      //    ever reads source==='pdf-formula' entries regardless of what's
      //    passed in, so this never needed the FULL shared result.issues
      //    array, just Formula's own output. Combined into one lane
      //    (runFormulaAndTablesLane) so this data dependency is satisfied
      //    from a local variable instead of a shared array other lanes are
      //    concurrently writing to. Formula and Tables keep their
      //    ORIGINAL, independent gates (willRunStructure / willRunTables)
      //    inside that one lane -- Formula still runs whenever
      //    willRunStructure is true even if willRunTables is false, exactly
      //    as before.
      // 2. veraPDF/pdfa11y (Stage 2/3, below this block, unchanged) still
      //    run strictly AFTER every lane here fully settles -- both dedupe
      //    against the complete Ninja-sourced result.issues set.
      //
      // completedValidators' `++` is a plain synchronous increment, safe
      // under concurrency as-is (JS never interleaves two such statements
      // against each other). The one real race this introduces --
      // onValidatorComplete/onAltTextImageProgress/onContrastPageProgress
      // now able to fire close together instead of being naturally spaced
      // out by strictly sequential validators, all three racing to
      // read-modify-write the SAME Job.input JSON blob -- is fixed at the
      // source in pdf-audit-progress-tracker.ts (a shared progressChain
      // across all three), so every caller of that shared tracker benefits,
      // not just this one.

      // Lane A: Structure & Tags cluster (1, 1b, 1c, 1d)
      const runStructureLane = async (): Promise<void> => {
        // 1. Structure Validator (includes headings, reading-order, lists, language, metadata)
        if (willRunStructure) {
          const structureStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfStructureValidator...`);
            const structureResult = await pdfStructureValidator.validate(parsedPdf);
            result.structureIssues.push(...structureResult.issues);
            result.issues.push(...structureResult.issues);
            logger.info(`[PdfAudit] PdfStructureValidator found ${structureResult.issues.length} issues`);
            onValidatorComplete?.('Structure & Tags', structureResult.issues.length, ++completedValidators, totalValidators, structureStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfStructureValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfStructureValidator', error: errorMessage });
            onValidatorComplete?.('Structure & Tags', 0, ++completedValidators, totalValidators, structureStart);
          }
        }

        // 1b. Figure-Caption Tree-Reachability Validator (structure-tree
        // walk for /fc caption elements that exist and are correctly
        // ParentTree-cross-referenced but never linked into any parent's /K
        // array -- see that validator's own header comment for the real,
        // 88%-of-captions defect this catches on T2.pdf that no
        // other structural check in this codebase can see. Gated on
        // willRunStructure, same as PdfStructureValidator above -- this is a
        // structure/tagging concern, not an alt-text one, even though its
        // subject is a Figure's own caption.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfFigureCaptionTreeValidator...`);
            const captionTreeResult = await pdfFigureCaptionTreeValidator.validate(parsedPdf);
            result.structureIssues.push(...captionTreeResult.issues);
            result.issues.push(...captionTreeResult.issues);
            logger.info(`[PdfAudit] PdfFigureCaptionTreeValidator found ${captionTreeResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfFigureCaptionTreeValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfFigureCaptionTreeValidator', error: errorMessage });
          }
        }

        // 1c. Inline-Figure Tree-Reachability Validator (same disconnection
        // shape as PdfFigureCaptionTreeValidator above, but for small inline
        // /Figure elements -- e.g. an inline math/symbol glyph embedded
        // mid-caption -- rather than a whole /fc caption's own /Story
        // wrapper. See that validator's own header comment for the real
        // 8-figure defect this catches on T2.pdf (round 7 PAC
        // report, pages 73/136/137) that no other structural check in this
        // codebase can see.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfInlineFigureTreeValidator...`);
            const inlineFigureTreeResult = await pdfInlineFigureTreeValidator.validate(parsedPdf);
            result.structureIssues.push(...inlineFigureTreeResult.issues);
            result.issues.push(...inlineFigureTreeResult.issues);
            logger.info(`[PdfAudit] PdfInlineFigureTreeValidator found ${inlineFigureTreeResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfInlineFigureTreeValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfInlineFigureTreeValidator', error: errorMessage });
          }
        }

        // 1c-1. Nested alternate text: an /Alt, /ActualText or /E on an
        // element inside one whose /Alt replaces it is never read
        // (pdf-nested-alt.validator.ts).
        if (willRunStructure) {
          try {
            const nestedAltResult = await pdfNestedAltValidator.validate(parsedPdf);
            result.structureIssues.push(...nestedAltResult.issues);
            result.issues.push(...nestedAltResult.issues);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfNestedAltValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfNestedAltValidator', error: errorMessage });
          }
        }

        // 1c-2. Table-Cell Tree-Reachability Validator (same disconnection
        // shape as PdfFigureCaptionTreeValidator/PdfInlineFigureTreeValidator
        // above, but for /TD and /TH table cells -- see that validator's own
        // header comment for the real, confirmed 5-cell defect this catches
        // on T4.pdf that no other structural check in
        // this codebase can see.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfTableCellTreeValidator...`);
            const tableCellTreeResult = await pdfTableCellTreeValidator.validate(parsedPdf);
            result.structureIssues.push(...tableCellTreeResult.issues);
            result.issues.push(...tableCellTreeResult.issues);
            logger.info(`[PdfAudit] PdfTableCellTreeValidator found ${tableCellTreeResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTableCellTreeValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTableCellTreeValidator', error: errorMessage });
          }
        }

        // 1d. Font ToUnicode Coverage Validator (Matterhorn CP10-001) -- see
        // that validator's own header comment for the real, confirmed
        // 705-of-1080-font defect this catches on T2.pdf (round 7
        // PAC report, 858 "cannot be mapped to Unicode" findings) that this
        // codebase's own font-tounicode.service.ts already has a proven fix
        // for, just never dispatched for an already-tagged document.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfFontToUnicodeValidator...`);
            const fontToUnicodeResult = await pdfFontToUnicodeValidator.validate(parsedPdf);
            result.structureIssues.push(...fontToUnicodeResult.issues);
            result.issues.push(...fontToUnicodeResult.issues);
            logger.info(`[PdfAudit] PdfFontToUnicodeValidator found ${fontToUnicodeResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfFontToUnicodeValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfFontToUnicodeValidator', error: errorMessage });
          }
        }

        // 1e. Tab Order Validator (Matterhorn 28-008/28-009) -- see that
        // validator's own header comment for the real, confirmed 8-page
        // defect this catches on T1.pdf (a
        // live PAC 2026 report) that this codebase never checked for at all.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfTabOrderValidator...`);
            const tabOrderResult = await pdfTabOrderValidator.validate(parsedPdf);
            result.structureIssues.push(...tabOrderResult.issues);
            result.issues.push(...tabOrderResult.issues);
            logger.info(`[PdfAudit] PdfTabOrderValidator found ${tabOrderResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTabOrderValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTabOrderValidator', error: errorMessage });
          }
        }

        // 1f. MCID Page-Mismatch Validator -- see mcid-page-mismatch.ts's
        // own header comment for the real, confirmed defect this catches
        // on T1.pdf (a live PAC 2026 report)
        // that this codebase never checked for at all.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfMcidPageMismatchValidator...`);
            const mcidMismatchResult = await pdfMcidPageMismatchValidator.validate(parsedPdf);
            result.structureIssues.push(...mcidMismatchResult.issues);
            result.issues.push(...mcidMismatchResult.issues);
            logger.info(`[PdfAudit] PdfMcidPageMismatchValidator found ${mcidMismatchResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfMcidPageMismatchValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfMcidPageMismatchValidator', error: errorMessage });
          }
        }

        // 1f-b. Nested MCID marked content (QC D-24): an MCID-bearing
        // sequence opened inside another, so its content has two owning
        // structure elements. Detect-only; see nested-marked-content.ts.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfNestedMarkedContentValidator...`);
            const nestedResult = await pdfNestedMarkedContentValidator.validate(parsedPdf);
            result.structureIssues.push(...nestedResult.issues);
            result.issues.push(...nestedResult.issues);
            logger.info(`[PdfAudit] PdfNestedMarkedContentValidator found ${nestedResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfNestedMarkedContentValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfNestedMarkedContentValidator', error: errorMessage });
          }
        }

        // 1f-c. Table text outside cells (QC D-24): text inside a tagged
        // table's area owned by an element outside the table, e.g. cell text
        // a rebuild could not locate. Moderate, manual review.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfTableTextOutsideCellsValidator...`);
            const outsideResult = await pdfTableTextOutsideCellsValidator.validate(parsedPdf);
            result.structureIssues.push(...outsideResult.issues);
            result.issues.push(...outsideResult.issues);
            logger.info(`[PdfAudit] PdfTableTextOutsideCellsValidator found ${outsideResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTableTextOutsideCellsValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTableTextOutsideCellsValidator', error: errorMessage });
          }
        }

        // 1g. RoleMap Integrity Validator (Matterhorn 01-006) -- see
        // pdf-rolemap-integrity.validator.ts's own header comment for the
        // real defect this catches: confirmed live via a direct S4 Carlisle
        // manual QC report plus inspection of
        // T1.pdf's actual /RoleMap, which maps
        // ~40 custom InDesign paragraph styles -- including heading, index,
        // caption, and footnote ones -- to plain /P. This is exactly why
        // that document scored 99/100 here while S4's own NVDA pass found
        // nothing: headings/tables checkpoints below only roll up issues
        // OTHER validators already flagged, and nothing before this checked
        // whether a custom tag's own RoleMap target still matched what its
        // name implies.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfRoleMapIntegrityValidator...`);
            const roleMapResult = await pdfRoleMapIntegrityValidator.validate(parsedPdf);
            result.structureIssues.push(...roleMapResult.issues);
            result.issues.push(...roleMapResult.issues);
            logger.info(`[PdfAudit] PdfRoleMapIntegrityValidator found ${roleMapResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfRoleMapIntegrityValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfRoleMapIntegrityValidator', error: errorMessage });
          }
        }

        // 1h. Heading-Style Mismatch Validator (Matterhorn 01-006) -- see
        // pdf-heading-style-mismatch.validator.ts's own header comment for
        // the real defect this catches: the OTHER shape S4 Carlisle's
        // manual QC report found that PdfRoleMapIntegrityValidator above
        // explicitly cannot -- one specific paragraph visually styled as a
        // heading but tagged with an unrelated, name-ambiguous style ("<H1>
        // ... tagged as <TPT>"), among thousands of legitimately /P-tagged
        // body paragraphs sharing that same style. Detect-only by design;
        // no auto-fix dispatch exists for this code.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfHeadingStyleMismatchValidator...`);
            const headingStyleResult = await pdfHeadingStyleMismatchValidator.validate(parsedPdf);
            result.structureIssues.push(...headingStyleResult.issues);
            result.issues.push(...headingStyleResult.issues);
            logger.info(`[PdfAudit] PdfHeadingStyleMismatchValidator found ${headingStyleResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfHeadingStyleMismatchValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfHeadingStyleMismatchValidator', error: errorMessage });
          }
        }

        // 1i. Header/Footer Tagged-As-Content Validator (Matterhorn 01-001,
        // DETECT-ONLY) -- confirmed real via an S4 Carlisle manual QC
        // report: page-repeating decorative text (a running header/title,
        // or a plain running page number) sometimes tagged as real content
        // instead of /Artifact, polluting reading order and screen-reader
        // output. See that validator's own header comment for the
        // detection approach (artifact-marker.ts's own bands, reused
        // verbatim with a Y-axis convention conversion) and why it is
        // intentionally detect-only -- no dispatch wiring for its issue
        // code exists in ai-analysis.service.ts, matching how
        // ROLEMAP-INDEX-FLATTENED/ROLEMAP-FOOTNOTE-FLATTENED above are
        // also left undispatched.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfHeaderFooterContentValidator...`);
            const headerFooterIssues = await pdfHeaderFooterContentValidator.validate(parsed);
            result.structureIssues.push(...headerFooterIssues);
            result.issues.push(...headerFooterIssues);
            logger.info(`[PdfAudit] PdfHeaderFooterContentValidator found ${headerFooterIssues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfHeaderFooterContentValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfHeaderFooterContentValidator', error: errorMessage });
          }
        }

        // 1j. Reading-Order Float-Interruption Validator (Matterhorn
        // 09-001) -- confirmed real on a live QC report: struct elements
        // for front-of-document content were placed after the main flow
        // container. Top-level struct-tree siblings (epigraph pull-quotes, standalone tables,
        // floated figure+caption groups) whose own content range falls
        // entirely inside the document's main flow container's own span,
        // yet are array-positioned AFTER it, so a reader walking the
        // structure tree in order reads the ENTIRE remaining flow before
        // ever reaching them. See that validator's own header comment and
        // reading-order-float.ts's for the full detection algorithm and
        // why this is split into an auto-fixable code (an unambiguous
        // MCID-interpolated splice point exists) and a detect-only
        // MANUAL code (it doesn't).
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfReadingOrderFloatValidator...`);
            const floatResult = await pdfReadingOrderFloatValidator.validate(parsedPdf);
            result.structureIssues.push(...floatResult.issues);
            result.issues.push(...floatResult.issues);
            logger.info(`[PdfAudit] PdfReadingOrderFloatValidator found ${floatResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfReadingOrderFloatValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfReadingOrderFloatValidator', error: errorMessage });
          }
        }

        // 1k. Structure-Element-Wrong-Parent Validator -- confirmed real
        // via an independent PAC/veraPDF re-check (T1's own
        // round-15 remediation): struct elements whose own /P disagrees
        // with their real, current /K-tree parent, root-caused to
        // fixReadingOrderFloatInterruption's own missing /P update (fixed
        // at the source, but this detector also heals any document already
        // affected, and catches any future reparenting bug the same way).
        // See structure-parent-mismatch.ts's own header comment.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfStructureParentMismatchValidator...`);
            const parentMismatchResult = await pdfStructureParentMismatchValidator.validate(parsedPdf);
            result.structureIssues.push(...parentMismatchResult.issues);
            result.issues.push(...parentMismatchResult.issues);
            logger.info(`[PdfAudit] PdfStructureParentMismatchValidator found ${parentMismatchResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfStructureParentMismatchValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfStructureParentMismatchValidator', error: errorMessage });
          }
        }

        // 1l. Span-As-Parent Illegal Nesting Validator -- S4 QC Round 3
        // finding on T1.pdf (2026-11-17):
        // "child Span tags incorrectly placed as parent elements." See
        // span-illegal-nesting.ts's own header comment.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfSpanIllegalNestingValidator...`);
            const spanNestingResult = await pdfSpanIllegalNestingValidator.validate(parsedPdf);
            result.structureIssues.push(...spanNestingResult.issues);
            result.issues.push(...spanNestingResult.issues);
            logger.info(`[PdfAudit] PdfSpanIllegalNestingValidator found ${spanNestingResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfSpanIllegalNestingValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfSpanIllegalNestingValidator', error: errorMessage });
          }
        }

        // 1l-b. Table-Inside-Paragraph Validator -- QC F-15: PAC's "Possibly
        // inappropriate use of a Table structure element". See
        // table-in-paragraph.ts's own header comment.
        if (willRunStructure) {
          try {
            const tableInParagraphResult = await pdfTableInParagraphValidator.validate(parsedPdf);
            result.structureIssues.push(...tableInParagraphResult.issues);
            result.issues.push(...tableInParagraphResult.issues);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTableInParagraphValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTableInParagraphValidator', error: errorMessage });
          }
        }

        // 1l-c. Heading-Inside-Paragraph Validator -- same class of defect
        // as 1l-b, for /H1-/H6 instead of /Table. See heading-in-paragraph.
        // ts's own header comment (confirmed real on T2/T3/T6, written by
        // the reading-order-float fixer before it learned to decline an
        // illegal destination).
        if (willRunStructure) {
          try {
            const headingInParagraphResult = await pdfHeadingInParagraphValidator.validate(parsedPdf);
            result.structureIssues.push(...headingInParagraphResult.issues);
            result.issues.push(...headingInParagraphResult.issues);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfHeadingInParagraphValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfHeadingInParagraphValidator', error: errorMessage });
          }
        }

        // 1l-d. Heading-Plan Plausibility Validator -- flags a heading
        // structure deeper, or far denser per chapter opener, than this
        // document's own outline evidence can justify. Manual disposition
        // only (HEADING-PLAN-IMPLAUSIBLE): see that validator's own header
        // comment for why this never auto-fixes. No-op when the job has no
        // stored heading plan yet (headingPlan undefined/null).
        if (willRunStructure && headingPlan) {
          try {
            const plausibilityResult = await pdfHeadingPlanPlausibilityValidator.validate(parsedPdf, headingPlan);
            result.structureIssues.push(...plausibilityResult.issues);
            result.issues.push(...plausibilityResult.issues);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfHeadingPlanPlausibilityValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfHeadingPlanPlausibilityValidator', error: errorMessage });
          }
        }

        // 1m. Duplicate Figure Tiles Validator -- S4 QC Round 3 finding on
        // T1.pdf (2026-11-17): "a single image
        // was tagged with two separate Figure tags and contained duplicate
        // alternative text descriptions." See duplicate-figure-tiles.ts's
        // own header comment.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfDuplicateFigureTilesValidator...`);
            const duplicateFigureResult = await pdfDuplicateFigureTilesValidator.validate(parsedPdf);
            result.structureIssues.push(...duplicateFigureResult.issues);
            result.issues.push(...duplicateFigureResult.issues);
            logger.info(`[PdfAudit] PdfDuplicateFigureTilesValidator found ${duplicateFigureResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfDuplicateFigureTilesValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfDuplicateFigureTilesValidator', error: errorMessage });
          }
        }

        // 1n. Hyphenated Line Break Validator -- S4 QC finding on
        // X5.pdf (2026-11-20): "Hyphenated Words Not Merged
        // Correctly." See pdf-hyphenated-line-break.validator.ts's own
        // header comment.
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfHyphenatedLineBreakValidator...`);
            const hyphenatedResult = await pdfHyphenatedLineBreakValidator.validate(parsedPdf);
            result.structureIssues.push(...hyphenatedResult.issues);
            result.issues.push(...hyphenatedResult.issues);
            logger.info(`[PdfAudit] PdfHyphenatedLineBreakValidator found ${hyphenatedResult.issues.length} issue(s)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfHyphenatedLineBreakValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfHyphenatedLineBreakValidator', error: errorMessage });
          }
        }
      };

      // Lane B: Alt Text cluster (2, 2c)
      const runAltTextLane = async (): Promise<void> => {
        // 2. Alt Text Validator
        if (willRunAltText) {
          const altTextStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfAltTextValidator...`);
            // useAI stays true regardless of altTextDetectOnly -- quality
            // verification for images that already have alt text is real
            // detection, not drafting, and must keep running during
            // re-audit. Only the 4th arg (draftSuggestionsForMissingAltText)
            // is gated: see pdf-alttext.validator.ts's own doc comment on
            // validate() for the CodeRabbit finding this fixes.
            const altTextResult = await pdfAltTextValidator.validate(parsedPdf, true, onAltTextImageProgress, !altTextDetectOnly, figureAltContext);
            result.altTextIssues.push(...altTextResult.issues);
            result.issues.push(...altTextResult.issues);
            logger.info(`[PdfAudit] PdfAltTextValidator found ${altTextResult.issues.length} issues`);
            onValidatorComplete?.('Alt Text', altTextResult.issues.length, ++completedValidators, totalValidators, altTextStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfAltTextValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfAltTextValidator', error: errorMessage });
            onValidatorComplete?.('Alt Text', 0, ++completedValidators, totalValidators, altTextStart);
          }
        }

        // 2c. Figure Struct-Tree Validator (struct-tree walk for /Figure
        // without /Alt or /ActualText, catching what pdf-alttext.validator.ts's
        // image-XObject-based enumeration structurally cannot see -- see that
        // validator's own header comment for the real ~24x undercount this
        // fixes, confirmed via the real PAC/axesPAC desktop tool). Gated on
        // willRunAltText (its own concern is alt text, not structure), same
        // "bonus sub-check" pattern as Formula below.
        if (willRunAltText) {
          try {
            logger.info(`[PdfAudit] Running PdfFigureStructTreeValidator...`);
            const figureResult = await pdfFigureStructTreeValidator.validate(parsedPdf, figureAltContext);
            result.altTextIssues.push(...figureResult.issues);
            result.issues.push(...figureResult.issues);
            logger.info(`[PdfAudit] PdfFigureStructTreeValidator found ${figureResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfFigureStructTreeValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfFigureStructTreeValidator', error: errorMessage });
          }
        }
      };

      // Lane C: Formula + Tables (2b, 4, 4b) -- see this block's own header
      // comment above for why these share a lane despite keeping separate
      // gates.
      const runFormulaAndTablesLane = async (): Promise<void> => {
        // 2b. Formula Validator (struct-tree walk for /Formula without /ActualText).
        // A bonus sub-check, so it stays out of the progress total and
        // reports through result.issues only.
        let formulaIssues: AuditIssue[] = [];
        if (willRunStructure) {
          try {
            logger.info(`[PdfAudit] Running PdfFormulaValidator...`);
            const formulaResult = await pdfFormulaValidator.validate(parsedPdf);
            formulaIssues = formulaResult.issues;
            result.issues.push(...formulaResult.issues);
            logger.info(`[PdfAudit] PdfFormulaValidator found ${formulaResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfFormulaValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfFormulaValidator', error: errorMessage });
          }
        }

        // 4. Table Validator
        if (willRunTables) {
          const tablesStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfTableValidator...`);
            // Confirmed formula pages corroborate the table validator's
            // misclassified-table-region heuristic — from THIS lane's own
            // local formulaIssues (captured above), not the shared
            // result.issues array: reconcileFormulaTableOverlap below only
            // ever reads source==='pdf-formula' entries regardless of what
            // it's handed, so this is equivalent to the original
            // result.issues-filtering approach without depending on a
            // shared array another concurrent lane could still be writing
            // to.
            const confirmedFormulaPages = new Set<number>(
              formulaIssues
                .filter(i => i.source === 'pdf-formula' && typeof i.pageNumber === 'number')
                .map(i => i.pageNumber as number)
            );
            const tableResult = await pdfTableValidator.validate(parsedPdf, confirmedFormulaPages);
            // A table-as-formula redirect and a genuine Formula finding can
            // describe the same visual content when a PDF's structure tree
            // double-tags one region — reconcile before merging so the user
            // doesn't see two suggestions for one piece of content.
            const reconciledTableIssues = this.reconcileFormulaTableOverlap(tableResult.issues, formulaIssues);
            result.tableIssues.push(...reconciledTableIssues);
            result.issues.push(...reconciledTableIssues);
            logger.info(`[PdfAudit] PdfTableValidator found ${reconciledTableIssues.length} issues`);
            onValidatorComplete?.('Tables', reconciledTableIssues.length, ++completedValidators, totalValidators, tablesStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTableValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTableValidator', error: errorMessage });
            onValidatorComplete?.('Tables', 0, ++completedValidators, totalValidators, tablesStart);
          }
        }

        // 4b. Table Header Scope Validator (struct-tree walk for an EXISTING
        // /TH with no /Scope attribute — a genuinely different gap from
        // PdfTableValidator's "not tagged as TH at all" check above; see that
        // validator's own header comment for the real ~708-cell undercount
        // this fixes, confirmed via the real PAC/axesPAC desktop tool). A
        // bonus sub-check alongside Tables, so it stays out of the progress
        // total and reports through result.issues only.
        if (willRunTables) {
          try {
            logger.info(`[PdfAudit] Running PdfTableHeaderScopeValidator...`);
            const scopeResult = await pdfTableHeaderScopeValidator.validate(parsedPdf);
            result.tableIssues.push(...scopeResult.issues);
            result.issues.push(...scopeResult.issues);
            logger.info(`[PdfAudit] PdfTableHeaderScopeValidator found ${scopeResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTableHeaderScopeValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTableHeaderScopeValidator', error: errorMessage });
          }
        }

        // 4c. Table Struct Validator: every /Table in the structure tree
        // with no TH or no Summary attribute, including tables the layout-
        // based PdfTableValidator never sees (see table-struct-check.ts).
        // Runs after it so it can skip tables that validator already
        // reported, avoiding duplicate issues for one defect.
        if (willRunTables) {
          try {
            const existingTableIssues = [...result.tableIssues];
            const structResult = await pdfTableStructValidator.validate(parsedPdf, existingTableIssues);
            result.tableIssues.push(...structResult.issues);
            result.issues.push(...structResult.issues);
            logger.info(`[PdfAudit] PdfTableStructValidator found ${structResult.issues.length} issues`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfTableStructValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfTableStructValidator', error: errorMessage });
          }
        }
      };

      // Lane D: Color Contrast (3)
      const runContrastLane = async (): Promise<void> => {
        if (willRunContrast) {
          const contrastStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfContrastValidator...`);
            const contrastValidator = new PdfContrastValidator();
            const contrastIssues = await contrastValidator.validate(parsed, onContrastPageProgress);
            const reconciledContrastIssues = await this.reconcileContrastFalsePositives(
              contrastIssues,
              parsedPdf.pdfLibDoc
            );
            result.contrastIssues.push(...reconciledContrastIssues);
            result.issues.push(...reconciledContrastIssues);
            logger.info(`[PdfAudit] PdfContrastValidator found ${contrastIssues.length} issues (${reconciledContrastIssues.length} after content-stream cross-check)`);
            onValidatorComplete?.('Color Contrast', contrastIssues.length, ++completedValidators, totalValidators, contrastStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfContrastValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfContrastValidator', error: errorMessage });
            onValidatorComplete?.('Color Contrast', 0, ++completedValidators, totalValidators, contrastStart);
          }
        }
      };

      // Lane E: Link Text cluster (5, 5b)
      const runLinksLane = async (): Promise<void> => {
        if (willRunLinks) {
          const linksStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfLinkValidator...`);
            const linkIssues = await pdfLinkValidator.validate(parsed);
            result.linkIssues.push(...linkIssues);
            result.issues.push(...linkIssues);
            logger.info(`[PdfAudit] PdfLinkValidator found ${linkIssues.length} issues`);
            onValidatorComplete?.('Link Text', linkIssues.length, ++completedValidators, totalValidators, linksStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfLinkValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfLinkValidator', error: errorMessage });
            onValidatorComplete?.('Link Text', 0, ++completedValidators, totalValidators, linksStart);
          }

          // 5b. Link Completeness Validator -- URL-shaped plain text with no
          // real Link annotation at all (distinct from PdfLinkValidator above,
          // which only judges the text quality of links that already exist).
          // Still no onValidatorComplete call -- totalValidators/
          // completedValidators count one unit per CATEGORY, not per
          // validator within it, and this sub-validator doesn't get its own
          // category slot. It DOES get its own Date.now() start/finish
          // timing logged directly (real gap found 2026-12-06, T6 reaudit
          // hang investigation: "list every lane and whether it logs on
          // completion" -- 5b/5c/5d previously had no individual timing at
          // all, only the lane's own aggregate via 5a's onValidatorComplete).
          {
            const linkCompletenessStart = Date.now();
            try {
              logger.info(`[PdfAudit] Running PdfLinkCompletenessValidator...`);
              const linkCompletenessIssues = await pdfLinkCompletenessValidator.validate(parsed);
              result.linkIssues.push(...linkCompletenessIssues);
              result.issues.push(...linkCompletenessIssues);
              logger.info(`[PdfAudit] PdfLinkCompletenessValidator found ${linkCompletenessIssues.length} issues (${Date.now() - linkCompletenessStart}ms)`);
            } catch (error) {
              const errorMessage = error instanceof Error ? error.message : 'Unknown error';
              logger.error(`[PdfAudit] PdfLinkCompletenessValidator failed (${Date.now() - linkCompletenessStart}ms):`, error);
              result.validatorErrors.push({ validator: 'PdfLinkCompletenessValidator', error: errorMessage });
            }
          }

          // 5b-ii. Link tagging -- the real 28-011 (an existing Link
          // annotation not nested in a Link element) and 28-001 (a Link
          // element holding only the annotation, not its text) checks.
          {
            const linkTaggingStart = Date.now();
            try {
              logger.info(`[PdfAudit] Running PdfLinkTaggingValidator...`);
              const { ran: linkTaggingRan, issues: linkTaggingIssues } = await pdfLinkTaggingValidator.validate(parsed);
              result.linkTaggingRan = linkTaggingRan;
              result.linkIssues.push(...linkTaggingIssues);
              result.issues.push(...linkTaggingIssues);
              logger.info(`[PdfAudit] PdfLinkTaggingValidator found ${linkTaggingIssues.length} issues (${Date.now() - linkTaggingStart}ms)`);
            } catch (error) {
              const errorMessage = error instanceof Error ? error.message : 'Unknown error';
              logger.error(`[PdfAudit] PdfLinkTaggingValidator failed (${Date.now() - linkTaggingStart}ms):`, error);
              result.validatorErrors.push({ validator: 'PdfLinkTaggingValidator', error: errorMessage });
            }
          }

          // 5c. TOC Validator -- a TOC page's own entries tagged as plain
          // paragraphs instead of /TOC/TOCI (detect-only), and each entry's
          // own trailing page-number label missing a Link to its target
          // section (auto-fixable where the label resolves unambiguously
          // via this document's own /PageLabels). Same no-category-slot
          // convention as 5b above, same own-timing fix.
          {
            const tocStart = Date.now();
            try {
              logger.info(`[PdfAudit] Running PdfTocValidator...`);
              const tocIssues = await pdfTocValidator.validate(parsed);
              result.linkIssues.push(...tocIssues);
              result.issues.push(...tocIssues);
              logger.info(`[PdfAudit] PdfTocValidator found ${tocIssues.length} issues (${Date.now() - tocStart}ms)`);
            } catch (error) {
              const errorMessage = error instanceof Error ? error.message : 'Unknown error';
              logger.error(`[PdfAudit] PdfTocValidator failed (${Date.now() - tocStart}ms):`, error);
              result.validatorErrors.push({ validator: 'PdfTocValidator', error: errorMessage });
            }
          }

          // 5d. Link Destination Validator -- a Link annotation that
          // already exists but has no /A and no /Dest, so activating it
          // does nothing. Same no-category-slot convention as 5b/5c above,
          // same own-timing fix.
          const linkDestinationStart = Date.now();
          try {
            logger.info(`[PdfAudit] Running PdfLinkDestinationValidator...`);
            const linkDestinationResult = await pdfLinkDestinationValidator.validate(parsedPdf);
            result.linkIssues.push(...linkDestinationResult.issues);
            result.issues.push(...linkDestinationResult.issues);
            logger.info(`[PdfAudit] PdfLinkDestinationValidator found ${linkDestinationResult.issues.length} issues (${Date.now() - linkDestinationStart}ms)`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfLinkDestinationValidator failed (${Date.now() - linkDestinationStart}ms):`, error);
            result.validatorErrors.push({ validator: 'PdfLinkDestinationValidator', error: errorMessage });
          }
        }
      };

      // Lane F: Form Fields (6)
      const runFormsLane = async (): Promise<void> => {
        if (willRunForms) {
          const formsStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfFormValidator...`);
            const formIssues = await pdfFormValidator.validate(parsed);
            result.formIssues.push(...formIssues);
            result.issues.push(...formIssues);
            logger.info(`[PdfAudit] PdfFormValidator found ${formIssues.length} issues`);
            onValidatorComplete?.('Form Fields', formIssues.length, ++completedValidators, totalValidators, formsStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfFormValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfFormValidator', error: errorMessage });
            onValidatorComplete?.('Form Fields', 0, ++completedValidators, totalValidators, formsStart);
          }
        }
      };

      // Lane G: Bookmarks (7)
      const runBookmarksLane = async (): Promise<void> => {
        if (willRunBookmarks) {
          const bookmarksStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfBookmarkValidator...`);
            const bookmarkIssues = await pdfBookmarkValidator.validate(parsed);
            result.bookmarkIssues.push(...bookmarkIssues);
            result.issues.push(...bookmarkIssues);
            logger.info(`[PdfAudit] PdfBookmarkValidator found ${bookmarkIssues.length} issues`);
            onValidatorComplete?.('Bookmarks', bookmarkIssues.length, ++completedValidators, totalValidators, bookmarksStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfBookmarkValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfBookmarkValidator', error: errorMessage });
            onValidatorComplete?.('Bookmarks', 0, ++completedValidators, totalValidators, bookmarksStart);
          }
        }
      };

      // Lane H: Supplemental (8)
      const runSupplementalLane = async (): Promise<void> => {
        if (willRunSupplemental) {
          const supplementalStart = new Date();
          try {
            logger.info(`[PdfAudit] Running PdfSupplementalValidator...`);
            const supplementalIssues = await pdfSupplementalValidator.validate(parsed);
            result.issues.push(...supplementalIssues);
            logger.info(`[PdfAudit] PdfSupplementalValidator found ${supplementalIssues.length} issues`);
            onValidatorComplete?.('Supplemental (CP10/20/21/25/30)', supplementalIssues.length, ++completedValidators, totalValidators, supplementalStart);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            logger.error(`[PdfAudit] PdfSupplementalValidator failed:`, error);
            result.validatorErrors.push({ validator: 'PdfSupplementalValidator', error: errorMessage });
            onValidatorComplete?.('Supplemental (CP10/20/21/25/30)', 0, ++completedValidators, totalValidators, supplementalStart);
          }
        }
      };

      // Dispatch every lane concurrently, bounded by auditLaneConcurrency.
      // allSettled (not all) so one lane's own unexpected synchronous throw
      // -- outside any of its internal try/catch blocks above -- can't
      // preempt siblings; every lane already catches its own real validator
      // errors internally, so in practice none of these should ever reject,
      // but this is the same defensive choice the approved design called
      // for. The pLimit wrap is new: all 8 lanes previously ran with no cap
      // at all -- each lane is individually tuned and already frees its own
      // per-item buffers, so no single lane looked like the cause, but
      // their AGGREGATE peak, concurrent with whatever in-memory
      // modifiedBuffer this same re-audit call is also holding, is the
      // real suspect behind a hard container kill observed on large
      // documents (see auditLaneConcurrency's own doc comment in
      // pdf.config.ts for the specific incidents).
      const laneLimit = pLimit(pdfConfig.auditLaneConcurrency);
      await Promise.allSettled([
        laneLimit(runStructureLane),
        laneLimit(runAltTextLane),
        laneLimit(runFormulaAndTablesLane),
        laneLimit(runContrastLane),
        laneLimit(runLinksLane),
        laneLimit(runFormsLane),
        laneLimit(runBookmarksLane),
        laneLimit(runSupplementalLane),
      ]);
    } else {
      // Fallback to stub validators
      logger.info('[PdfAudit] Using stub validators with PdfParseResult');

      for (const validator of this.validators) {
        try {
          logger.info(`[PdfAudit] Running ${validator.name}...`);
          const issues = await validator.validate(parsed);

          // Categorize issues by validator
          if (validator.name === 'PdfStructureValidator') {
            result.structureIssues.push(...issues);
          } else if (validator.name === 'PdfAltTextValidator') {
            result.altTextIssues.push(...issues);
          } else if (validator.name === 'PdfContrastValidator') {
            result.contrastIssues.push(...issues);
          } else if (validator.name === 'PdfTableValidator') {
            result.tableIssues.push(...issues);
          }

          // Add to combined issues
          result.issues.push(...issues);

          logger.info(`[PdfAudit] ${validator.name} found ${issues.length} issues`);
        } catch (error) {
          // Log error but continue with other validators
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          logger.error(`[PdfAudit] ${validator.name} failed:`, error);

          result.validatorErrors.push({
            validator: validator.name,
            error: errorMessage,
          });
        }
      }
    }

    // 9. veraPDF — PDF/UA-1 MRR validator (Matterhorn Coverage Step 4)
    // Runs only when VERAPDF_PATH is set and points to an existing binary,
    // AND a real file path is available (populated by runAuditFromBuffer or parse()).
    // Results are deduplicated: Ninja-sourced issues take precedence when both
    // cover the same Matterhorn condition.
    if (veraPdfService.isAvailable() && parsed.filePath) {
      try {
        logger.info(`[PdfAudit] Running veraPDF on: ${parsed.filePath}`);
        const { ran: veraPdfRan, failures: veraPdfFailures } = await veraPdfService.validate(parsed.filePath);
        result.veraPdfRan = veraPdfRan;
        logger.info(`[PdfAudit] veraPDF ran=${veraPdfRan}, found ${veraPdfFailures.length} failures`);

        // Build set of Matterhorn conditions already covered by Ninja validators
        const alreadyFound = new Set(
          result.issues
            .map((i) => i.matterhornCheckpoint)
            .filter((c): c is string => c !== undefined),
        );

        const mapped = mapVeraPdfFailures(veraPdfFailures, alreadyFound);
        logger.info(`[PdfAudit] veraPDF mapped ${mapped.size} new conditions (${veraPdfFailures.length - mapped.size} skipped — already found by Ninja)`);

        for (const [conditionId, failure] of mapped) {
          result.issues.push({
            id: `verapdf-${conditionId}`,
            source: 'verapdf',
            severity: 'serious',
            code: `MATTERHORN-${conditionId}`,
            message: failure.description,
            matterhornCheckpoint: conditionId,
            matterhornHow: 'M',
            pageNumber: failure.pageNumber,
            context: failure.context,
            category: 'pdf-ua',
          });
        }
      } catch (err) {
        logger.error(`[PdfAudit] veraPDF validation failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (!veraPdfService.isAvailable()) {
      logger.info('[PdfAudit] veraPDF not available (VERAPDF_PATH unset or binary missing) — skipping');
    }

    // 10. pdfa11y — second free/open PDF/UA-1 validator (Matterhorn Coverage Step 6)
    // Runs only when PDFA11Y_PATH is set and points to an existing binary,
    // AND a real file path is available. Rebuilds `alreadyFound` fresh
    // (rather than reusing veraPDF's own set above) so it also sees
    // whatever veraPDF just added, not just Ninja-native issues — pdfa11y
    // runs last in the pipeline specifically so it only ever fills gaps
    // neither of the other two sources already covered.
    if (pdfa11yService.isAvailable() && parsed.filePath) {
      try {
        logger.info(`[PdfAudit] Running pdfa11y on: ${parsed.filePath}`);
        const { ran: pdfa11yRan, failures: pdfa11yFailures } = await pdfa11yService.validate(parsed.filePath);
        result.pdfa11yRan = pdfa11yRan;
        logger.info(`[PdfAudit] pdfa11y ran=${pdfa11yRan}, found ${pdfa11yFailures.length} failures`);

        const alreadyFound = new Set(
          result.issues
            .map((i) => i.matterhornCheckpoint)
            .filter((c): c is string => c !== undefined),
        );

        const mapped = mapPdfa11yFailures(pdfa11yFailures, alreadyFound);
        logger.info(`[PdfAudit] pdfa11y mapped ${mapped.size} new conditions (${pdfa11yFailures.length - mapped.size} skipped — already found)`);

        for (const [conditionId, failure] of mapped) {
          result.issues.push({
            id: `pdfa11y-${conditionId}`,
            source: 'pdfa11y',
            severity: 'serious',
            code: `MATTERHORN-${conditionId}`,
            message: failure.description,
            matterhornCheckpoint: conditionId,
            matterhornHow: 'M',
            pageNumber: failure.pageNumber,
            context: failure.context,
            category: 'pdf-ua',
          });
        }
      } catch (err) {
        logger.error(`[PdfAudit] pdfa11y validation failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (!pdfa11yService.isAvailable()) {
      logger.info('[PdfAudit] pdfa11y not available (PDFA11Y_PATH unset or binary missing) — skipping');
    }

    // Generate Matterhorn results from structure issues
    result.matterhornResults = this.generateMatterhornResults(result, parsed.metadata.pageCount || 1);

    // Deduplicate combined issues
    result.issues = this.deduplicateIssues(result.issues);

    logger.info(
      `[PdfAudit] Validation complete: ${result.issues.length} total issues ` +
      `(structure: ${result.structureIssues.length}, alt-text: ${result.altTextIssues.length}, ` +
      `contrast: ${result.contrastIssues.length}, table: ${result.tableIssues.length}, ` +
      `links: ${result.linkIssues.length}, forms: ${result.formIssues.length}, bookmarks: ${result.bookmarkIssues.length})`
    );

    return result;
  }

  /**
   * Drop a COLOR-CONTRAST finding when the content stream's own traceable
   * fill-color operator for the flagged text run proves it isn't a real
   * defect -- a cross-check against a DIFFERENT, authoritative signal
   * source than the pixel-rendering pdf-contrast.validator.ts's own
   * detection relies on.
   *
   * Real incident, confirmed live on T2.pdf: small/narrow text
   * (a short numeric table cell like "99.166" against a medium-gray
   * background) is disproportionately anti-aliased-edge, not solid
   * interior -- pixel sampling's own darkest-percentile average dilutes
   * toward background regardless of how narrow the percentile is (a
   * genuinely near-black run's own OWN measured ratio can land as low as
   * ~3.1:1). Explored three different pixel-statistics discriminators
   * (spread-based, tight-tolerance population count, dilution-curve-shape)
   * to rescue this at detection time -- all three either fail to fix it or
   * introduce a real, demonstrated false-negative regression (a genuine
   * low-contrast run with a small stray artifact wrongly passing), because
   * a small genuine ink cluster and a small artifact are geometrically
   * indistinguishable from so few pixels. Content-stream color truth sides
   * steps this entirely: `rg`/similar fill-color operators aren't subject
   * to rendering-resolution anti-aliasing at all.
   *
   * Reuses pdf-contrast-writer.service.ts's own already-live-validated
   * machinery (trueColorOfRun/genuinelyFailsContrast/findSiblingRuns, all
   * from the "8 749 47" multi-segment sibling-fix work) rather than
   * re-deriving it -- critically, this means a genuine multi-segment
   * defect (pdfjs's own item-level color blending anchoring the audit's
   * position to a segment whose own true color is fine, while a SIBLING
   * segment in the same text object genuinely fails) is NOT silently
   * dropped just because the matched position happens to pass; only
   * dropped when neither the matched run NOR any sibling genuinely fails.
   * Any run locateTextRun/findSiblingRuns can't confidently resolve (low
   * confidence, ambiguous, rotated page, untracked colorspace) is left
   * untouched -- conservative by design, matching this file's and the
   * writer's own "never drop/guess without confidence" principle.
   *
   * Scoped to NARROW boxes only (boundingBox.width <=
   * CROSSCHECK_MAX_BOX_WIDTH) -- deliberately, not an oversight. This
   * check trusts cd.background as ground truth (it only asks "does the
   * run's TRUE foreground clear THIS background," never re-derives the
   * background independently), which color-contrast-verification.test.ts's
   * own "KNOWN LIMITATION" fixtures prove can be wrong: a static fill near
   * ordinary-width text can fool detection's own background sampling too,
   * and this cross-check would then inherit that same wrong background and
   * risk clearing a genuinely-failing issue. That failure mode is
   * essentially uncorrelated with box width (it was reproduced live at
   * regular multi-word text width, ~150px+) and was already an accepted,
   * documented gap before this change -- narrowing scope to the box sizes
   * this was actually investigated and validated against (34-41px on the
   * real T2.pdf cluster) avoids compounding it, rather than
   * trying to solve a separate, pre-existing limitation here.
   */
  private async reconcileContrastFalsePositives(
    contrastIssues: AuditIssue[],
    pdfLibDoc: PDFDocument | undefined
  ): Promise<AuditIssue[]> {
    if (!pdfLibDoc || contrastIssues.length === 0) return contrastIssues;

    const matches = await resolveColorContrastTargets(pdfLibDoc, contrastIssues);
    const contentByPage = new Map<number, string | null>();
    const getContent = (pageNumber: number): string | null => {
      if (!contentByPage.has(pageNumber)) {
        contentByPage.set(pageNumber, decodePageContent(pdfLibDoc, pageNumber));
      }
      return contentByPage.get(pageNumber) ?? null;
    };

    let droppedCount = 0;
    const reconciled = contrastIssues.filter((issue) => {
      if (!issue.contrastData || !issue.pageNumber || !issue.boundingBox) return true;
      // Measured by page colours already (exact, from this same content
      // stream): this check exists to catch pixel-sampling errors, and its
      // own colour resolution is cruder (a naive CMYK conversion, say).
      if (issue.contrastData.measuredBy === 'page-colours') return true;
      if (issue.boundingBox.width > CROSSCHECK_MAX_BOX_WIDTH) return true;
      const match = matches.get(issue.id);
      if (!match) return true;

      const content = getContent(issue.pageNumber);
      if (content === null) return true;

      const matchTrueColor = trueColorOfRun(content, match);
      if (matchTrueColor && genuinelyFailsContrast(matchTrueColor, issue.contrastData)) {
        return true; // genuinely fails at the matched position -- real defect
      }

      // Matched run's own true color already passes (or couldn't be
      // determined) -- check siblings in the same text object before
      // concluding this is a false positive; a real defect the audit's
      // own item-level color blending hid nearby must not be silently
      // dropped (see doc comment above).
      const hasFailingSibling = findSiblingRuns(content, match, 8).some((sibling) => {
        const siblingTrueColor = trueColorOfRun(content, sibling);
        return siblingTrueColor !== null && genuinelyFailsContrast(siblingTrueColor, issue.contrastData!);
      });
      if (hasFailingSibling) return true;

      if (!matchTrueColor) return true; // couldn't determine -- stay conservative

      droppedCount++;
      return false;
    });

    if (droppedCount > 0) {
      logger.info(
        `[PdfAudit] Reconciliation: dropped ${droppedCount} COLOR-CONTRAST false positive(s) confirmed via content-stream cross-check`
      );
    }
    return reconciled;
  }

  /**
   * Drop a table-as-formula redirect (pdf-table.validator.ts's
   * TABLE_LIKELY_FORMULA_CODE) when it substantially overlaps a genuine
   * FORMULA-MISSING-ACTUALTEXT finding on the same page.
   *
   * Both validators can independently flag the same visual content when a
   * PDF's structure tree double-tags one region — e.g. an equation wrapped
   * in both a /Formula element and a nearby/enclosing /Table element with
   * near-identical bounding boxes. Without this, the user would see two
   * "draft ActualText" suggestions for what is visually one piece of
   * content, potentially applying both to two different structure
   * elements. The genuine structure-tree finding always wins; the
   * heuristic redirect is dropped, not merged, since it carries no
   * information the genuine finding doesn't already have.
   *
   * Deliberately keyed on bounding-box overlap rather than source+code+
   * message (deduplicateIssues' key) — the two issues have different
   * source, code, and message by design, so the generic dedup pass can
   * never catch this on its own (the same gap PR #485 fixed for duplicate
   * table issues).
   */
  private reconcileFormulaTableOverlap(
    tableIssues: AuditIssue[],
    existingIssues: AuditIssue[]
  ): AuditIssue[] {
    const genuineFormulas = existingIssues.filter(
      (i) => i.source === 'pdf-formula' && i.code === 'FORMULA-MISSING-ACTUALTEXT' && i.boundingBox
    );
    if (genuineFormulas.length === 0) return tableIssues;

    let droppedCount = 0;
    const reconciled = tableIssues.filter((issue) => {
      if (issue.code !== TABLE_LIKELY_FORMULA_CODE || !issue.boundingBox) return true;

      const overlapsGenuineFormula = genuineFormulas.some(
        (formula) =>
          formula.pageNumber === issue.pageNumber &&
          this.boundingBoxOverlapRatio(formula.boundingBox!, issue.boundingBox!) >= 0.5
      );
      if (overlapsGenuineFormula) droppedCount++;
      return !overlapsGenuineFormula;
    });

    if (droppedCount > 0) {
      logger.info(
        `[PdfAudit] Reconciliation: dropped ${droppedCount} table-as-formula redirect(s) overlapping a genuine Formula finding`
      );
    }
    return reconciled;
  }

  /**
   * Overlap of two boundingBoxes as a fraction of the SMALLER box's area
   * (not IoU/union) — the two validators produce differently-scaled boxes
   * for the same content (a tight Formula crop vs. a looser detected-table
   * region), so union-based IoU would understate genuine overlap. A ratio
   * of 1 means the smaller box sits entirely inside the larger one.
   */
  private boundingBoxOverlapRatio(
    a: NonNullable<AuditIssue['boundingBox']>,
    b: NonNullable<AuditIssue['boundingBox']>
  ): number {
    const ix1 = Math.max(a.x, b.x);
    const iy1 = Math.max(a.y, b.y);
    const ix2 = Math.min(a.x + a.width, b.x + b.width);
    const iy2 = Math.min(a.y + a.height, b.y + b.height);
    const intersectionWidth = Math.max(0, ix2 - ix1);
    const intersectionHeight = Math.max(0, iy2 - iy1);
    const intersectionArea = intersectionWidth * intersectionHeight;
    if (intersectionArea <= 0) return 0;

    const smallerArea = Math.min(a.width * a.height, b.width * b.height);
    return smallerArea > 0 ? intersectionArea / smallerArea : 0;
  }

  /**
   * Generate audit report
   *
   * @param validation - Validation result
   * @param jobId - Job ID
   * @param fileName - File name
   * @param parsed - Parsed PDF data (optional)
   * @returns Complete audit report
   */
  protected async generateReport(
    validation: PdfValidationResult,
    jobId: string,
    fileName: string,
    parsed?: PdfParseResult
  ): Promise<AuditReport> {
    logger.info(`[PdfAudit] Generating report for ${fileName}...`);

    // Smart triage: reduce false positives before scoring
    const suppressedCategories: string[] = [];
    let finalIssues = validation.issues;
    let triageSummary = undefined;

    if (parsed) {
      try {
        const triageResult = await smartTriageService.process(parsed, validation.issues, suppressedCategories);
        finalIssues = triageResult.issues;
        triageSummary = triageResult.summary;
      } catch (triageErr) {
        logger.warn('[PdfAudit] Smart triage failed (non-fatal), using raw issues:', triageErr);
      }
    }

    const scoreBreakdown = this.calculateScore(finalIssues, { pageCount: parsed?.metadata.pageCount });
    const wcagMappings = this.mapToWcag(finalIssues);
    const summary = this.calculateSummary(finalIssues);

    // Recompute table issue count from triaged issues so Matterhorn checkpoint 11
    // reflects the suppressed TOC-as-Table issues, not the raw pre-triage count.
    // Use ID-based matching so structure issues with TABLE-* codes aren't miscounted.
    const tableIssueIds = new Set(validation.tableIssues.map(i => i.id));
    const triagedTableIssues = finalIssues.filter(i => tableIssueIds.has(i.id));
    const triagedTableCount = triagedTableIssues.length;
    const reportPageCount = parsed?.metadata.pageCount || 1;
    const adjustedMatterhornResults = validation.matterhornResults.map(r =>
      r.checkpointId === '11-001'
        ? {
            ...r,
            failureCount: triagedTableCount,
            passed: triagedTableCount === 0,
            affectedPageRatio: this.calculateAffectedPageRatio(triagedTableIssues, reportPageCount),
          }
        : r
    );
    const matterhornSummary = this.generateMatterhornSummary(adjustedMatterhornResults);

    const report: AuditReport = {
      jobId,
      fileName,
      score: scoreBreakdown.score,
      scoreBreakdown,
      issues: finalIssues,
      summary,
      wcagMappings,
      triageSummary,
      metadata: {
        validator: 'PDF Accessibility Audit',
        pageCount: parsed?.metadata.pageCount || 1,
        pageLabels: parsed?.metadata.pageLabels,
        categorizedIssues: {
          structure: validation.structureIssues.length,
          altText: validation.altTextIssues.length,
          contrast: validation.contrastIssues.length,
          table: triagedTableCount,
          links: validation.linkIssues.length,
          forms: validation.formIssues.length,
          bookmarks: validation.bookmarkIssues.length,
        },
        matterhornCheckpoints: adjustedMatterhornResults.length,
        matterhornPassed: adjustedMatterhornResults.filter(r => r.passed).length,
        matterhornFailed: adjustedMatterhornResults.filter(r => !r.passed).length,
        matterhornSummary,
        validatorErrors: validation.validatorErrors,
        // Whether veraPDF/pdfa11y actually executed for THIS audit — see
        // PdfValidationResult's own doc comment for why pac-report.service.ts
        // needs this rather than inferring it from "found zero failures".
        veraPdfRan: validation.veraPdfRan,
        pdfa11yRan: validation.pdfa11yRan,
        linkTaggingRan: validation.linkTaggingRan,
      },
      auditedAt: new Date(),
    };

    logger.info(
      `[PdfAudit] Report generated: Score ${report.score}, ` +
      `${report.issues.length} issues, ${report.wcagMappings.length} WCAG mappings`
    );

    return report;
  }

  // calculateAffectedPageRatio is inherited from BaseAuditService (shared
  // with calculateScore's density-based deduction — see base-audit.service.ts).

  /**
   * Generate Matterhorn Protocol results from validation issues
   *
   * Maps validation issues to Matterhorn checkpoints
   *
   * @param validation - Validation result
   * @param pageCount - Total pages in the document, for affectedPageRatio
   * @returns Matterhorn check results
   */
  private generateMatterhornResults(validation: PdfValidationResult, pageCount: number): MatterhornCheckResult[] {
    const results: MatterhornCheckResult[] = [];

    // Shared with the 06 (heading hierarchy) bucket below -- hoisted here so
    // both this function's 01-006 bucket and its 06 bucket can agree on
    // which codes HEADING-IN-PARAGRAPH/-MANUAL belong to, without double-
    // counting the same issue under both. See the 06 bucket's own comment
    // for why HEADING-STYLE-MISMATCH is deliberately NOT in this set.
    const HEADING_HIERARCHY_CODES = new Set([
      'HEADING-MISSING-H1',
      'HEADING-SKIP',
      'HEADING-MULTIPLE-H1',
      'HEADING-NESTING',
      'HEADING-FIRST-NOT-H1',
      'HEADING-MULTIPLE-IN-NODE',
      'HEADING-MIXED-TAG-TYPES',
      'HEADING-ISSUE',
      'HEADING-IN-PARAGRAPH',
      'HEADING-IN-PARAGRAPH-MANUAL',
    ]);

    // Matterhorn 01: Tagged PDF
    // CodeRabbit finding on PR #592, confirmed real: this filter didn't
    // include matterhornCheckpoint '01-005' at all -- both
    // FIGURE-CAPTION-DISCONNECTED (this PR) and the pre-existing
    // UNTAGGED-CONTENT (PR #588) issues carry that checkpoint but neither
    // code string, so a document with either (or both) could still show
    // checkpoint 01 as passing. TABLE-CELL-DISCONNECTED also carries
    // '01-005' and is picked up the same generic way.
    //
    // 'MATTERHORN-01-004' here is TAGGED-CONTENT-INSIDE-ARTIFACT's own real
    // code (see validateTaggedContentInsideArtifact) -- not the Suspects-flag
    // check, which was relabeled from (mislabeled) '01-004' to its real
    // condition, '01-007', and is deliberately NOT included here: a suspect
    // tag structure is a document-level warning flag, not evidence the
    // document itself is untagged.
    //
    // '01-006' issues (Matterhorn: "structure type ... not semantically
    // appropriate") used to be folded into THIS bucket for
    // PdfRoleMapIntegrityValidator's ROLEMAP-*-FLATTENED issues specifically.
    // But matterhornCheckpoint '01-006' is shared by five different
    // validators (ROLEMAP-*-FLATTENED, HEADING-STYLE-MISMATCH,
    // HEADING-IN-PARAGRAPH[-MANUAL], SPAN-ILLEGAL-NESTING[-MANUAL],
    // TABLE-IN-PARAGRAPH[-MANUAL]) -- all genuinely checkpoint 01-006 per the
    // real spec, but NOT all "custom tag mapping" problems, so folding them
    // all into this bucket's hardcoded RoleMap-flavoured description
    // mislabeled any of the other four. Found via a real-corpus certification
    // review: T1 had exactly one 01-006 issue (HEADING-STYLE-MISMATCH), and
    // the summary showed it as "1 custom tag mapping(s) resolve to a
    // semantically inappropriate structure type" even though PAC's own
    // RoleMap check passed clean (2952/0) -- no tag-mapping issue existed at
    // all. 01-006 issues now get their own bucket, below, so each keeps its
    // real identity instead of borrowing this one's wording.
    const untaggedIssues = validation.structureIssues.filter(
      i => i.code === 'PDF-UNTAGGED' || i.matterhornCheckpoint === '01-004' || i.matterhornCheckpoint === '01-005'
    );
    const isTagged = untaggedIssues.length === 0;
    results.push({
      checkpointId: '01-001',
      passed: isTagged,
      failureCount: untaggedIssues.length,
      description: isTagged ? 'Document is tagged' : 'Document is not tagged',
      wcagMapping: ['1.3.1', '4.1.2'],
      affectedPageRatio: this.calculateAffectedPageRatio(untaggedIssues, pageCount),
    });

    // Matterhorn 01-006: "The structure type and attributes of a structure
    // element are not semantically appropriate for the structure element."
    // Excludes HEADING-IN-PARAGRAPH/-MANUAL, which carry this same
    // matterhornCheckpoint but are already counted under checkpoint 06
    // (heading hierarchy) below, by code -- not double-counted here.
    const semanticallyInappropriateIssues = validation.structureIssues.filter(
      i => i.matterhornCheckpoint === '01-006' && !HEADING_HIERARCHY_CODES.has(i.code)
    );
    const hasAppropriateStructureTypes = semanticallyInappropriateIssues.length === 0;
    results.push({
      checkpointId: '01-006',
      passed: hasAppropriateStructureTypes,
      failureCount: semanticallyInappropriateIssues.length,
      description: hasAppropriateStructureTypes
        ? 'Structure types are semantically appropriate'
        : `${semanticallyInappropriateIssues.length} structure element(s) use a role or tag that resolves to a semantically inappropriate structure type`,
      wcagMapping: ['1.3.1', '4.1.2'],
      affectedPageRatio: this.calculateAffectedPageRatio(semanticallyInappropriateIssues, pageCount),
    });

    // Matterhorn 07: Document metadata
    const titleIssues = validation.structureIssues.filter(i => i.code === 'WCAG-2.4.2' || i.code === 'PDF-NO-TITLE');
    const hasTitle = titleIssues.length === 0;
    results.push({
      checkpointId: '07-001',
      passed: hasTitle,
      failureCount: titleIssues.length,
      description: hasTitle ? 'Document has a title' : 'Document title is missing',
      wcagMapping: ['2.4.2'],
      affectedPageRatio: this.calculateAffectedPageRatio(titleIssues, pageCount),
    });

    // Matterhorn 16: Natural language
    const languageIssues = validation.structureIssues.filter(i => i.code === 'MATTERHORN-11-001' || i.code === 'PDF-NO-LANGUAGE');
    const hasLanguage = languageIssues.length === 0;
    results.push({
      checkpointId: '16-001',
      passed: hasLanguage,
      failureCount: languageIssues.length,
      description: hasLanguage ? 'Natural language is specified' : 'Natural language is not specified',
      wcagMapping: ['3.1.1'],
      affectedPageRatio: this.calculateAffectedPageRatio(languageIssues, pageCount),
    });

    // Matterhorn 11: Tables
    const tablesStructured = validation.tableIssues.length === 0;
    results.push({
      checkpointId: '11-001',
      passed: tablesStructured,
      failureCount: validation.tableIssues.length,
      description: tablesStructured ? 'Tables are properly structured' : 'Tables lack proper structure',
      wcagMapping: ['1.3.1'],
      affectedPageRatio: this.calculateAffectedPageRatio(validation.tableIssues, pageCount),
    });

    // Matterhorn 06: Heading hierarchy (structure issues)
    //
    // Explicit code allowlist, not category/substring matching: every code
    // below is a genuine heading-structure defect (either heading-outline
    // order, from pdf-structure.validator.ts's validateHeadingHierarchy, or
    // a heading nested inside a /P, from pdf-heading-in-paragraph.validator.ts
    // -- both are real structural problems with the heading itself).
    // HEADING-STYLE-MISMATCH (pdf-heading-style-mismatch.validator.ts, real
    // identity Matterhorn 01-006 -- a /P styled like a heading, not a
    // hierarchy defect) also carries category:'headings' and its code also
    // contains the substring "HEADING", so the old `category === 'headings'
    // || code?.includes('HEADING')` filter silently swept it into this
    // bucket too, inflating failureCount with an issue that's already
    // correctly listed under its own real checkpoint elsewhere -- found via
    // a real-corpus F-27 investigation (summary count with no matching
    // listed issue). An allowlist (vs. a denylist of just this one code)
    // keeps the next unrelated "headings"-categorized check from silently
    // recurring here. (HEADING_HIERARCHY_CODES itself is hoisted to the top
    // of this function -- the 01-006 bucket above needs to exclude these
    // same two codes so neither bucket double-counts the other's issues.)
    const headingIssues = validation.structureIssues.filter(
      i => HEADING_HIERARCHY_CODES.has(i.code)
    );
    const hasProperHeadings = headingIssues.length === 0;
    results.push({
      checkpointId: '06-001',
      passed: hasProperHeadings,
      failureCount: headingIssues.length,
      description: hasProperHeadings ? 'Heading hierarchy is proper' : 'Heading hierarchy issues detected',
      wcagMapping: ['1.3.1', '2.4.6'],
      affectedPageRatio: this.calculateAffectedPageRatio(headingIssues, pageCount),
    });

    // Matterhorn 09: Reading order (structure issues)
    const readingOrderIssues = validation.structureIssues.filter(
      i => i.category === 'reading-order' || i.code?.includes('READING-ORDER')
    );
    const hasLogicalOrder = readingOrderIssues.length === 0;
    results.push({
      checkpointId: '09-001',
      passed: hasLogicalOrder,
      failureCount: readingOrderIssues.length,
      description: hasLogicalOrder ? 'Reading order is logical' : 'Reading order issues detected',
      wcagMapping: ['1.3.2'],
      affectedPageRatio: this.calculateAffectedPageRatio(readingOrderIssues, pageCount),
    });

    // Matterhorn 13: Alternative text ("image missing alt text" --
    // presence, not quality). validation.altTextIssues mixes several real
    // but distinct codes from pdf-alttext.validator.ts and
    // pdf-figure-structtree.validator.ts: MATTERHORN-13-001 (no alt text
    // at all -- the only thing this checkpoint is actually about),
    // MATTERHORN-13-004 (generic alt text), ALT-TEXT-QUALITY, and
    // ALT-TEXT-REDUNDANT-PREFIX (quality concerns about alt text that
    // exists). Counting the whole array inflated this bucket with quality
    // issues that have nothing to do with "missing" -- found via the same
    // real-corpus F-27 investigation as the heading-bucket fix above (T1:
    // reported 5, only 4 were genuinely 13-001).
    const missingAltTextIssues = validation.altTextIssues.filter(i => i.code === 'MATTERHORN-13-001');
    const hasAltText = missingAltTextIssues.length === 0;
    results.push({
      checkpointId: '13-001',
      passed: hasAltText,
      failureCount: missingAltTextIssues.length,
      description: hasAltText ? 'All images have alternative text' : 'Images missing alternative text',
      wcagMapping: ['1.1.1'],
      affectedPageRatio: this.calculateAffectedPageRatio(missingAltTextIssues, pageCount),
    });

    // Matterhorn 04: Lists (structure issues)
    const listIssues = validation.structureIssues.filter(
      i => i.category === 'lists' || i.code?.includes('LIST')
    );
    const hasProperLists = listIssues.length === 0;
    results.push({
      checkpointId: '04-001',
      passed: hasProperLists,
      failureCount: listIssues.length,
      description: hasProperLists ? 'Lists are properly tagged' : 'List structure issues detected',
      wcagMapping: ['1.3.1'],
      affectedPageRatio: this.calculateAffectedPageRatio(listIssues, pageCount),
    });

    return results;
  }

  /**
   * Generate Matterhorn summary from checkpoint results
   *
   * @param results - Matterhorn checkpoint results
   * @returns Matterhorn summary object
   */
  private generateMatterhornSummary(results: MatterhornCheckResult[]): unknown {
    // Category mapping for Matterhorn checkpoints
    const categoryMap: Record<string, string> = {
      '01': 'Document',
      '04': 'Lists',
      '06': 'Headings',
      '07': 'Metadata',
      '09': 'Reading Order',
      '11': 'Tables',
      '13': 'Alternative Text',
      '16': 'Natural Language',
    };

    // Detailed explanations for each checkpoint
    const getCheckpointDetails = (result: MatterhornCheckResult): string => {
      const checkpointId = result.checkpointId;

      if (result.passed) {
        switch (checkpointId) {
          case '01-001':
            return '✓ Document is properly tagged with PDF/UA structure tags, enabling screen readers and assistive technologies to navigate the content correctly.';
          case '01-006':
            return '✓ Structure elements use roles and tags whose structure type is semantically appropriate for their content.';
          case '04-001':
            return '✓ Lists are properly tagged with list structure elements, allowing screen readers to announce list boundaries and item counts.';
          case '06-001':
            return '✓ Heading hierarchy is logical and properly structured, enabling users to navigate by headings and understand document structure.';
          case '07-001':
            return '✓ Document metadata includes a title field, helping users identify the document when viewing multiple files.';
          case '09-001':
            return '✓ Reading order is logical and follows the intended content flow, ensuring assistive technologies present content in the correct sequence.';
          case '11-001':
            return '✓ Tables are properly structured with headers, allowing screen readers to convey relationships between data cells.';
          case '13-001':
            return '✓ All images have appropriate alternative text descriptions for users who cannot see visual content.';
          case '16-001':
            return '✓ Natural language is specified in the document metadata, enabling proper text-to-speech pronunciation.';
          default:
            return '✓ This checkpoint passed validation.';
        }
      } else {
        switch (checkpointId) {
          case '01-001':
            return `✗ Document is not tagged, or some content is tagged as an Artifact when it should carry real structure. ${result.failureCount} issue(s) found.`;
          case '01-006':
            return `✗ ${result.failureCount} structure element(s) use a role or tag that resolves to a semantically inappropriate structure type (e.g. a custom style mapped to the wrong base type, a heading style applied to a non-heading element, or an element nested somewhere its type doesn't allow).`;
          case '04-001':
            return `✗ ${result.failureCount} list structure issue(s) found. Lists need proper markup (L, LI, Lbl, LBody tags) so screen readers can announce list boundaries and item counts.`;
          case '06-001':
            return `✗ ${result.failureCount} heading hierarchy issue(s) found. Headings must follow logical hierarchy (H1→H2→H3) without skipping levels to maintain document structure.`;
          case '07-001':
            return `✗ Document title is missing from metadata. This makes it harder for users to identify the document when viewing multiple files or in document lists. ${result.failureCount} issue(s) found.`;
          case '09-001':
            return `✗ ${result.failureCount} reading order issue(s) found. Content must flow in a logical sequence so assistive technologies present information in the correct order.`;
          case '11-001':
            return `✗ ${result.failureCount} table(s) lack proper structure. Tables need header cells and proper markup so screen readers can convey relationships between data.`;
          case '13-001':
            return `✗ ${result.failureCount} image(s) missing alternative text. Screen reader users cannot access visual information without text descriptions.`;
          case '16-001':
            return `✗ Natural language is not specified. This prevents text-to-speech engines from using the correct pronunciation rules. ${result.failureCount} issue(s) found.`;
          default:
            return `✗ This checkpoint failed validation. ${result.failureCount} issue(s) found.`;
        }
      }
    };

    // Group checkpoints by category
    const categoriesMap = new Map<string, {
      id: string;
      name: string;
      checkpoints: Array<{
        id: string;
        description: string;
        status: 'passed' | 'failed' | 'not-applicable';
        issueCount: number;
        details: string;
        wcagMapping?: string[];
        /** 0-100: fraction of pages clean of this checkpoint's issues. Complements `status`, which stays strict (any issue = failed) as a clear "fully clean" signal. */
        completionRatio: number;
      }>;
    }>();

    results.forEach(result => {
      const categoryId = result.checkpointId.split('-')[0] || result.checkpointId;

      if (!categoriesMap.has(categoryId)) {
        categoriesMap.set(categoryId, {
          id: categoryId,
          name: categoryMap[categoryId] || `Category ${categoryId}`,
          checkpoints: [],
        });
      }

      const category = categoriesMap.get(categoryId)!;
      const affectedPageRatio = result.affectedPageRatio ?? (result.passed ? 0 : 1);
      category.checkpoints.push({
        // Use the real checkpointId, not the checkpoint's position in this
        // category's list -- that sequential scheme collided with real,
        // differently-meaning Matterhorn ids (a 2nd result under category
        // '01' displayed as "01-002", which is itself a distinct real
        // checkpoint -- "real content marked as artifact" -- not whatever
        // that 2nd result actually was).
        id: result.checkpointId,
        description: result.description,
        status: result.passed ? 'passed' : 'failed',
        issueCount: result.failureCount,
        details: getCheckpointDetails(result),
        wcagMapping: result.wcagMapping,
        completionRatio: Math.round((1 - affectedPageRatio) * 100),
      });
    });

    const categories = Array.from(categoriesMap.values());
    const passed = results.filter(r => r.passed).length;
    const failed = results.filter(r => !r.passed).length;

    // Zero-tolerance pass/fail (above) can't distinguish "1 issue in 1700
    // list items" from "1700 broken list items" — both read as "failed"
    // identically. weightedCompliance instead averages how much of the
    // document is actually clean per checkpoint, so it moves incrementally
    // as issues get fixed instead of staying pinned until a category hits
    // exactly zero issues.
    const weightedCompliance = results.length > 0
      ? Math.round(
          (results.reduce((sum, r) => sum + (1 - (r.affectedPageRatio ?? (r.passed ? 0 : 1))), 0) / results.length) * 100
        )
      : 100;

    return {
      totalCheckpoints: results.length,
      passed,
      failed,
      notApplicable: 0,
      weightedCompliance,
      categories,
    };
  }

  /**
   * Parse PDF from buffer
   *
   * @param buffer - PDF buffer
   * @param fileName - File name
   * @returns Parsed PDF result
   */
  async parseBuffer(
    buffer: Buffer,
    fileName: string,
    onProgress?: (currentPage: number, totalPages: number) => void
  ): Promise<PdfParseResult> {
    logger.info(`[PdfAudit] Parsing PDF buffer: ${fileName}`);
    return await pdfComprehensiveParserService.parseBuffer(buffer, fileName, onProgress);
  }

  /**
   * Run audit from buffer
   *
   * @param buffer - PDF buffer
   * @param jobId - Job ID
   * @param fileName - File name
   * @param scanLevel - Scan level (basic, comprehensive, custom)
   * @param customValidators - Custom validators (only used when scanLevel is 'custom')
   * @returns Audit report
   */
  async runAuditFromBuffer(
    buffer: Buffer,
    jobId: string,
    fileName: string,
    scanLevel: ScanLevel = 'basic',
    customValidators?: ValidatorType[],
    onProgress?: (currentPage: number, totalPages: number) => void,
    onValidatorComplete?: (label: string, issuesFound: number, completed: number, total: number, startedAt: Date) => void,
    onAltTextImageProgress?: (completed: number, total: number) => void,
    onContrastPageProgress?: (completed: number, total: number) => void,
    // Real incident, 2026-11-28: T2's own re-audit stage (pdf-reaudit.
    // service.ts) saw max event-loop lag up to 81.5s with no visibility
    // into WHICH part -- parse, or which validator lane -- was responsible.
    // onValidatorComplete already carries a per-lane startedAt (added
    // earlier, never actually read by any caller until now); this adds the
    // missing parse-side half of the same picture, same "new callback per
    // new timing need" convention onAltTextImageProgress/
    // onContrastPageProgress already established.
    onParseComplete?: (durationMs: number) => void,
    // Threaded straight through to validate()'s own altTextDetectOnly --
    // see that parameter's doc comment for the incident. Defaults false so
    // every existing caller (none of which pass this) keeps today's
    // behavior; only pdf-reaudit.service.ts's call passes true.
    altTextDetectOnly: boolean = false,
    // The job whose stored state the audit reads: its heading plan and its
    // figure classifications, long-description drafts and flags. Defaults
    // to jobId. Re-audit runs as `${jobId}-reaudit` (its report's own id)
    // and passes the real jobId here: nothing is ever stored under the
    // suffixed id, so reading under it saw an empty context, and the
    // findings that context keeps open (a long description still needed,
    // or drafted and not yet accepted) were reported resolved.
    contextJobId?: string
  ): Promise<AuditReport> {
    const stateJobId = contextJobId ?? jobId;
    let parsed: PdfParseResult | null = null;
    let externalValidatorTempDir: string | null = null;

    try {
      logger.info(`[PdfAudit] Starting audit from buffer: ${fileName} (job: ${jobId}, scan: ${scanLevel})`);

      // Reset issue counter
      this.issueCounter = 0;

      // parsed/externalValidatorTempDir are assigned from the closure's
      // RETURN value, synchronously, rather than mutated from inside it --
      // a `let` captured and reassigned only inside a nested async closure
      // loses TS's ability to narrow it back to a concrete type for the
      // `finally` block below. If the timeout fires first, this function
      // has already given up on the hang; whatever the closure allocated
      // after that point (rare, since the parse itself is what hangs) goes
      // uncleaned, same as the un-cleaned, un-bounded hang this replaces.
      const { report, parseResult, tempDir } = await this.withAuditTimeout(fileName, async (resetTimeout) => {
        // Every progress callback the caller supplied also resets the
        // staleness clock above -- see withAuditTimeout's own doc comment.
        // Wrapping here (once) rather than inside the parser/each validator
        // means none of that code needs to know this timeout exists.
        const wrappedOnProgress = onProgress
          ? (currentPage: number, totalPages: number) => { resetTimeout(); return onProgress(currentPage, totalPages); }
          : undefined;
        const wrappedOnValidatorComplete = onValidatorComplete
          ? (label: string, issuesFound: number, completed: number, total: number, startedAt: Date) => {
              resetTimeout();
              return onValidatorComplete(label, issuesFound, completed, total, startedAt);
            }
          : undefined;
        const wrappedOnAltTextImageProgress = onAltTextImageProgress
          ? (completed: number, total: number) => { resetTimeout(); return onAltTextImageProgress(completed, total); }
          : undefined;
        const wrappedOnContrastPageProgress = onContrastPageProgress
          ? (completed: number, total: number) => { resetTimeout(); return onContrastPageProgress(completed, total); }
          : undefined;

        // Parse the buffer
        logger.info(`[PdfAudit] Parsing buffer...`);
        const parseStartedAt = Date.now();
        const parseResult = await this.parseBuffer(buffer, fileName, wrappedOnProgress);
        const parseDurationMs = Date.now() - parseStartedAt;
        logger.info(`[PdfAudit] Buffer parsed successfully (${parseDurationMs}ms)`);
        onParseComplete?.(parseDurationMs);

        // Write temp file for veraPDF/pdfa11y if either binary is available.
        // Both are CLI tools that require a real file path on disk.
        let tempDir: string | null = null;
        if (veraPdfService.isAvailable() || pdfa11yService.isAvailable()) {
          tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ninja-pdf-validator-'));
          const tempFilePath = path.join(tempDir, `${jobId}.pdf`);
          await fs.writeFile(tempFilePath, buffer);
          parseResult.filePath = tempFilePath;
          logger.info(`[PdfAudit] Wrote temp file for veraPDF/pdfa11y: ${tempFilePath}`);
        }

        // Validate
        logger.info(`[PdfAudit] Validating with ${scanLevel} scan level...`);
        // peekHeadingPlan, never getHeadingPlan: an audit pass must not take
        // on a full parse-and-build's cost just to feed
        // PdfHeadingPlanPlausibilityValidator -- see that validator's own
        // header comment. peekHeadingPlan already catches internally and
        // never rejects, so no .catch() needed here.
        const headingPlan = await peekHeadingPlan(stateJobId);
        // Database reads only, never throws (empty on any failure).
        const figureAltContext = await loadFigureAltContext(stateJobId);
        const validation = await this.validate(parseResult, scanLevel, customValidators, wrappedOnValidatorComplete, wrappedOnAltTextImageProgress, wrappedOnContrastPageProgress, altTextDetectOnly, headingPlan, figureAltContext);
        logger.info(`[PdfAudit] Validation complete`);

        // Generate report
        logger.info(`[PdfAudit] Generating report...`);
        const r = await this.generateReport(validation, jobId, fileName, parseResult);
        logger.info(`[PdfAudit] Audit complete - Score: ${r.score}, Issues: ${r.issues.length}`);
        return { report: r, parseResult, tempDir };
      });
      parsed = parseResult;
      externalValidatorTempDir = tempDir;

      return report;
    } catch (error) {
      logger.error(`[PdfAudit] Audit failed for ${fileName}:`, error);
      throw error;
    } finally {
      // Cleanup parsedPdf handle after validation
      if (parsed?.parsedPdf) {
        try {
          await pdfParserService.close(parsed.parsedPdf);
          logger.info('[PdfAudit] Closed parsedPdf handle');
        } catch (closeError) {
          logger.warn('[PdfAudit] Failed to close parsedPdf handle:', closeError);
        }
      }
      // Cleanup veraPDF/pdfa11y temp directory
      if (externalValidatorTempDir) {
        await fs.rm(externalValidatorTempDir, { recursive: true, force: true }).catch((e) => {
          logger.warn(`[PdfAudit] Failed to remove veraPDF/pdfa11y temp dir: ${e instanceof Error ? e.message : String(e)}`);
        });
      }
    }
  }

  /** Bounds `work` to a MAX GAP of pdfConfig.auditTimeoutMs between progress
   *  events, not a fixed total duration -- so a hung parser/validator (real
   *  incident: a parse that logged its start and then nothing, ever, for
   *  ~24h) still fails fast instead of permanently wedging whatever slot
   *  (BullMQ worker concurrency, a PDF batch item's weighted budget unit)
   *  is waiting on it, WITHOUT also killing a legitimately slow-but-working
   *  audit on a huge document (real incident, 2026-10-19: X4.pdf's
   *  5934-image Alt Text pass needs ~53 minutes of real Gemini latency with
   *  nothing broken -- the OLD fixed-duration version of this timeout had
   *  no way to tell that apart from a genuine hang, even though
   *  pdf-alttext.validator.ts already reports progress every 30s). `work`
   *  receives a `resetTimeout` callback -- the caller is responsible for
   *  calling it from every progress callback it already has (see
   *  runAuditFromBuffer below). `work` itself is NOT cancelled on timeout --
   *  Node has no general way to abort an arbitrary in-flight async chain --
   *  this only stops THIS caller from waiting on it forever. */
  private async withAuditTimeout<T>(fileName: string, work: (resetTimeout: () => void) => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    let rejectTimeout: (err: Error) => void;
    const scheduleTimeout = () => {
      timer = setTimeout(() => {
        rejectTimeout(new Error(
          `[PdfAudit] Audit for ${fileName} had no progress for ${pdfConfig.auditTimeoutMs}ms -- the parser or a validator likely hung`
        ));
      }, pdfConfig.auditTimeoutMs);
    };
    const timeout = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
      scheduleTimeout();
    });
    const resetTimeout = () => {
      clearTimeout(timer);
      scheduleTimeout();
    };
    try {
      return await Promise.race([work(resetTimeout), timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }
}

export const pdfAuditService = new PdfAuditService();
