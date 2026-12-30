/**
 * PDF Alt Text Validator
 *
 * Validates alternative text for images and figures in PDF documents.
 * Checks alt text presence, quality, and appropriateness using AI analysis.
 *
 * Maps issues to WCAG 1.1.1 and Matterhorn Protocol checkpoints.
 */

import { z } from 'zod';
import { SchemaType, Schema } from '@google/generative-ai';
import { AuditIssue, IssueTriage } from '../../audit/base-audit.service';
import { imageExtractorService, ImageInfo } from '../image-extractor.service';
import { pdfParserService, ParsedPDF } from '../pdf-parser.service';
import { geminiService } from '../../ai/gemini.service';
import { GeminiBlockedResponseError } from '../../ai/gemini-errors';
import { logger } from '../../../lib/logger';
import { pdfConfig } from '../../../config/pdf.config';
import { DIAGRAM_OR_CHART_TYPES } from '../image-type-classifier';
import { ALT_TEXT_MIN_LENGTH, SHORT_ALT_MAX_LENGTH, LONG_DESCRIPTION_MAX_LENGTH, maxAltLength } from '../alt-text-length-rules';
import {
  EMPTY_FIGURE_ALT_CONTEXT,
  LONG_DESCRIPTION_MISSING_CODE,
  LONG_DESCRIPTION_MISSING_SUGGESTION,
  LONG_DESCRIPTION_DRAFT_WAITING_SUGGESTION,
  LONG_DESCRIPTION_NEEDED_CODE,
  LONG_DESCRIPTION_NEEDED_SUGGESTION,
  longDescriptionDraftedFor,
  longDescriptionMissing,
  longDescriptionStillNeeded,
  ALT_TEXT_REVIEW_PENDING_CODE,
  ALT_TEXT_REVIEW_PENDING_SUGGESTION,
  reviewPendingFor,
  type FigureAltContext,
} from '../figure-image-classification-store';

// Gemini-side schema (forces valid JSON matching this shape — no markdown
// fences, no preamble, no truncated-before-closing-brace responses) plus a
// Zod schema to validate what comes back. Two layers: the model is
// constrained at generation time, and the response is still verified on
// receipt rather than trusted blindly.
const ASSESS_ALT_TEXT_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    matchesContent: { type: SchemaType.BOOLEAN },
    suggestedAltText: { type: SchemaType.STRING },
    figureKind: { type: SchemaType.STRING, format: 'enum', enum: ['diagram', 'chart', 'photo', 'other'] },
  },
  required: ['matchesContent', 'suggestedAltText'],
};
const AssessAltTextResult = z.object({
  matchesContent: z.boolean(),
  suggestedAltText: z.string(),
  // Optional: an answer without it is still a verdict, and is read as "other".
  figureKind: z.string().optional(),
});

/** A figure whose alt text is judged as a summary (or as its long description), not as a full description. */
interface ComplexFigureKind {
  /** The stored classification type ("diagram", "bar-chart", ...), "multi-panel figure", or "figure". */
  type: string;
  /** The alt text is one of the job's stored long descriptions. */
  isLongDescription: boolean;
}

/**
 * Added to the accuracy prompt for a complex figure. A dense diagram's
 * correct short alt names what the figure is and its main point; it cannot
 * list every label, value or step, and judged as a full description it was
 * marked inaccurate (and replaced) although it was right.
 */
function complexFigureVerdictNote(kind: ComplexFigureKind): string {
  const subject = `This image is a ${kind.type.replace(/-/g, ' ')}.`;
  if (kind.isLongDescription) {
    return `${subject} The alt text is its long description: judge whether what it says is correct for the image. ` +
      'It does not have to mention every detail.\n';
  }
  return `${subject} Its alt text is a short summary: the full detail belongs in a separate long description, ` +
    'so the alt text is not expected to list every label, value, step or panel. Answer yes when it correctly ' +
    'identifies what the figure is and its main subject or point, and says nothing the image contradicts. ' +
    'Answer no only when it names the wrong kind of figure or subject, or states something the image contradicts.\n';
}

const CLASSIFY_IMAGE_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    isDecorative: { type: SchemaType.BOOLEAN },
    altText: { type: SchemaType.STRING },
    confidence: { type: SchemaType.NUMBER },
  },
  required: ['isDecorative', 'altText', 'confidence'],
};
const ClassifyImageResult = z.object({
  isDecorative: z.boolean(),
  altText: z.string(),
  confidence: z.number(),
});

// QC finding (2026-12-13): a multi-panel figure's group alt is never
// decorative by definition (it only exists because multi-panel-figure-grouping.ts
// already required a real shared /Caption naming it), so no isDecorative
// field here, unlike CLASSIFY_IMAGE_SCHEMA above.
const GROUP_ALT_TEXT_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    altText: { type: SchemaType.STRING },
    confidence: { type: SchemaType.NUMBER },
  },
  required: ['altText', 'confidence'],
};
const GroupAltTextResult = z.object({
  altText: z.string(),
  confidence: z.number(),
});

/**
 * Alt text quality assessment result
 */
interface AltTextQualityAssessment {
  isDescriptive: boolean;
  hasGenericText: boolean;
  hasRedundantPrefix: boolean;
  isAppropriateLength: boolean;
  matchesContent?: boolean;
  suggestedAltText?: string;
  /** The AI verdict's kind of figure ("diagram", "chart", "photo", "other"), when it ran. */
  figureKind?: string;
  issues: string[];
}

/**
 * Validation result for alt text checks
 */
export interface AltTextValidationResult {
  issues: AuditIssue[];
  summary: {
    critical: number;
    serious: number;
    moderate: number;
    minor: number;
    total: number;
  };
  metadata: {
    totalImages: number;
    imagesWithAltText: number;
    imagesWithoutAltText: number;
    decorativeImages: number;
    imagesWithQualityIssues: number;
  };
}

/**
 * PDF Alt Text Validator Service
 *
 * Validates alternative text for images and figures in PDF documents
 * following WCAG 1.1.1 and Matterhorn Protocol standards.
 */
// Exported so the ALT-TEXT-REDUNDANT-PREFIX fixer (ai-analysis.service.ts's
// own dispatch, pdfModifierService.setAltText as the apply target) strips
// the SAME literal prefixes this validator flags, rather than risking drift
// between two independently-maintained copies -- same convention pdf-
// bookmark.validator.ts's own exported GENERIC_TITLE_RE already uses for
// its sibling fixer.
export const REDUNDANT_ALT_TEXT_PREFIXES = [
  'image of',
  'picture of',
  'photo of',
  'graphic of',
  'figure of',
  'illustration of',
  'screenshot of',
];

// The shared "too short" threshold (alt-text-length-rules.ts), kept under
// this name for the callers that already import it from here.
export const MIN_ALT_TEXT_LENGTH = ALT_TEXT_MIN_LENGTH;

// Certification finding F-22 follow-up: this note, and the manual triage it
// goes with, applies to EVERY alt-text issue code an image with
// writeTargetUnresolved can raise (MATTERHORN-13-001, MATTERHORN-13-004,
// ALT-TEXT-QUALITY, ALT-TEXT-REDUNDANT-PREFIX) -- not just the no-alt-text
// case. All four are applied through the same shared setAltText write path,
// which falls back to a positional guess among the page's Figures when its
// own exact MCID match fails (the same gap this image's Figure was only
// found at all via a fallback). Approving any one of them risks writing
// into the wrong Figure on a page with more than one.
const TOO_LONG_FOR_SHORT_ALT = `too long (over ${SHORT_ALT_MAX_LENGTH} characters)`;
const TOO_LONG_FOR_LONG_DESCRIPTION = `too long even for a long description (over ${LONG_DESCRIPTION_MAX_LENGTH} characters)`;
/** The ALT-TEXT-QUALITY problems that are about length alone: nothing in the alt was found wrong. */
export const ALT_TEXT_LENGTH_PROBLEMS: ReadonlySet<string> = new Set([TOO_LONG_FOR_SHORT_ALT, TOO_LONG_FOR_LONG_DESCRIPTION]);

const WRITE_TARGET_UNRESOLVED_NOTE =
  'This image\'s owning Figure could only be located by a fallback check -- automated remediation cannot currently target it, so this must be fixed manually in the authoring tool.';

class PDFAltTextValidator {
  private issueCounter = 0;
  private readonly GENERIC_ALT_TEXT = [
    'image',
    'photo',
    'picture',
    'graphic',
    'figure',
    'img',
    'icon',
    'logo',
  ];
  private readonly REDUNDANT_PREFIXES = REDUNDANT_ALT_TEXT_PREFIXES;
  private readonly MIN_ALT_TEXT_LENGTH = ALT_TEXT_MIN_LENGTH;

  /**
   * Validate PDF alt text from file path
   *
   * @param filePath - Path to PDF file
   * @param useAI - Whether to use AI for quality assessment (default: true)
   * @returns Validation result with issues
   */
  async validateFromFile(filePath: string, useAI: boolean = true): Promise<AltTextValidationResult> {
    logger.info(`[PDFAltTextValidator] Starting validation for ${filePath}`);

    const parsedPdf = await pdfParserService.parse(filePath);

    try {
      return await this.validate(parsedPdf, useAI);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  }

  /**
   * Validate PDF alt text from parsed PDF
   *
   * @param parsedPdf - Parsed PDF document
   * @param useAI - Whether to use AI for quality assessment
   * @param onProgress - Called at most once every 30s (plus once on the final
   *   image) as images are validated. Real incident (2026-09-25): a
   *   529-page/3843-image document ran this loop for 20+ minutes with zero
   *   intervening signal to the caller -- the only progress report is
   *   per-VALIDATOR (before this loop starts and after it fully finishes),
   *   never per-image within it. A new stale-job watchdog that fails
   *   anything with no DB update for 20+ minutes (see
   *   src/workers/index.ts's cleanupStalePdfJobs) then killed the job as
   *   "orphaned" even though it was still genuinely working. This callback
   *   lets the caller touch Job.updatedAt periodically during a long
   *   image-heavy run, independent of that run's own AI-call latency.
   * @returns Validation result with issues
   */
  async validate(
    parsedPdf: ParsedPDF,
    useAI: boolean = true,
    onProgress?: (completed: number, total: number) => void | Promise<void>,
    // CodeRabbit finding on PR #992, confirmed real: re-audit originally
    // passed useAI=false wholesale to stop drafting redundant AI alt-text
    // suggestions, but useAI ALSO gates assessAltTextQuality's AI-based
    // match check below (validateImage, "Use AI to verify alt text
    // matches image content") -- that is genuine DETECTION (is the alt
    // text round 1 just applied actually correct?), not drafting, and
    // disabling it would have let compareAuditResults mark a still-wrong
    // ALT-TEXT-QUALITY issue as resolved. This flag ONLY suppresses
    // classifyAndGenerateAltText (drafting a brand-new suggestion for an
    // image that still has no alt text at all -- nothing exists yet to
    // verify, so nothing is lost by skipping that call). Quality
    // verification for images that DO have alt text always runs as long
    // as the outer useAI is true, regardless of this flag.
    draftSuggestionsForMissingAltText: boolean = true,
    // What Ninja already knows about the job's figures (stored image-type
    // classifications, long descriptions), read from the database by the
    // caller. The audit makes no AI call of its own to classify a figure:
    // with nothing stored, the normal length rule applies.
    figureAltContext: FigureAltContext = EMPTY_FIGURE_ALT_CONTEXT
  ): Promise<AltTextValidationResult> {
    this.issueCounter = 0;
    const issues: AuditIssue[] = [];

    logger.info('[PDFAltTextValidator] Extracting images from PDF...');

    // Extract all images from the PDF
    const documentImages = await imageExtractorService.extractImages(parsedPdf, {
      includeBase64: useAI, // Only include base64 if we're doing AI analysis
      maxImageSize: 1024,
      minWidth: 10,
      minHeight: 10,
    });

    logger.info(`[PDFAltTextValidator] Found ${documentImages.totalImages} images`);

    // Build page-dimension lookup (width/height at scale=1 in PDF points)
    const pageDims = new Map(
      parsedPdf.structure.pages.map(p => [p.pageNumber, { width: p.width, height: p.height }])
    );

    // Validate each image. Flattened up front (instead of the nested
    // pages/images loop) so a pool of workers can pull from one shared
    // queue -- see the concurrency comment below for why this isn't a
    // plain sequential loop any more.
    //
    // Images sharing a non-null figureGroupKey (see ImageInfo's own doc
    // comment) resolve to the SAME real /Figure struct element -- the SAME
    // Alt/ActualText in the PDF, not independent per-image values. Only the
    // FIRST image in each such group gets its own entry here; later images
    // in the same group are merged into it (their ids collected into
    // groupImageIds) rather than queued as their own independent image.
    // Without this, a shared Figure with N images would run N redundant
    // AI-vision calls against N different crops, raise N issues all
    // describing "the same" alt text, and applying more than one of their
    // suggestions would silently clobber the shared /Alt (setAltText
    // resolves every one of those N ids to the identical dict -- last
    // write wins). Confirmed real and live on T3: 18
    // Figures shared by 2-40 images each, including one group where an
    // unrelated stock photo was swept into the same span as a genuine
    // anatomy diagram, producing an AI "quality improvement" suggestion
    // that accurately described the stock photo while being presented as a
    // fix for the whole shared Figure's alt text.
    const allImages: Array<{ image: ImageInfo; pageSize: { width: number; height: number }; groupImageIds: string[]; groupImages: ImageInfo[]; pageImageOrdinal: number }> = [];
    const groupEntryIndexByKey = new Map<string, number>();
    for (const pageImages of documentImages.pages) {
      // 1-based position of this image among every image reported on THIS
      // page, in document order -- NOT image.index (the occurrence ordinal
      // of a single xObjectName's own repeated invocations; see ImageInfo's
      // own doc comment). A page with three DIFFERENT-named images (Im0,
      // Im1, Im2) gives each image.index === 0 (first/only invocation of
      // its own name), which made every one of them report "Image 1" in
      // the issue location -- confirmed real (certification finding F-22):
      // three distinct images on one page all citing the same wrong
      // location. This counter instead reflects their real, distinct
      // positions (1, 2, 3) regardless of how many names are involved.
      let pageImageOrdinal = 0;
      for (const image of pageImages.images) {
        pageImageOrdinal++;
        const pageSize = pageDims.get(image.pageNumber) ?? { width: 0, height: 0 };
        if (image.figureGroupKey != null) {
          const groupKey = `${image.pageNumber}:${image.figureGroupKey}`;
          const existingIndex = groupEntryIndexByKey.get(groupKey);
          if (existingIndex !== undefined) {
            allImages[existingIndex].groupImageIds.push(image.id);
            allImages[existingIndex].groupImages.push(image);
            continue;
          }
          groupEntryIndexByKey.set(groupKey, allImages.length);
        }
        allImages.push({ image, pageSize, groupImageIds: [image.id], groupImages: [image], pageImageOrdinal });
      }
    }

    const totalImages = documentImages.totalImages;
    let imagesCompleted = 0;
    // Fired once immediately, before the loop -- separately from the
    // throttled per-image calls below. Records the real total image count
    // for this document even if the run never completes a single image
    // (crashes, times out, or -- historically -- gets falsely orphaned by
    // the stale-job watchdog). Without this, a job that dies here leaves NO
    // record of how many images the document had, losing a real data point
    // for later audit-time estimation work.
    if (onProgress) await onProgress(0, totalImages);
    // Time-based, not count-based: per-image latency varies a lot (a
    // MAX_TOKENS retry alone can take ~30-60s), so a fixed image-count
    // throttle could still leave a multi-minute gap. A 30s wall-clock cap
    // comfortably beats the 20-minute watchdog above regardless of how slow
    // (or fast) any individual image turns out to be.
    const PROGRESS_THROTTLE_MS = 30_000;
    let lastProgressAt = Date.now();
    // Serializes onProgress calls across concurrent workers -- the
    // caller's callback does a read-modify-write of Job.input (see
    // PR #621), so two workers finishing close together must never await
    // it at the same time, only ever one after another.
    let progressChain: Promise<void> = Promise.resolve();
    const maybeReportProgress = (): void => {
      if (!onProgress) return;
      const isLast = imagesCompleted === totalImages;
      if (isLast || Date.now() - lastProgressAt >= PROGRESS_THROTTLE_MS) {
        lastProgressAt = Date.now();
        const completedSnapshot = imagesCompleted;
        progressChain = progressChain.then(() => onProgress(completedSnapshot, totalImages));
      }
    };

    // Real incident (2026-10-17): this used to be a single-file-at-a-time
    // sequential loop -- 506 images (X1.pdf) or 5934 images
    // (X4.pdf), one Gemini vision call awaited at a time. That looked
    // identical to a hang (total log silence, no errors to retry) but was
    // really just real per-image latency adding up past the 15-minute
    // audit budget with nothing actually broken. A small worker pool pulls
    // from the same flattened queue instead, cutting wall-clock time by
    // roughly altTextConcurrency's factor. resultsByIndex keeps issues in
    // document order regardless of which worker finishes which image first.
    const resultsByIndex: AuditIssue[][] = new Array(allImages.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const i = nextIndex++;
        if (i >= allImages.length) return;
        const { image, pageSize, groupImageIds, groupImages, pageImageOrdinal } = allImages[i];
        resultsByIndex[i] = await this.validateImage(image, useAI, pageSize, groupImageIds, draftSuggestionsForMissingAltText, pageImageOrdinal, groupImages, figureAltContext);
        // +groupImageIds.length, not +1 -- a merged shared-Figure entry is
        // one work unit but covers several real images, and totalImages
        // above is the real per-image count (documentImages.totalImages),
        // not the deduplicated work-unit count. Incrementing by 1 here
        // would make imagesCompleted permanently undershoot totalImages
        // whenever any group was merged, so the isLast flush above would
        // never fire and the reported percentage would stall below 100%.
        imagesCompleted += groupImageIds.length;
        maybeReportProgress();
      }
    };
    const workerCount = Math.max(1, Math.min(pdfConfig.altTextConcurrency, allImages.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    // Make sure every queued progress write has actually landed before this
    // method returns -- onValidatorComplete does its own read-modify-write
    // of Job.input right after, and it must never race a still-in-flight
    // progress write from this loop.
    await progressChain;

    for (const imageIssues of resultsByIndex) {
      issues.push(...imageIssues);
    }

    // Calculate summary
    const summary = this.calculateSummary(issues);

    const metadata = {
      totalImages: documentImages.totalImages,
      imagesWithAltText: documentImages.imagesWithAltText,
      imagesWithoutAltText: documentImages.imagesWithoutAltText,
      decorativeImages: documentImages.decorativeImages,
      imagesWithQualityIssues: issues.filter(i =>
        i.code === 'MATTERHORN-13-004' ||
        i.code === 'ALT-TEXT-QUALITY'
      ).length,
    };

    logger.info(`[PDFAltTextValidator] Validation complete - ${issues.length} issues found`);

    return {
      issues,
      summary,
      metadata,
    };
  }

  /**
   * Validate a single image for alt text
   *
   * @param image - Image information (the representative of its group, when shared)
   * @param useAI - Whether to use AI for quality assessment
   * @param groupImageIds - Every image id resolving to the same /Figure as
   * `image` (including `image.id` itself); length 1 when unshared. See
   * ImageInfo's own figureGroupKey doc comment and the allImages
   * construction above for why a shared group is collapsed to one call.
   * @param pageImageOrdinal - This image's real 1-based position among every
   * image on its page (document order) -- used for the issue's reported
   * location. Deliberately NOT image.index + 1 (see allImages' own doc
   * comment on pageImageOrdinal for the real, confirmed "every image says
   * Image 1" bug this replaces).
   * @param groupImages - Every ImageInfo in the group (including `image`
   * itself), same membership as groupImageIds but the full objects -- a
   * multi-panel group (ImageInfo.multiPanelGroup set) needs every member's
   * own base64 to draft one alt text that actually sees every panel, not
   * just the representative's own crop.
   * @returns Array of issues for this image (and implicitly, its whole group)
   */
  private async validateImage(
    image: ImageInfo,
    useAI: boolean,
    pageSize: { width: number; height: number },
    groupImageIds: string[] = [image.id],
    draftSuggestionsForMissingAltText: boolean = true,
    pageImageOrdinal: number = image.index + 1,
    groupImages: ImageInfo[] = [image],
    figureAltContext: FigureAltContext = EMPTY_FIGURE_ALT_CONTEXT
  ): Promise<AuditIssue[]> {
    const issues: AuditIssue[] = [];

    // Skip decorative images marked as artifacts
    if (image.isDecorative) {
      return issues;
    }

    // An explicitly empty /Alt ("") is the PDF/UA-compliant way to mark an image as
    // decorative without a full Artifact structural conversion — distinct from no /Alt
    // entry at all (image.altText === undefined). Treat it as already resolved, the
    // same as isDecorative above, rather than re-flagging it as missing alt text.
    if (image.altText === '') {
      return issues;
    }

    // A shared Figure's alt text describes the group as a whole -- no
    // single image's crop can stand in for "does this accurately describe
    // the image" (confirmed real on T3: one shared
    // Figure's AI-vision check against one specific crop correctly
    // described an unrelated stock photo that had been swept into the same
    // marked-content span as the real anatomy diagram, which would have
    // read as a "fix" for the whole group's shared alt text). AI-vision
    // calls below are gated on `!isShared`; the deterministic text-only
    // checks (generic text, redundant prefix, length) still run normally,
    // since those only read `image.altText`, identical across the group.
    const isShared = groupImageIds.length > 1;
    const otherGroupIds = groupImageIds.filter(id => id !== image.id);
    const sharedNote = isShared
      ? ` (this Figure's alt text is shared with ${otherGroupIds.length} other image placement(s) on this page: ${otherGroupIds.join(', ')} -- fixing or reviewing this one issue covers the whole group)`
      : '';

    // An alt-text item for this figure was held for a person, who has not
    // decided it yet: open whatever else is found, with or without alt text
    // (a held draft is often not applied). Guidance only. A multi-panel
    // group is validated once, as this image, but its held item opened a
    // review on every panel: any panel still undecided keeps it open.
    if (reviewPendingFor(figureAltContext, [image.id, image.figureElementId, ...groupImageIds, ...groupImages.map((g) => g.figureElementId)])) {
      issues.push(this.createIssue({
        source: 'pdf-alttext',
        severity: 'minor',
        code: ALT_TEXT_REVIEW_PENDING_CODE,
        message: `An alt-text item for the Figure on page ${image.pageNumber} is waiting for a review decision${sharedNote}`,
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion: ALT_TEXT_REVIEW_PENDING_SUGGESTION,
        category: 'alt-text',
        element: image.id,
        pageNumber: image.pageNumber,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      }));
    }

    // Check if image has alt text
    if (!image.altText) {
      let suggestion: string;
      let triage: IssueTriage | undefined;

      // This image's Figure was only found via image-extractor.service.ts's
      // own corrected-tokenizer fallback (see ImageInfo.writeTargetUnresolved's
      // own doc comment) -- pdfModifierService.resolveFigureForImage, and
      // therefore setAltText's write path, cannot resolve it. Drafting an
      // AI suggestion here would be a false promise: approving it later
      // would fail silently, since setAltText has no way to find this
      // image's Figure to write into. Flag this explicitly as manual
      // instead of attempting to draft anything.
      if (image.writeTargetUnresolved) {
        triage = this.writeTargetUnresolvedTriage();
        suggestion = `Add descriptive alternative text to the image. Alt text should convey the same information as the image. ${WRITE_TARGET_UNRESOLVED_NOTE}`;
      } else if (useAI && draftSuggestionsForMissingAltText && image.base64 && !isShared) {
        const classified = await this.classifyAndGenerateAltText(image);
        if (classified.blocked) {
          // Content flagged by Gemini's safety filter -- no classification
          // or draft text exists at all, so present this honestly as a
          // manual-review item rather than the misleading
          // "AI-generated alt text: \"\"" the generic fallback would produce.
          triage = {
            disposition: 'manual',
            method: 'vision',
            confidence: 0,
          };
          suggestion = 'AI could not generate alt text for this image — content was flagged by an automated safety filter. Manual review required.';
        } else {
          triage = {
            disposition: classified.isDecorative ? 'auto-resolved' : 'ai-drafted',
            method: 'vision',
            confidence: classified.confidence,
            autoFix: {
              description: classified.isDecorative
                ? 'Image appears decorative — mark alt="" to suppress screen reader announcement'
                : 'AI-generated alt text — review and approve before applying',
              value: classified.isDecorative ? '' : classified.altText,
              requiresApproval: !classified.isDecorative,
            },
          };
          suggestion = classified.isDecorative
            ? 'Image appears decorative — set alt="" in the authoring tool'
            : `AI-generated alt text: "${classified.altText}"`;
        }
      } else if (useAI && draftSuggestionsForMissingAltText && isShared && image.multiPanelGroup) {
        // A real detected multi-panel group (multi-panel-figure-grouping.ts
        // already required a shared /Caption as its own safety gate --
        // see that module's doc comment) -- unlike the generic isShared
        // branch below, there IS something to draft here: one call that
        // sees every panel at once, naming each by its own printed label
        // where multi-panel-figure-grouping.ts found one.
        const classified = await this.classifyAndGenerateGroupAltText(groupImages);
        if (classified.blocked) {
          triage = {
            disposition: 'manual',
            method: 'vision',
            confidence: 0,
          };
          suggestion = `AI could not generate alt text for this multi-panel figure${sharedNote} — content was flagged by an automated safety filter. Manual review required.`;
        } else if (!classified.altText) {
          suggestion = `Add descriptive alternative text to the image. Alt text should convey the same information as the image.${sharedNote} AI could not draft this automatically.`;
        } else {
          triage = {
            disposition: 'ai-drafted',
            method: 'vision',
            confidence: classified.confidence,
            autoFix: {
              description: 'AI-generated alt text covering every panel of this multi-panel figure by its own printed label — review and approve before applying',
              value: classified.altText,
              requiresApproval: true,
            },
          };
          suggestion = `AI-generated alt text for this whole figure, covering all ${groupImageIds.length} panels${sharedNote}: "${classified.altText}"`;
        }
      } else if (isShared) {
        suggestion = `Add descriptive alternative text to the image. Alt text should convey the same information as the image.${sharedNote} AI could not draft this automatically -- no single image placement can represent the whole group.`;
      } else {
        suggestion = 'Add descriptive alternative text to the image. Alt text should convey the same information as the image.';
      }

      const issue = this.createIssue({
        source: 'pdf-alttext',
        severity: 'critical',
        code: 'MATTERHORN-13-001',
        message: `Image on page ${image.pageNumber} has no alternative text${sharedNote}`,
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion,
        category: 'alt-text',
        element: image.id,
        pageNumber: image.pageNumber,
        matterhornCheckpoint: '13-001',
        matterhornHow: 'M',
        triage,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      });
      logger.debug(`[DEBUG] Created issue with pageNumber: ${issue.pageNumber} for image on page ${image.pageNumber}`);
      issues.push(issue);
      return issues;
    }

    // A short alt was applied without the long description this figure
    // needs (figure-image-classification-store.ts): kept open for review
    // until /Alt holds one of the job's stored long descriptions.
    if (longDescriptionStillNeeded(figureAltContext, [image.id, image.figureElementId], image.altText)) {
      issues.push(this.createIssue({
        source: 'pdf-alttext',
        severity: 'minor',
        code: LONG_DESCRIPTION_NEEDED_CODE,
        message: `Long description still needed for the Figure on page ${image.pageNumber}${sharedNote}`,
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion: LONG_DESCRIPTION_NEEDED_SUGGESTION,
        category: 'alt-text',
        element: image.id,
        context: `Current alt text: "${image.altText}"${sharedNote}`,
        pageNumber: image.pageNumber,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      }));
    }

    // Assess alt text quality. useAI gated on !isShared -- see this
    // method's own isShared doc comment above. Also gated on
    // !writeTargetUnresolved -- an AI-drafted replacement would only be
    // discarded below in favor of WRITE_TARGET_UNRESOLVED_NOTE anyway, so
    // skip the call rather than spend it for nothing.
    // A detected multi-panel group is the exception to the !isShared gate:
    // its shared alt describes the group, and one call that sees every
    // panel can judge it (#1092: judged one panel at a time, a correct
    // group alt reads as wrong for that panel).
    const groupVerdict = isShared && !!image.multiPanelGroup && groupImages.length > 1;
    const quality = await this.assessAltTextQuality(
      image,
      useAI && (!isShared || groupVerdict) && !image.writeTargetUnresolved,
      figureAltContext,
      groupVerdict ? groupImages : [image]
    );

    // See WRITE_TARGET_UNRESOLVED_NOTE's own comment: applies to every code
    // below, not just the no-alt-text case above, since all of them write
    // through the same setAltText path.
    const writeTargetTriage = image.writeTargetUnresolved ? this.writeTargetUnresolvedTriage() : undefined;

    // Check for generic alt text (serious issue)
    if (quality.hasGenericText) {
      issues.push(this.createIssue({
        source: 'pdf-alttext',
        severity: 'serious',
        code: 'MATTERHORN-13-004',
        message: `Image on page ${image.pageNumber} has generic alt text: "${image.altText}"${sharedNote}`,
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion: image.writeTargetUnresolved
          ? `Replace generic alt text with a meaningful description of the image content. ${WRITE_TARGET_UNRESOLVED_NOTE}`
          : quality.suggestedAltText || 'Replace generic alt text with a meaningful description of the image content.',
        category: 'alt-text',
        element: image.id,
        context: `Current alt text: "${image.altText}"${sharedNote}`,
        pageNumber: image.pageNumber,
        matterhornCheckpoint: '13-004',
        matterhornHow: 'M',
        triage: writeTargetTriage,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      }));
    }

    // Check for quality issues (moderate severity)
    if (quality.issues.length > 0 && !quality.hasGenericText) {
      const issueDescription = quality.issues.join('; ');

      issues.push(this.createIssue({
        source: 'pdf-alttext',
        severity: 'moderate',
        code: 'ALT-TEXT-QUALITY',
        message: `Image on page ${image.pageNumber} has alt text quality issues: ${issueDescription}${sharedNote}`,
        altTextProblems: [...quality.issues],
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion: image.writeTargetUnresolved
          ? `${this.getQualityImprovementSuggestion(quality)} ${WRITE_TARGET_UNRESOLVED_NOTE}`
          : quality.suggestedAltText || this.getQualityImprovementSuggestion(quality),
        category: 'alt-text',
        element: image.id,
        context: `Current alt text: "${image.altText}"${sharedNote}`,
        pageNumber: image.pageNumber,
        triage: writeTargetTriage,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      }));
    }

    // The verdict accepted this alt as the short alt of a diagram or chart
    // whose /Alt holds no long description: open until one is accepted into
    // /Alt (or the issue is marked reviewed). The draft-only step drafts one
    // for the Figures panel and never replaces /Alt; a stored draft only
    // changes the message. A multi-panel group's long description is the
    // group's, not one panel's, so panels are left out.
    const figureIds = [image.id, image.figureElementId];
    if (
      quality.matchesContent === true &&
      quality.issues.length === 0 &&
      !image.multiPanelGroup &&
      longDescriptionMissing(figureAltContext, figureIds, image.altText, quality.figureKind)
    ) {
      const drafted = longDescriptionDraftedFor(figureAltContext, figureIds);
      issues.push(this.createIssue({
        source: 'pdf-alttext',
        severity: 'minor',
        code: LONG_DESCRIPTION_MISSING_CODE,
        message: drafted
          ? `The Figure on page ${image.pageNumber} has no long description; a drafted long description is waiting in the Figures panel${sharedNote}`
          : `The Figure on page ${image.pageNumber} has no long description${sharedNote}`,
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion: drafted ? LONG_DESCRIPTION_DRAFT_WAITING_SUGGESTION : LONG_DESCRIPTION_MISSING_SUGGESTION,
        category: 'alt-text',
        element: image.id,
        context: `Current alt text: "${image.altText}"${sharedNote}`,
        pageNumber: image.pageNumber,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      }));
    }

    // Check for redundant prefix (minor issue)
    if (quality.hasRedundantPrefix && !quality.hasGenericText && quality.issues.length === 0) {
      issues.push(this.createIssue({
        source: 'pdf-alttext',
        severity: 'minor',
        code: 'ALT-TEXT-REDUNDANT-PREFIX',
        message: `Image on page ${image.pageNumber} has redundant prefix in alt text${sharedNote}`,
        wcagCriteria: ['1.1.1'],
        location: `Page ${image.pageNumber}, Image ${pageImageOrdinal}`,
        suggestion: image.writeTargetUnresolved
          ? `Remove the redundant prefix. Alt text: "${image.altText}" ${WRITE_TARGET_UNRESOLVED_NOTE}`
          : `Remove the redundant prefix. Alt text: "${image.altText}"`,
        category: 'alt-text',
        element: image.id,
        context: `Current alt text: "${image.altText}"${sharedNote}`,
        pageNumber: image.pageNumber,
        triage: writeTargetTriage,
        boundingBox: {
          x: image.position.x,
          y: image.position.y,
          width: image.position.width,
          height: image.position.height,
          pageWidth: pageSize.width,
          pageHeight: pageSize.height,
        },
      }));
    }

    return issues;
  }

  /**
   * Assess alt text quality
   *
   * @param image - Image information
   * @param useAI - Whether to use AI for assessment
   * @returns Quality assessment result
   */
  private async assessAltTextQuality(
    image: ImageInfo,
    useAI: boolean,
    figureAltContext: FigureAltContext = EMPTY_FIGURE_ALT_CONTEXT,
    /** More than one image: the panels of one multi-panel figure, judged together. */
    groupImages: ImageInfo[] = [image]
  ): Promise<AltTextQualityAssessment> {
    const altText = image.altText || '';
    const altTextLower = altText.toLowerCase().trim();
    const issues: string[] = [];

    // Check for generic text
    const hasGenericText = this.GENERIC_ALT_TEXT.some(generic =>
      altTextLower === generic || altTextLower === `${generic}.`
    );

    // Check for redundant prefix
    const hasRedundantPrefix = this.REDUNDANT_PREFIXES.some(prefix =>
      altTextLower.startsWith(prefix)
    );

    // Check length appropriateness: the short-alt limit, or the
    // long-description limit where one belongs (maxAltLengthFor).
    const maxLength = this.maxAltLengthFor(image, altText, figureAltContext);
    const isAppropriateLength =
      altText.length >= this.MIN_ALT_TEXT_LENGTH &&
      altText.length <= maxLength;

    if (altText.length < this.MIN_ALT_TEXT_LENGTH) {
      issues.push('too short');
    } else if (altText.length > maxLength) {
      issues.push(maxLength === LONG_DESCRIPTION_MAX_LENGTH ? TOO_LONG_FOR_LONG_DESCRIPTION : TOO_LONG_FOR_SHORT_ALT);
    }

    // Check if descriptive (not just generic)
    const isDescriptive = !hasGenericText && altText.length > this.MIN_ALT_TEXT_LENGTH;

    let matchesContent: boolean | undefined;
    let suggestedAltText: string | undefined;
    let figureKind: string | undefined;

    // Use AI to verify alt text matches image content
    if (useAI && image.base64 && !hasGenericText) {
      try {
        const aiAssessment = groupImages.length > 1
          ? await this.assessGroupAltTextWithAI(groupImages, altText, this.complexFigureKindFor(image, altText, figureAltContext))
          : await this.assessAltTextWithAI(image, this.complexFigureKindFor(image, altText, figureAltContext));
        matchesContent = aiAssessment.matchesContent;
        figureKind = aiAssessment.figureKind;

        if (!matchesContent || issues.length > 0) {
          suggestedAltText = aiAssessment.suggestedAltText;
        }

        if (!matchesContent) {
          issues.push('does not accurately describe image content');
        }
      } catch (error) {
        if (error instanceof GeminiBlockedResponseError) {
          // A durable, non-retryable signal (content flagged by Gemini's
          // safety filter) -- unlike a generic/transient failure, silently
          // continuing here would let an image whose alt text can never be
          // AI-verified pass through with no issue at all whenever the
          // existing alt text otherwise happens to pass the basic heuristic
          // checks above. Surface it as an explicit issue instead.
          logger.warn(`[PDFAltTextValidator] AI assessment blocked by safety filter for image ${image.id} (finishReason: ${error.finishReason})`);
          issues.push('AI could not verify this image — content was flagged by an automated safety filter');
          suggestedAltText = 'Manual review required: automated content verification was blocked for this image. Confirm the existing alt text accurately describes its content.';
        } else {
          logger.warn(`[PDFAltTextValidator] AI assessment failed for image ${image.id}:`, error);
          // Continue without AI assessment
        }
      }
    }

    return {
      isDescriptive,
      hasGenericText,
      hasRedundantPrefix,
      isAppropriateLength,
      matchesContent,
      suggestedAltText,
      figureKind,
      issues,
    };
  }

  /**
   * Assess alt text using AI (Gemini)
   *
   * @param image - Image with base64 data
   * @returns AI assessment result
   */
  private async assessAltTextWithAI(image: ImageInfo, complexFigure?: ComplexFigureKind): Promise<{
    matchesContent: boolean;
    suggestedAltText: string;
    figureKind?: string;
  }> {
    if (!image.base64) {
      throw new Error('Image base64 data required for AI assessment');
    }

    const prompt = `Analyze this image and evaluate the provided alternative text.

Current alt text: "${image.altText}"
${complexFigure ? complexFigureVerdictNote(complexFigure) : ''}
Tasks:
1. Determine if the alt text accurately describes the image content (yes/no)
2. Generate an improved alt text suggestion (max 125 characters) that:
   - Describes the essential information in the image
   - Does not start with "image of" or "picture of"
   - Is concise and clear
   - Focuses on what's important for understanding the content
3. Say what kind of figure it is: "diagram" (a flow, process, cycle, structure,
   map or labelled illustration), "chart" (a graph, plot or table shown as an
   image), "photo", or "other"

Respond with ONLY the raw JSON object below — no preamble, no explanation, no
markdown code fences. Your response must start with "{" and contain nothing else:
{
  "matchesContent": true or false,
  "suggestedAltText": "your suggestion here",
  "figureKind": "diagram", "chart", "photo" or "other"
}`;

    try {
      // responseSchema alone doesn't guarantee compliance — retry with a
      // correction prompt (same image re-attached) on a parse miss rather
      // than giving up after one attempt. maxOutputTokens raised 300 -> 600
      // -> 1000 (2026-09-25): 600 was still hitting finishReason:"MAX_TOKENS"
      // live on a real trial (3843-image document), truncating mid-string
      // the same way 300 did before it. Since maxOutputTokens is fixed per
      // call and reused unchanged on every retry attempt, a too-tight budget
      // makes retries just as likely to truncate as the first attempt — a
      // stronger-worded retry prompt alone can't fix a budget problem, so
      // this raises the ceiling itself rather than relying on retries to
      // work around it. Raised again 1000 -> 2048 (2026-10-13): still
      // truncating live (Williams_PDF trial, job 3YW_ih7LyBAy7pfzZuMdx) even
      // on tiny ~100-char responses, exhausting all 3 parse-retry attempts.
      // 2048 is the value ai-analysis.service.ts's own MAX_TOKENS fix chain
      // (PRs #562/#564/#565/#566) converged on for this same model +
      // short-structured-JSON-plus-image shape — this file was a separate
      // class never swept into that cleanup, so it was still stuck on an
      // earlier, smaller value from before that budget was settled.
      const { data } = await geminiService.analyzeImageWithSchema(
        image.base64,
        image.mimeType,
        prompt,
        AssessAltTextResult,
        { model: 'flash', temperature: 0.3, maxOutputTokens: 2048, responseSchema: ASSESS_ALT_TEXT_SCHEMA },
        { maxRetries: 2 }
      );
      return { matchesContent: data.matchesContent, suggestedAltText: data.suggestedAltText, figureKind: data.figureKind };
    } catch (error) {
      logger.error('[PDFAltTextValidator] Failed to parse AI assessment response:', error);
      throw error;
    }
  }

  /**
   * Classify image as decorative or content, and generate alt text if content.
   * Used for MATTERHORN-13-001 (missing alt text) triage annotation.
   */
  private async classifyAndGenerateAltText(image: ImageInfo): Promise<{
    isDecorative: boolean;
    altText: string;
    confidence: number;
    /** True when Gemini's safety filter blocked this request -- distinguishes
     * a durable "AI cannot process this image" outcome from the generic
     * fallback below, which the caller renders as a legitimate manual-review
     * signal instead of a fake auto-drafted result. */
    blocked?: boolean;
  }> {
    const prompt = `Analyze this image from a PDF document.

Tasks:
1. Is this image decorative? (ornamental borders, horizontal rules, background textures, and page decorations with no information content are decorative; treat logos and brand marks as informative unless surrounding text already conveys the same information)
2. If not decorative, write concise alt text in 1-2 sentences (max 125 characters).

Respond with ONLY the raw JSON object below — no preamble, no explanation, no
markdown code fences. Your response must start with "{" and contain nothing else:
{
  "isDecorative": true|false,
  "altText": "description here, or empty string if decorative",
  "confidence": 0.0-1.0
}`;

    try {
      // responseSchema alone doesn't guarantee compliance — retry with a
      // correction prompt (same image re-attached) on a parse miss rather
      // than giving up after one attempt. maxOutputTokens raised 300 -> 600 ->
      // 1000 -> 2048 — see the matching comment in assessAltTextWithAI above
      // for why.
      const { data } = await geminiService.analyzeImageWithSchema(
        image.base64!,
        image.mimeType,
        prompt,
        ClassifyImageResult,
        { model: 'flash', temperature: 0.2, maxOutputTokens: 2048, responseSchema: CLASSIFY_IMAGE_SCHEMA },
        { maxRetries: 2 }
      );

      return {
        isDecorative: data.isDecorative,
        altText: data.altText.trim().substring(0, 125),
        confidence: Math.min(1, Math.max(0, data.confidence)),
      };
    } catch (err) {
      if (err instanceof GeminiBlockedResponseError) {
        logger.warn(`[PDFAltTextValidator] AI classification blocked by safety filter for image ${image.id} (finishReason: ${err.finishReason})`);
        // Genuine confidence here is zero -- there is no classification at
        // all, unlike the generic-failure fallback below (which keeps its
        // existing 0.5 "we don't know" value). The caller uses `blocked` to
        // present this honestly instead of as a fake auto-drafted result.
        return { isDecorative: false, altText: '', confidence: 0, blocked: true };
      }
      logger.warn(`[PDFAltTextValidator] AI classification failed for image ${image.id}: ${err instanceof Error ? err.message : String(err)}`);
      return { isDecorative: false, altText: '', confidence: 0.5 };
    }
  }

  /**
   * Multi-panel analog of classifyAndGenerateAltText -- QC finding
   * (2026-12-13): drafts ONE alt text covering every panel of a detected
   * multi-panel figure group (ImageInfo.multiPanelGroup), naming each
   * panel by its own printed label when multi-panel-figure-grouping.ts
   * found one, in one Gemini call that sees every panel at once rather
   * than N independent single-image calls that could never describe how
   * the panels relate to each other.
   */
  /**
   * The accuracy verdict for a multi-panel figure's shared alt text: one call
   * that sees every panel, in on-page order, and judges the alt as a
   * description of the whole figure. No figureKind: a group's long
   * description is not raised per panel.
   */
  private async assessGroupAltTextWithAI(
    groupImages: ImageInfo[],
    altText: string,
    complexFigure?: ComplexFigureKind
  ): Promise<{ matchesContent: boolean; suggestedAltText: string; figureKind?: string }> {
    const withImages = groupImages.filter((img): img is ImageInfo & { base64: string } => !!img.base64);
    if (withImages.length === 0) throw new Error('Image base64 data required for AI assessment');
    const groupCaptionText = withImages.find((img) => img.multiPanelGroup?.groupCaptionText)?.multiPanelGroup?.groupCaptionText;
    const panelDescriptions = withImages
      .map((img, i) => {
        const label = img.multiPanelGroup?.panelLabel;
        return label ? `panel ${i + 1} (printed label: "${label}")` : `panel ${i + 1} (no printed label found)`;
      })
      .join('; ');

    const prompt = `These ${withImages.length} images are the individual panels of one figure in a PDF document${groupCaptionText ? ` (captioned "${groupCaptionText}")` : ''}, in their on-page order: ${panelDescriptions}. They share one alt text, which describes the figure as a whole, not any single panel.

Current alt text: "${altText}"
${complexFigure ? complexFigureVerdictNote(complexFigure) : ''}
Tasks:
1. Determine if the alt text accurately describes the figure as a whole (yes/no). Do not answer no only because it does not describe every panel in full.
2. Generate an improved alt text suggestion for the whole figure (max 250 characters), referring to each panel by its printed label where one is given.

Respond with ONLY the raw JSON object below — no preamble, no explanation, no
markdown code fences. Your response must start with "{" and contain nothing else:
{
  "matchesContent": true or false,
  "suggestedAltText": "your suggestion here"
}`;

    const { data } = await geminiService.analyzeImagesWithSchema(
      withImages.map((img) => ({ imageBase64: img.base64, mimeType: img.mimeType })),
      prompt,
      AssessAltTextResult,
      { model: 'flash', temperature: 0.3, maxOutputTokens: 2048, responseSchema: ASSESS_ALT_TEXT_SCHEMA },
      { maxRetries: 2 }
    );
    return { matchesContent: data.matchesContent, suggestedAltText: data.suggestedAltText.trim().substring(0, 250) };
  }

  private async classifyAndGenerateGroupAltText(groupImages: ImageInfo[]): Promise<{
    altText: string;
    confidence: number;
    /** Same meaning as classifyAndGenerateAltText's own blocked flag. */
    blocked?: boolean;
  }> {
    const withImages = groupImages.filter((img): img is ImageInfo & { base64: string } => !!img.base64);
    if (withImages.length === 0) {
      return { altText: '', confidence: 0 };
    }

    const groupCaptionText = withImages.find((img) => img.multiPanelGroup?.groupCaptionText)?.multiPanelGroup?.groupCaptionText;
    const panelDescriptions = withImages
      .map((img, i) => {
        const label = img.multiPanelGroup?.panelLabel;
        return label ? `panel ${i + 1} (printed label: "${label}")` : `panel ${i + 1} (no printed label found)`;
      })
      .join('; ');

    const prompt = `These ${withImages.length} images are the individual panels of one numbered figure in a PDF document${groupCaptionText ? ` (captioned "${groupCaptionText}")` : ''}. They are given to you in their real on-page order: ${panelDescriptions}.

Write ONE combined alt text describing the whole figure as a group (max 250 characters). Refer to each panel by its own printed label when one is given above (e.g. "A shows...", not "the first image shows..."); for a panel with no printed label found, refer to it by its position among the panels instead (e.g. "the second panel shows...").

Respond with ONLY the raw JSON object below — no preamble, no explanation, no
markdown code fences. Your response must start with "{" and contain nothing else:
{
  "altText": "description here",
  "confidence": 0.0-1.0
}`;

    try {
      const { data } = await geminiService.analyzeImagesWithSchema(
        withImages.map((img) => ({ imageBase64: img.base64, mimeType: img.mimeType })),
        prompt,
        GroupAltTextResult,
        { model: 'flash', temperature: 0.2, maxOutputTokens: 2048, responseSchema: GROUP_ALT_TEXT_SCHEMA },
        { maxRetries: 2 }
      );

      return {
        // 250, not classifyAndGenerateAltText's 125 -- one description
        // covering several panels by name genuinely needs more room than a
        // single image's alt text.
        altText: data.altText.trim().substring(0, 250),
        confidence: Math.min(1, Math.max(0, data.confidence)),
      };
    } catch (err) {
      if (err instanceof GeminiBlockedResponseError) {
        logger.warn(`[PDFAltTextValidator] Group AI classification blocked by safety filter for a ${withImages.length}-panel figure (finishReason: ${err.finishReason})`);
        return { altText: '', confidence: 0, blocked: true };
      }
      logger.warn(`[PDFAltTextValidator] Group AI classification failed for a ${withImages.length}-panel figure: ${err instanceof Error ? err.message : String(err)}`);
      return { altText: '', confidence: 0.5 };
    }
  }

  /**
   * Generate alt text suggestion using AI
   *
   * @param image - Image with base64 data
   * @returns Suggested alt text
   */
  private async generateAltTextSuggestion(image: ImageInfo): Promise<string> {
    if (!image.base64) {
      return 'Add descriptive alternative text to the image.';
    }

    try {
      const prompt = `Generate alternative text for this image. The alt text should:
- Describe the essential information in the image
- Be concise (max 125 characters)
- Not start with "image of" or "picture of"
- Focus on what's important for understanding the content

Respond with ONLY the alt text, no additional explanation.`;

      const response = await geminiService.analyzeImage(
        image.base64,
        image.mimeType,
        prompt,
        {
          model: 'flash',
          temperature: 0.5,
          maxOutputTokens: 100,
        }
      );

      const suggestion = response.text.trim().replace(/^["']|["']$/g, '');
      return `AI suggestion: "${suggestion}"`;
    } catch (error) {
      logger.warn(`[PDFAltTextValidator] Failed to generate AI suggestion:`, error);
      return 'Add descriptive alternative text to the image.';
    }
  }

  /**
   * Shared manual-triage object for an image whose Figure was only located
   * via image-extractor.service.ts's own fallback (writeTargetUnresolved) --
   * see WRITE_TARGET_UNRESOLVED_NOTE's own comment for why this applies to
   * every alt-text issue code, not only the no-alt-text one.
   */
  private writeTargetUnresolvedTriage(): IssueTriage {
    return { disposition: 'manual', method: 'heuristic', confidence: 1 };
  }

  /**
   * Get quality improvement suggestion based on assessment
   *
   * @param quality - Quality assessment
   * @returns Improvement suggestion
   */
  /**
   * The longest /Alt this figure may carry (alt-text-length-rules.ts), from
   * what Ninja stored, never a new AI call: the long-description limit when
   * the figure is complex (a multi-panel group, or drafting classified it as
   * a diagram or chart) or /Alt is one of the job's stored long
   * descriptions; otherwise the short-alt limit.
   */
  private maxAltLengthFor(image: ImageInfo, altText: string, context: FigureAltContext): number {
    return maxAltLength({
      complexFigure: !!image.multiPanelGroup || this.storedComplexType(image, context) !== undefined,
      isLongDescription: context.longDescriptions.has(altText.trim()),
    });
  }

  /**
   * The figure's stored classification type when it is a diagram or chart.
   * Stored under the image's id when it was drafted as this image, or under
   * its Figure's id when the Figure was drafted (figureElementId).
   */
  private storedComplexType(image: ImageInfo, context: FigureAltContext): string | undefined {
    const storedType =
      context.typeByImageId.get(image.id) ??
      (image.figureElementId ? context.typeByImageId.get(image.figureElementId) : undefined);
    return storedType && DIAGRAM_OR_CHART_TYPES.has(storedType) ? storedType : undefined;
  }

  /**
   * How the AI verdict should read this figure's alt text: undefined for an
   * ordinary image (the alt should describe it), or the kind of complex
   * figure, whose short alt is a summary and whose detail belongs in a long
   * description. Also set when /Alt is one of the job's stored long
   * descriptions, which may be judged on its detail.
   */
  private complexFigureKindFor(image: ImageInfo, altText: string, context: FigureAltContext): ComplexFigureKind | undefined {
    const isLongDescription = context.longDescriptions.has(altText.trim());
    const type = this.storedComplexType(image, context) ?? (image.multiPanelGroup ? 'multi-panel figure' : undefined);
    if (!type && !isLongDescription) return undefined;
    return { type: type ?? 'figure', isLongDescription };
  }

  private getQualityImprovementSuggestion(quality: AltTextQualityAssessment): string {
    const suggestions: string[] = [];

    if (quality.issues.includes('too short')) {
      suggestions.push('Make the alt text more descriptive');
    }
    if (quality.issues.includes(TOO_LONG_FOR_SHORT_ALT)) {
      suggestions.push(`Shorten the alt text to ${SHORT_ALT_MAX_LENGTH} characters or fewer, and move the detail into a long description`);
    } else if (quality.issues.includes(TOO_LONG_FOR_LONG_DESCRIPTION)) {
      suggestions.push('Move the detail into the document text (a caption or a paragraph after the figure) and keep a shorter description');
    }
    if (quality.issues.includes('does not accurately describe image content')) {
      suggestions.push('Ensure the alt text accurately describes what is shown in the image');
    }

    if (suggestions.length === 0) {
      return 'Review and improve the alt text to better describe the image content.';
    }

    return suggestions.join('. ') + '.';
  }

  /**
   * Create an audit issue with auto-incremented ID
   *
   * @param data - Issue data without ID
   * @returns Complete audit issue
   */
  private createIssue(data: Omit<AuditIssue, 'id'>): AuditIssue {
    return {
      id: `pdf-alttext-${++this.issueCounter}`,
      ...data,
    };
  }

  /**
   * Calculate summary counts by severity
   *
   * @param issues - Array of issues
   * @returns Summary with counts
   */
  private calculateSummary(issues: AuditIssue[]): AltTextValidationResult['summary'] {
    return {
      critical: issues.filter(i => i.severity === 'critical').length,
      serious: issues.filter(i => i.severity === 'serious').length,
      moderate: issues.filter(i => i.severity === 'moderate').length,
      minor: issues.filter(i => i.severity === 'minor').length,
      total: issues.length,
    };
  }
}

export const pdfAltTextValidator = new PDFAltTextValidator();
