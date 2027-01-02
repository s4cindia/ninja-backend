/**
 * PDF Structure Validator
 *
 * Validates PDF document structure for accessibility compliance.
 * Checks tagging, heading hierarchy, reading order, language settings,
 * and content structure (lists, tables, figures).
 *
 * Maps issues to WCAG 2.1 criteria and Matterhorn Protocol checkpoints.
 */

import { v4 as uuidv4 } from 'uuid';
import { PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, type PDFDocument } from 'pdf-lib';
import { AuditIssue, IssueSeverity } from '../../audit/base-audit.service';
import { structureAnalyzerService, DocumentStructure } from '../structure-analyzer.service';
import { pdfParserService, ParsedPDF } from '../pdf-parser.service';
import { isFilenameLikeTitle, pdfModifierService } from '../pdf-modifier.service';
import { readXmpDocTitle } from '../pdf-xmp-title';
import { findTitlePageTitle } from '../title-page-text';
import { detectTitleFieldLabel, titleLooselyMatches } from '../title-field-label';
import { decodePageContent, pageContentDecodeIncomplete } from '../pdf-content-stream-io';
import { tokenize as tokenizeContentStream } from '../../zone-extractor/seam-c/content-stream';
import { markedContentBalance, imbalanceOf, MARKED_CONTENT_UNBALANCED_CODE } from '../marked-content-balance';
import { paginationShowStarts } from '../artifact-pagination';
import { findUntaggedPathRuns, type UntaggedPathRun, findTaggedContentInsideArtifact, findOversizedArtifactSpans, pageFormPaints, findRealTextSegmentsInSpan, isPaginationOnlySpan, findPlacedPdfSpans, findArtifactWrappedActualTextSiblings, findActualTextRunsMissingMcid, artifactSpanKey, spanUsesInheritedColour } from '../pdf-artifact-tagger';
import { logger } from '../../../lib/logger';
import { findHiddenDrawings, hiddenDrawingKey, RECURRING_PAGES, type HiddenDrawing } from '../hidden-drawing';
import { placedPdfSpanContent } from '../placed-pdf-content';
import { pagePropertyMcids } from '../table-content-tagger';
import { classifyPathOnlyContentRange, readPathOnlyPage, type PathOnlyPage } from '../path-only-figure-classifier';
import { findPdfXClaims, PDFX_CLAIM_CODE } from '../pdfx-claim';
import { findNestedListsInItems, LIST_NESTED_L_IN_LI_CODE } from '../list-structure-legality';

// validateUntaggedContent's own recurring-decorative-curve refinement (see
// that method's doc comment for the full reasoning): a curve-containing
// untagged path run whose own normalized content recurs on at least this
// many DISTINCT pages is treated as a confirmed decorative page-template
// element (e.g. a repeated chapter-tab/badge shape), not a genuine one-off
// illustration this check must protect. An absolute count, not a fraction
// of document length -- a genuine recurring template element appears at
// roughly the same rate regardless of how long the document is. Same
// numeric value as pdf-contrast.validator.ts's own SUSPECT_PAGE_THRESHOLD
// (reused for the same reasoning, not literally shared/imported -- the two
// files solve unrelated problems).
const RECURRING_SIGNATURE_THRESHOLD = 3;
/** A drawing hidden as Artifact beside its tagged labels or inside its Figure (hidden-drawing.ts). */
export const HIDDEN_DRAWING_CODE = 'ARTIFACT-HIDES-DRAWING';

// validateContentStreamWellFormedness's own operand-count table -- only the
// operators this codebase's own remediation code writes (see that method's
// doc comment for why this is deliberately narrow, not a general PDF
// content-stream grammar). Per PDF32000-1:2008 Table 51/58/59.
const CONTENT_STREAM_OPERATOR_OPERAND_COUNTS: Record<string, number> = {
  rg: 3, // set RGB fill color
  g: 1,  // set gray fill color
  k: 4,  // set CMYK fill color
  re: 4, // append rectangle to path
  cm: 6, // modify current transformation matrix
};

/**
 * Matterhorn Protocol checkpoint mapping
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface MatterhornCheckpoint {
  checkpoint: string;
  description: string;
}

/**
 * WCAG criterion mapping with level
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface WCAGCriterion {
  criterion: string;
  level: 'A' | 'AA' | 'AAA';
}

/**
 * Validation result containing all identified issues
 */
export interface StructureValidationResult {
  issues: AuditIssue[];
  summary: {
    critical: number;
    serious: number;
    moderate: number;
    minor: number;
    total: number;
  };
  metadata: {
    isTaggedPDF: boolean;
    hasDocumentLanguage: boolean;
    hasDocumentTitle: boolean;
    totalHeadings: number;
    totalTables: number;
    totalLists: number;
  };
}

/**
 * PDF Structure Validator Service
 *
 * Validates PDF document structure for accessibility compliance
 * following WCAG 2.1 and Matterhorn Protocol standards.
 */
class PDFStructureValidator {
  /**
   * Validate PDF structure from file path
   *
   * @param filePath - Path to PDF file
   * @returns Validation result with issues
   */
  async validateFromFile(filePath: string): Promise<StructureValidationResult> {
    logger.info(`[PDFStructureValidator] Starting validation for ${filePath}`);

    const parsedPdf = await pdfParserService.parse(filePath);

    try {
      return await this.validate(parsedPdf);
    } finally {
      await pdfParserService.close(parsedPdf);
    }
  }

  /**
   * Validate PDF structure from parsed PDF
   *
   * @param parsedPdf - Parsed PDF document
   * @returns Validation result with issues
   */
  async validate(parsedPdf: ParsedPDF): Promise<StructureValidationResult> {
    const issues: AuditIssue[] = [];

    logger.info('[PDFStructureValidator] Analyzing document structure...');

    // Analyze document structure
    const structure = await structureAnalyzerService.analyzeStructure(parsedPdf);

    logger.info('[PDFStructureValidator] Running structure validations...');

    // Read once here (the caller has the pdfjs document; see
    // deriveAndSetTitle's own doc comment in pdf-modifier.service.ts for the
    // same convention) so the title checks below can compare the document's
    // title against the cover/title-page text.
    const titlePageTitle = (await findTitlePageTitle(parsedPdf.pdfjsDoc).catch(() => null))?.title ?? null;

    // Validate document structure
    issues.push(...this.validateDocumentStructure(structure, parsedPdf, titlePageTitle));

    // Validate content structure
    issues.push(...this.validateContentStructure(structure));

    // Validate untagged painted-path content (Matterhorn 01-005) — tagged
    // PDFs only. An untagged document goes through Seam-C's from-scratch
    // autotagger first (which already tags every painted path), so this
    // check only ever finds something real on a document that arrived
    // already (partially) tagged by its own original producer.
    if (structure.isTaggedPDF) {
      issues.push(...this.validateUntaggedContent(parsedPdf));
    }

    // Validate tagged content nested inside an /Artifact span (Matterhorn
    // 01-004) -- tagged PDFs only, same reasoning as the untagged-content
    // check above (no /Artifact spans exist to nest inside on an untagged
    // document).
    if (structure.isTaggedPDF) {
      issues.push(...this.validateTaggedContentInsideArtifact(parsedPdf));
    }

    // Validate oversized Artifact spans that swallow real, never-tagged
    // content (a third, distinct Artifact-related defect -- see
    // validateArtifactSwallowsContent's own doc comment) -- tagged PDFs
    // only, same reasoning as the two checks above.
    if (structure.isTaggedPDF) {
      // Drawings hidden as Artifact beside their tagged labels or inside their Figure (hidden-drawing.ts): checked
      // first, so an oversized span that is such a drawing's art is reported once, as the drawing, whose fix also
      // brings in its labels.
      const hidden = this.validateHiddenDrawings(parsedPdf);
      issues.push(...hidden.issues);
      issues.push(...this.validateArtifactSwallowsContent(parsedPdf, hidden.spanStartsByPage));
    }

    // Validate real letters mis-marked /Artifact beside an already-tagged
    // /ActualText sibling (see validateArtifactHidesActualText's own doc
    // comment) -- tagged PDFs only, same reasoning as the two Artifact-
    // related checks above.
    if (structure.isTaggedPDF) {
      issues.push(...this.validateArtifactHidesActualText(parsedPdf));
    }

    // Validate /Span <</ActualText>> content with no real /MCID -- the
    // actual fix for the defect validateArtifactHidesActualText targets
    // (see validateActualTextMissingMcid's own doc comment for why that
    // earlier check alone wasn't enough) -- tagged PDFs only, same
    // reasoning as the Artifact-related checks above.
    if (structure.isTaggedPDF) {
      issues.push(...this.validateActualTextMissingMcid(parsedPdf));
    }

    // Validate /PlacedPDF content -- Adobe InDesign's own non-standard tag
    // for placed vector art whose own properties reference carries
    // provenance /Metadata, never a real /MCID, so it's unreachable from
    // the structure tree despite looking tagged (see
    // validatePlacedPdfContent's own doc comment). Tagged PDFs only, same
    // reasoning as the Artifact-related checks above.
    if (structure.isTaggedPDF) {
      issues.push(...this.validatePlacedPdfContent(parsedPdf));
    }

    // Structure-tree reference integrity -- tagged PDFs only (an untagged
    // document has no /StructTreeRoot to walk at all).
    if (structure.isTaggedPDF) {
      issues.push(...this.validateStructTreeReferenceIntegrity(parsedPdf));
    }

    // Content-stream operator well-formedness -- runs regardless of tagging
    // state (malformed operator syntax can occur on any page).
    issues.push(...this.validateContentStreamWellFormedness(parsedPdf));

    // Calculate summary
    const summary = this.calculateSummary(issues);

    const metadata = {
      isTaggedPDF: structure.isTaggedPDF,
      hasDocumentLanguage: structure.language.hasDocumentLanguage,
      hasDocumentTitle: !!parsedPdf.structure.metadata.title,
      totalHeadings: structure.headings.headings.length,
      totalTables: structure.tables.length,
      totalLists: structure.lists.length,
    };

    logger.info(`[PDFStructureValidator] Validation complete - ${issues.length} issues found`);

    return {
      issues,
      summary,
      metadata,
    };
  }

  /**
   * Validate document-level structure
   *
   * Checks:
   * - PDF tagging
   * - Heading hierarchy
   * - Reading order
   * - Document language
   * - Document title
   *
   * @param structure - Analyzed document structure
   * @param parsedPdf - Parsed PDF document
   * @param titlePageTitle - Cover/title-page text (title-page-text.ts), read by the caller
   * @returns Array of issues
   */
  private validateDocumentStructure(
    structure: DocumentStructure,
    parsedPdf: ParsedPDF,
    titlePageTitle: string | null
  ): AuditIssue[] {
    const issues: AuditIssue[] = [];

    // Check if PDF is tagged (PDF-UNTAGGED)
    if (!structure.isTaggedPDF) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'critical',
        code: 'PDF-UNTAGGED',
        message: 'PDF is not tagged',
        wcagCriteria: ['1.3.1'],
        location: 'Document',
        suggestion: 'Add structural tags to the PDF document. Tagged PDFs are essential for accessibility as they provide semantic structure for assistive technologies.',
        category: 'structure',
        pageNumber: 1,
      }));
    }

    // Check for suspect tag structure (Matterhorn 01-007 -- "Suspects entry
    // has a value of true". Previously mislabeled 01-004, which is a
    // different condition entirely ("Tagged content is present inside
    // content marked as Artifact", see validateTaggedContentInsideArtifact
    // below for real coverage of that one) -- fixed alongside adding that
    // validator. pdf-audit.service.ts's checkpoint-01 rollup filters by this
    // exact code string and was updated in the same change.)
    if (structure.isTaggedPDF && parsedPdf.structure.metadata.suspect) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'MATTERHORN-01-007',
        message: 'Document has suspect tag structure',
        wcagCriteria: ['1.3.1'],
        location: 'Document',
        suggestion: 'Review and fix the tag structure. The Suspects flag indicates potential tagging problems.',
        category: 'structure',
        pageNumber: 1,
        matterhornCheckpoint: '01-007',
        matterhornHow: 'M',
      }));
    }

    // Check for missing PDF/UA identifier in XMP (Matterhorn 06-002) — tagged PDFs only
    if (structure.isTaggedPDF && !this.hasPdfUaIdentifier(parsedPdf)) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'PDFUA-IDENTIFIER-MISSING',
        message: 'PDF/UA identifier (pdfuaid:part) is missing from document XMP metadata',
        wcagCriteria: ['1.3.1'],
        location: 'Document metadata',
        suggestion: 'Add the PDF/UA identifier (pdfuaid:part=1) to the document XMP metadata to declare PDF/UA-1 conformance.',
        category: 'metadata',
        pageNumber: 1,
        matterhornCheckpoint: '06-002',
        matterhornHow: 'M',
      }));
    }

    // Stale PDF/X claim (QC F-18): a print source's PDF/X declaration is no
    // longer true once the file is remediated (rewritten as PDF 1.7 with a
    // structure tree); see pdfx-claim.ts.
    try {
      const claims = findPdfXClaims(parsedPdf.pdfLibDoc);
      const found = [...claims.infoKeys.map((k) => `Info ${k}`), ...claims.xmpProperties.map((p) => `XMP ${p}`)];
      if (found.length > 0) {
        issues.push(this.createIssue({
          source: 'pdf-structure',
          severity: 'minor',
          code: PDFX_CLAIM_CODE,
          message: `Document declares PDF/X conformance (${found.join(', ')}), which the remediated PDF 1.7 output no longer meets`,
          location: 'Document metadata',
          suggestion: 'Remove the PDF/X identifiers from the Info dictionary and XMP metadata.',
          category: 'metadata',
          pageNumber: 1,
        }));
      }
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not check for a PDF/X claim: ${err instanceof Error ? err.message : String(err)}`);
    }

    // A nested /L directly in an /LI instead of inside its /LBody (QC
    // Theme E item 5); see list-structure-legality.ts.
    try {
      const nested = findNestedListsInItems(parsedPdf.pdfLibDoc);
      if (nested.length > 0) {
        const pages = [...new Set(nested.map((n) => n.pageNumber).filter((p): p is number => p !== undefined))].sort((a, b) => a - b);
        issues.push(this.createIssue({
          source: 'pdf-structure',
          severity: 'moderate',
          code: LIST_NESTED_L_IN_LI_CODE,
          message: `${nested.length} list item(s) hold a nested list directly instead of inside their list body (LBody)`,
          location: pages.length > 0 ? `Pages ${pages.join(', ')}` : 'Structure tree',
          suggestion: 'Move each nested list (L) inside its list item\'s LBody; a list item may contain only Lbl and LBody.',
          category: 'structure',
          pageNumber: pages[0] ?? 1,
        }));
      }
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not check list-item children: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Validate heading hierarchy (Matterhorn 14-003, WCAG 2.4.6)
    issues.push(...this.validateHeadingHierarchy(structure.headings));

    // Validate reading order (Matterhorn 12-001, WCAG 1.3.2)
    issues.push(...this.validateReadingOrder(structure.readingOrder));

    // Check document language (Matterhorn 11-001, WCAG 3.1.1)
    if (!structure.language.hasDocumentLanguage) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'MATTERHORN-11-001',
        message: 'Document language is not specified',
        wcagCriteria: ['3.1.1'],
        location: 'Document metadata',
        suggestion: 'Set the document language in the PDF metadata (e.g., "en" for English, "es" for Spanish).',
        category: 'language',
        pageNumber: 1,
        matterhornCheckpoint: '11-001',
        matterhornHow: 'M',
      }));
    }

    // Check document title (WCAG 2.4.2) -- flags both a missing title AND
    // one that's just a leaked source-export filename (e.g. InDesign's own
    // "<something>.indd" landing in /Info/Title verbatim): neither is a
    // real, meaningful document title a viewer should display, but a bare
    // existence check alone only ever caught the first case. Real incident:
    // T1.pdf's title was
    // "9780306406157_PRINT.indd" -- non-empty, so this check never fired,
    // and PAC flagged "Display of document title in window title"
    // (Matterhorn 06-001) even though pdfModifierService.deriveAndSetTitle
    // already correctly derives and sets a real title once this issue code
    // reaches it -- the gap was purely detection, not the fix.
    //
    // Reads XMP dc:title too, not just the Info dictionary's /Title: a
    // document can carry a real title in one and nothing (or a leaked
    // filename) in the other, and checking only /Title would call it
    // titleless when a perfectly good title exists in XMP.
    const title = parsedPdf.structure.metadata.title;
    const xmpTitle = readXmpDocTitle(parsedPdf.pdfLibDoc);
    const infoTitleUsable = !!title && !isFilenameLikeTitle(title);
    const xmpTitleUsable = !!xmpTitle && !isFilenameLikeTitle(xmpTitle);
    if (!infoTitleUsable && !xmpTitleUsable) {
      const leaked = title || xmpTitle;
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'WCAG-2.4.2',
        message: leaked
          ? `Document title is just a leaked filename ("${leaked}"), not a real, meaningful title`
          : 'Document title is not present in metadata (checked both the Info dictionary and XMP dc:title)',
        wcagCriteria: ['2.4.2'],
        location: 'Document metadata',
        suggestion: 'Add a descriptive title to the PDF document metadata.',
        category: 'metadata',
        pageNumber: 1,
      }));
    }

    // Found on U1: both Info /Title and XMP dc:title read "Description: <the
    // actual title>" -- a metadata-entry tool or template left its own field
    // label in front of the real title, so neither is a meaningful title a
    // viewer should display (same WCAG 2.4.2 concern as the check above,
    // just a different, more specific cause). Flags whichever source(s)
    // carry the prefix. The auto-fix (ai-analysis.service.ts's
    // analyzeTitleFieldLabel) only strips the label when the remainder
    // matches the first H1 or the cover; otherwise this stays a
    // manual-review item.
    const infoLabel = title ? detectTitleFieldLabel(title) : null;
    const xmpLabel = xmpTitle ? detectTitleFieldLabel(xmpTitle) : null;
    if (infoLabel || xmpLabel) {
      const sources: string[] = [];
      if (infoLabel) sources.push(`Info /Title ("${infoLabel.label}:")`);
      if (xmpLabel) sources.push(`XMP dc:title ("${xmpLabel.label}:")`);
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'PDF-TITLE-FIELD-LABEL',
        message: `Document title starts with a field label, not the actual title: ${sources.join(', ')}`,
        wcagCriteria: ['2.4.2'],
        location: 'Document metadata',
        suggestion: 'Remove the field-label prefix so only the real title remains.',
        category: 'metadata',
        pageNumber: 1,
      }));
    }

    // Info /Title and XMP dc:title disagreeing: a reader or checker that
    // reads one and one that reads the other would show two different
    // titles for the same document.
    if (title && xmpTitle && title.trim() !== xmpTitle.trim()) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'moderate',
        code: 'PDF-TITLE-METADATA-MISMATCH',
        message: `Document title disagrees between Info /Title ("${title}") and XMP dc:title ("${xmpTitle}")`,
        wcagCriteria: ['2.4.2'],
        location: 'Document metadata',
        suggestion: 'Set the same title in both the Info dictionary and XMP dc:title.',
        category: 'metadata',
        pageNumber: 1,
      }));
    }

    // Title content doesn't match the first H1 or the cover/title-page text.
    // Only checked when at least one of those comparison sources was
    // actually found -- most H1s carry neither /ActualText nor /Alt, so
    // extractFirstH1Text often returns null, and a document with no usable
    // comparison source is skipped here, not flagged. Compared with the
    // field-label prefix (if any) stripped first: that's already its own
    // issue above, so a title that's otherwise correct doesn't also fail
    // this check just because of the label in front of it.
    const effectiveTitle = (infoTitleUsable ? title : null) ?? (xmpTitleUsable ? xmpTitle : null);
    const strippedTitle = effectiveTitle
      ? (detectTitleFieldLabel(effectiveTitle)?.rest ?? effectiveTitle)
      : null;
    const h1Text = pdfModifierService.extractFirstH1Text(parsedPdf.pdfLibDoc);
    if (strippedTitle && (h1Text || titlePageTitle)) {
      const matchesH1 = titleLooselyMatches(strippedTitle, h1Text);
      const matchesCover = titleLooselyMatches(strippedTitle, titlePageTitle);
      if (!matchesH1 && !matchesCover) {
        issues.push(this.createIssue({
          source: 'pdf-structure',
          severity: 'moderate',
          code: 'PDF-TITLE-CONTENT-MISMATCH',
          message: `Document title ("${effectiveTitle}") doesn't match the first heading${h1Text ? ` ("${h1Text}")` : ''} or the cover${titlePageTitle ? ` ("${titlePageTitle}")` : ''}`,
          wcagCriteria: ['2.4.2'],
          location: 'Document metadata',
          suggestion: "Confirm the document title reflects the book's actual title and correct it if not.",
          category: 'metadata',
          pageNumber: 1,
        }));
      }
    }

    return issues;
  }

  /**
   * Validate heading hierarchy
   *
   * @param headings - Heading hierarchy information
   * @returns Array of issues
   */
  private validateHeadingHierarchy(headings: DocumentStructure['headings']): AuditIssue[] {
    const issues: AuditIssue[] = [];

    // Map structure analyzer issues to audit issues
    for (const issue of headings.issues) {
      let severity: IssueSeverity;
      let code: string;
      let matterhornCheckpoint: string | undefined;
      let matterhornHow: 'M' | 'H' | '--' | undefined;

      switch (issue.type) {
        case 'missing-h1':
          // No standalone Matterhorn condition matches "no H1 anywhere in
          // the document" -- the closest real one, 14-002, is narrower
          // ("the FIRST heading tag specifically is not H1") and is its own
          // case below. Previously mismapped to 14-003 (whose real text is
          // "heading levels skip", not "no H1") -- a bug found and fixed
          // alongside adding 14-002/14-006/14-007 coverage; see 'skipped-level'
          // below for the checkpoint 14-003 actually belongs to.
          severity = 'serious';
          code = 'HEADING-MISSING-H1';
          break;
        case 'skipped-level':
          severity = 'serious';
          code = 'HEADING-SKIP';
          matterhornCheckpoint = '14-003';
          matterhornHow = 'M';
          break;
        case 'multiple-h1':
          severity = 'moderate';
          code = 'HEADING-MULTIPLE-H1';
          break;
        case 'improper-nesting':
          severity = 'serious';
          code = 'HEADING-NESTING';
          break;
        case 'first-heading-not-h1':
          severity = 'moderate';
          code = 'HEADING-FIRST-NOT-H1';
          matterhornCheckpoint = '14-002';
          matterhornHow = 'M';
          break;
        case 'multiple-headings-one-node':
          severity = 'minor';
          code = 'HEADING-MULTIPLE-IN-NODE';
          matterhornCheckpoint = '14-006';
          matterhornHow = 'M';
          break;
        case 'mixed-heading-tag-types':
          severity = 'minor';
          code = 'HEADING-MIXED-TAG-TYPES';
          matterhornCheckpoint = '14-007';
          matterhornHow = 'M';
          break;
        default:
          severity = 'moderate';
          code = 'HEADING-ISSUE';
      }

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity,
        code,
        message: issue.description,
        wcagCriteria: ['1.3.1', '2.4.6'],
        location: issue.location,
        suggestion: this.getHeadingSuggestion(issue.type),
        category: 'headings',
        pageNumber: issue.pageNumber || 1,
        matterhornCheckpoint,
        matterhornHow,
      }));
    }

    return issues;
  }

  /**
   * Get suggestion for heading issue
   *
   * @param issueType - Type of heading issue
   * @returns Suggestion text
   */
  private getHeadingSuggestion(issueType: string): string {
    switch (issueType) {
      case 'missing-h1':
        return 'Add a main H1 heading at the start of the document to establish the document hierarchy.';
      case 'skipped-level':
        return 'Fix heading hierarchy by not skipping levels (e.g., H1 → H2 → H3, not H1 → H3).';
      case 'multiple-h1':
        return 'Consider using only one H1 heading for the main document title. Use H2-H6 for subsections.';
      case 'improper-nesting':
        return 'Ensure headings are properly nested according to their hierarchy level.';
      case 'first-heading-not-h1':
        return 'Make the first heading in the document H1, and use H2-H6 for subsequent levels.';
      case 'multiple-headings-one-node':
        return 'Split the structure element so each heading has its own parent, or remove the extra heading tag.';
      case 'mixed-heading-tag-types':
        return 'Use either the generic H tag or numbered H1-H9 tags throughout the document, not both.';
      default:
        return 'Review and fix heading structure to ensure proper hierarchy.';
    }
  }

  /**
   * Validate reading order
   *
   * @param readingOrder - Reading order information
   * @returns Array of issues
   */
  private validateReadingOrder(readingOrder: DocumentStructure['readingOrder']): AuditIssue[] {
    const issues: AuditIssue[] = [];

    if (!readingOrder.isLogical) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'MATTERHORN-12-001',
        message: 'Document reading order may not be logical',
        wcagCriteria: ['1.3.2'],
        location: 'Document',
        suggestion: 'Ensure the document has a logical reading order. Use tagged PDF structure to define the correct reading sequence.',
        category: 'reading-order',
        pageNumber: 1,
        matterhornCheckpoint: '12-001',
        matterhornHow: 'H',
      }));
    }

    // Map reading order issues
    for (const issue of readingOrder.issues) {
      let code: string;
      let suggestion: string;

      switch (issue.type) {
        case 'column-confusion':
          code = 'READING-ORDER-COLUMNS';
          suggestion = 'Tag multi-column layouts properly to ensure correct reading order across columns.';
          break;
        case 'visual-order':
          code = 'READING-ORDER-VISUAL';
          suggestion = 'Ensure reading order matches visual layout. Adjust tag order if needed.';
          break;
        case 'table-reading':
          code = 'READING-ORDER-TABLE';
          suggestion = 'Ensure table content is read in logical order (rows, then columns).';
          break;
        default:
          code = 'READING-ORDER-ISSUE';
          suggestion = 'Review and fix reading order to ensure logical content flow.';
      }

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'moderate',
        code,
        message: issue.description,
        wcagCriteria: ['1.3.2'],
        location: issue.location || `Page ${issue.pageNumber}`,
        suggestion,
        category: 'reading-order',
        pageNumber: issue.pageNumber,
      }));
    }

    return issues;
  }

  /**
   * Validate content structure
   *
   * Checks:
   * - List markup
   * - Figure elements
   *
   * Table structure is intentionally NOT validated here — pdf-table.validator.ts
   * is the sole owner of table issues (see its own doc comment). This validator
   * used to also emit TABLE-ACCESSIBILITY/TABLE-INACCESSIBLE from the same
   * underlying structureAnalyzerService table data, which meant every table
   * issue was independently double-reported by two validators with no way for
   * the shared dedup pass to recognize them as the same underlying problem
   * (different source/code/message per validator).
   *
   * @param structure - Analyzed document structure
   * @returns Array of issues
   */
  private validateContentStructure(structure: DocumentStructure): AuditIssue[] {
    const issues: AuditIssue[] = [];

    // Validate lists — ListInfo.position only exposes {x,y} (no width/height),
    // so list issues intentionally carry no boundingBox (cannot fabricate size).
    issues.push(...this.validateLists(structure.lists, structure.isTaggedPDF));

    return issues;
  }

  /**
   * Validate list markup
   *
   * @param lists - List information
   * @param isTaggedPDF - Whether PDF is tagged
   * @returns Array of issues
   */
  private validateLists(lists: DocumentStructure['lists'], isTaggedPDF: boolean): AuditIssue[] {
    const issues: AuditIssue[] = [];

    if (lists.length > 0 && !isTaggedPDF) {
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'moderate',
        code: 'LIST-NOT-TAGGED',
        message: `Found ${lists.length} list(s) in untagged PDF`,
        wcagCriteria: ['1.3.1'],
        location: 'Document',
        suggestion: 'Tag the PDF and mark lists with proper structure tags (L, LI, Lbl, LBody).',
        category: 'lists',
        pageNumber: 1,
      }));
    }

    // Check individual lists for proper tagging
    for (const list of lists) {
      if (!list.isProperlyTagged) {
        issues.push(this.createIssue({
          source: 'pdf-structure',
          severity: 'moderate',
          code: 'LIST-IMPROPER-MARKUP',
          message: `List on page ${list.pageNumber} is not properly tagged`,
          wcagCriteria: ['1.3.1'],
          location: `Page ${list.pageNumber}`,
          suggestion: 'Ensure list is marked with proper tags: L (list), LI (list item), Lbl (label), LBody (body).',
          category: 'lists',
          pageNumber: list.pageNumber,
        }));
      }
    }

    return issues;
  }

  /**
   * Check whether the PDF's XMP metadata stream contains a pdfuaid:part entry.
   * Returns false (not present) on any read error — never throws.
   */
  /**
   * Matterhorn 01-005 ("Content is neither marked as Artifact nor tagged as
   * real content", UA1:7.1-2, machine-testable) — confirmed live via the
   * real PAC/axesPAC desktop tool on a real 377-page document that this
   * codebase's own audit had zero coverage for: ~24,000 untagged vector-
   * graphics path-paint sequences (crop marks, table row/header shading
   * rectangles — see pdf-artifact-tagger.ts's own header for the full
   * finding). One issue per affected page (not per untagged path) — a
   * dense table page can carry hundreds of individually-untagged fill
   * calls that pdf-artifact-tagger.ts's own run-merging collapses into a
   * small number of contiguous decorative regions; surfacing each raw
   * path-paint call as its own issue would be both meaningless to a
   * reviewer and unusable at this codebase's issue-list/DB scale.
   */
  private validateUntaggedContent(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for untagged-content check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    // First pass: decode + detect once per page (runs cached for reuse
    // below), and tally which pages each curve-containing run's own
    // normalized content recurs on -- needed BEFORE classifying any single
    // page, so an early occurrence of a genuinely recurring decorative
    // shape is judged the same as a later one, against the document's full
    // picture rather than only what's been seen so far.
    const perPage: Array<{ pageNumber: number; runs: UntaggedPathRun[] }> = [];
    const signaturePages = new Map<string, Set<number>>();

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for untagged-content check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      const runs = findUntaggedPathRuns(content);
      if (runs.length === 0) continue;
      perPage.push({ pageNumber, runs });

      for (const run of runs) {
        if (!run.hasCurves) continue;
        const signature = content.slice(run.start, run.end).replace(/\s+/g, ' ').trim();
        if (!signaturePages.has(signature)) signaturePages.set(signature, new Set());
        signaturePages.get(signature)!.add(pageNumber);
      }
    }

    // Second pass: classify using the now-complete cross-page signature
    // table. Re-decoding a page is only needed for the subset that has a
    // curve-containing run at all (19 of 377 on the real document this was
    // built against) -- cheap relative to caching every page's full
    // content in memory for the whole document.
    for (const { pageNumber, runs } of perPage) {
      let content: string | null | undefined;
      // CodeRabbit finding, confirmed real: detecting a path is untagged
      // never proves it's decorative -- a tagged PDF can contain a genuine
      // untagged vector chart, map, diagram, or logo, and auto-artifacting
      // one would hide real content from assistive technology. Every real
      // instance confirmed on T2.pdf (crop marks, table
      // row/header shading) uses only straight lines/rectangles; route a
      // page containing ANY curve-based run to manual review instead of
      // auto-apply (see UNTAGGED_CONTENT_CODES' dispatch in
      // ai-analysis.service.ts) rather than only gating the specific
      // curved runs -- this keeps the writer's existing "fix every
      // untagged run on this page" contract simple and conservative.
      //
      // Refinement, confirmed real and live: on THIS same document, every
      // single one of the 38 real curve-containing runs (across 19 pages)
      // is the EXACT SAME 110-byte shape -- a small filled rounded-
      // rectangle corner, recurring identically at the same relative
      // position on every affected page. That's the signature of a
      // decorative page-template element (a chapter-tab/badge shape), not
      // a one-off illustration -- yet the blanket "any curve blocks the
      // whole page" rule above was keeping 38 legitimately-decorative
      // straight-line crop-marks stuck in manual review too, just because
      // they shared a page with it. A curve run whose own normalized
      // content recurs on RECURRING_SIGNATURE_THRESHOLD+ DISTINCT pages is
      // a confirmed recurring template element, not "might be a genuine
      // one-off diagram" -- excluded from hasGenuinelyComplexRun below
      // (and thus safe to auto-artifact along with the rest of the page's
      // untagged runs), while a curve seen on fewer pages still keeps the
      // full manual-review protection this whole check exists for.
      const hasGenuinelyComplexRun = runs.some(run => {
        if (!run.hasCurves) return false;
        if (content === undefined) content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
        if (!content) return true; // couldn't re-decode -- stay conservative
        const signature = content.slice(run.start, run.end).replace(/\s+/g, ' ').trim();
        const pages = signaturePages.get(signature);
        return !pages || pages.size < RECURRING_SIGNATURE_THRESHOLD;
      });

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'moderate',
        code: hasGenuinelyComplexRun ? 'UNTAGGED-CONTENT-COMPLEX' : 'UNTAGGED-CONTENT',
        message: `${runs.length} vector-graphics region(s) on this page are neither tagged as real content nor marked as an artifact` +
          (hasGenuinelyComplexRun ? ' (includes curved paths -- may be meaningful graphics, needs manual review)' : ''),
        wcagCriteria: ['1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: hasGenuinelyComplexRun
          ? 'Review these vector graphics: mark them as PDF artifacts if decorative, or tag them as real content (e.g. Figure with alt text) if they convey information.'
          : 'Mark decorative vector graphics (crop marks, background shading) as PDF artifacts so assistive technology correctly skips them.',
        category: 'structure',
        pageNumber,
        matterhornCheckpoint: '01-005',
        matterhornHow: 'M',
      }));
    }

    return issues;
  }

  /**
   * Matterhorn 01-004 ("Tagged content is present inside content marked as
   * Artifact", UA1:7.1-1, machine-testable) — confirmed live via a real
   * PAC/axesPAC report the user shared on T4.pdf: 76
   * real structure elements (Span/Figure/PlacedPDF/H6) nested inside an
   * /Artifact span, inherited untouched from the document's original
   * (InDesign) producer -- Seam-C's own content-stream tagger produces
   * strictly flat, non-nested marked-content regions by construction, and
   * its own upfront "does this need retagging" gate only checks for an
   * empty/heading-shell structure tree, not nesting validity, so a document
   * with real headings elsewhere (like this one) sails through untouched.
   *
   * One issue per affected page (not per raw nesting occurrence) -- same
   * reviewability-at-scale reasoning as validateUntaggedContent above; a
   * single decorative wrapper can carry dozens of individually-nested real
   * elements (confirmed real: 38 on one page of the document this was found
   * on). No manual-review gate (unlike UNTAGGED-CONTENT-COMPLEX): the
   * nested content already carries its own real structure tag, so there's
   * no "decorative or meaningful?" judgment call -- only whether the
   * enclosing Artifact's own marked-content boundary should exclude it,
   * which splitArtifactAroundTaggedContent resolves as a pure, unambiguous
   * content-stream edit.
   */
  private validateTaggedContentInsideArtifact(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for artifact-nesting check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for artifact-nesting check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      const violations = findTaggedContentInsideArtifact(content);
      if (violations.length === 0) continue;

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'TAGGED-CONTENT-INSIDE-ARTIFACT',
        message: `${violations.length} real structure element(s) on this page are nested inside an /Artifact marked-content span -- invisible to assistive technology and compliance checkers despite carrying their own tag`,
        wcagCriteria: ['1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: 'Split the enclosing Artifact span so it no longer encloses the real tagged content.',
        category: 'structure',
        pageNumber,
        matterhornCheckpoint: '01-004',
        matterhornHow: 'M',
      }));
    }

    return issues;
  }

  /**
   * Third, distinct Artifact-related defect -- a top-level `/Artifact
   * BMC … EMC` span whose own boundary is simply wrong, swallowing real
   * content that was never given its own tag at all. Unlike
   * validateTaggedContentInsideArtifact (01-004), there's no nested real
   * tag here to excise; unlike validateUntaggedContent (01-005), the
   * content isn't bare -- it already sits inside SOME marked-content span,
   * just the wrong one. Confirmed live on T4.pdf: 23 of
   * 124 pages, 1,955 total swallowed text/path operations (see
   * findOversizedArtifactSpans's own doc comment for the full forensic
   * trail). Reported against 01-005 -- PAC/axesPAC itself reports this
   * shape as untagged content, since Artifact-wrapped content is invisible
   * to the structure tree exactly as if bare.
   *
   * Split into two codes, same convention as UNTAGGED-CONTENT /
   * UNTAGGED-CONTENT-COMPLEX: a page where every oversized span is
   * text-only is a real candidate for the AI-assisted boundary-splice fix
   * (ai-analysis.service.ts's analyzeArtifactSwallowsContent); a page where
   * ANY oversized span also contains real path-paint operators is reported
   * as -COMPLEX and never auto-fix-eligible -- this module's boundary
   * detection only has a text-baseline-Y signal to work with (see
   * extractArtifactTextRuns), not a geometry-based one for vector content,
   * and guessing at a path-content boundary without that signal risks
   * silently mis-splicing real graphical content.
   */
  private validateArtifactSwallowsContent(parsedPdf: ParsedPDF, hiddenDrawingSpans: ReadonlyMap<number, ReadonlySet<number>> = new Map()): AuditIssue[] {
    const issues: AuditIssue[] = [];
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for oversized-artifact check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    // First pass: decode + detect once per page (spans cached for reuse
    // below), and tally which pages each curve-containing, text-free
    // complex span's own normalized content recurs on -- same two-pass
    // shape as validateUntaggedContent above, applied here to the subset
    // this check actually needs a geometric judgment call for (a complex
    // span WITH real text already has an unambiguous, deterministic
    // apply-to-pdf fix -- see ai-analysis.service.ts's
    // ARTIFACT_SWALLOWS_CONTENT_COMPLEX_CODES routing -- so it's excluded
    // from this signature tracking entirely, not just from the final
    // "confirmed decorative" classification below). A span whose paints use
    // a colour set outside it (spanUsesInheritedColour) is left out too:
    // the same bytes can paint in another colour on another page.
    const perPage: Array<{ pageNumber: number; content: string; spans: ReturnType<typeof findOversizedArtifactSpans>; pagination: ReadonlySet<number> }> = [];
    const signaturePages = new Map<string, Set<number>>();

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for oversized-artifact check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      const spans = findOversizedArtifactSpans(content, undefined, pageFormPaints(parsedPdf.pdfLibDoc, pageNumber), pagePropertyMcids(parsedPdf.pdfLibDoc, pageNumber));
      if (spans.length === 0) continue;
      const pagination = paginationShowStarts(parsedPdf.pdfLibDoc, pageNumber, content);
      perPage.push({ pageNumber, content, spans, pagination });

      for (const span of spans) {
        if (!span.hasPathOps || !span.hasCurves) continue;
        if (findRealTextSegmentsInSpan(content, span, pagination).length > 0) continue;
        if (spanUsesInheritedColour(content, span)) continue;
        const signature = content.slice(span.contentStart, span.closeOpStart).replace(/\s+/g, ' ').trim();
        if (!signaturePages.has(signature)) signaturePages.set(signature, new Set());
        signaturePages.get(signature)!.add(pageNumber);
      }
    }

    // Second pass: classify using the now-complete cross-page signature
    // table.
    for (const { pageNumber, content, spans, pagination } of perPage) {
      // Tier 1 (geometric, no AI cost): a complex span with no real text
      // inside it is "confirmed decorative, nothing swallowed" -- and this
      // issue need not even be reported for it -- when it has no curves at
      // all (straight-line/rectangle geometry only, the exact same signal
      // already trusted elsewhere in this file for UNTAGGED-CONTENT's own
      // auto-apply gate -- see that method's own doc comment), OR when a
      // curve it does contain recurs identically across
      // RECURRING_SIGNATURE_THRESHOLD+ distinct pages (a confirmed
      // recurring template element, not a one-off diagram). A span that
      // fails both tests is the genuine residual this check exists to
      // protect -- reported as -COMPLEX below for Tier 2 (AI vision
      // judgment, ai-analysis.service.ts) to take a shot at.
      // A span the path-only rule reads as icons only (iconsOnlySpan) is
      // confirmed decorative too: Tier 2 declines it without a vision call
      // (the same rule), so reporting it only re-raised it every round.
      let pathPage: PathOnlyPage | null | undefined;
      const iconsOnlySpan = (span: (typeof spans)[number]): boolean => {
        if (pathPage === undefined) pathPage = readPathOnlyPage(parsedPdf.pdfLibDoc, pageNumber);
        if (!pathPage) return false;
        const verdict = classifyPathOnlyContentRange(parsedPdf.pdfLibDoc, pageNumber, { start: span.contentStart, end: span.closeOpStart }, { page: pathPage, skipArtifacts: false });
        return !!verdict?.decorative && verdict.kinds.length > 0 && verdict.kinds.every((k) => k === 'icon');
      };
      const isConfirmedDecorative = (span: (typeof spans)[number]): boolean => {
        // Text that is all page numbers and running heads (artifact-pagination.ts) is page furniture,
        // never freed. A simple span holding only that has nothing to report; a complex one still has its
        // drawing judged below, as if it had no text, so a real diagram behind a page number stays reported.
        const paginationOnly = isPaginationOnlySpan(content, span, pagination);
        if (!span.hasPathOps) return paginationOnly; // not a complex span at all
        if (!paginationOnly && findRealTextSegmentsInSpan(content, span).length > 0) return false; // real content -- not this tier's concern
        if (!span.hasCurves) return true;
        const signature = content.slice(span.contentStart, span.closeOpStart).replace(/\s+/g, ' ').trim();
        const pages = signaturePages.get(signature);
        if (pages && pages.size >= RECURRING_SIGNATURE_THRESHOLD) return true;
        return iconsOnlySpan(span);
      };

      // A span that is a reported hidden drawing's art is that issue's, not this one's.
      const drawn = hiddenDrawingSpans.get(pageNumber);
      const remainingSpans = spans.filter((s) => !isConfirmedDecorative(s) && !drawn?.has(s.contentStart));
      if (remainingSpans.length === 0) continue; // every span on this page is either simple-and-fine or Tier-1-confirmed decorative

      const hasPathOps = remainingSpans.some((s) => s.hasPathOps);
      const totalOps = remainingSpans.reduce((sum, s) => sum + s.opCount, 0);

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: hasPathOps ? 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX' : 'ARTIFACT-SWALLOWS-CONTENT',
        message: `${remainingSpans.length} /Artifact span(s) on this page are far larger than a legitimate decorative header/footer (${totalOps} content operation(s) total) -- likely swallowing real, never-tagged content` +
          (hasPathOps ? ', including vector graphics (needs manual review to confirm the real-content boundary)' : ''),
        wcagCriteria: ['1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: hasPathOps
          ? 'Review this page\'s oversized Artifact span(s) manually -- determine where the real content begins and give it its own structure tag.'
          : 'The real content boundary inside this Artifact span will be determined and given its own structure tag.',
        category: 'structure',
        pageNumber,
        matterhornCheckpoint: '01-005',
        matterhornHow: 'M',
        // The reported spans (artifactSpanKey), so analysis and apply judge only these, never a span found decorative
        // above or a hidden drawing's art.
        ...(hasPathOps ? { element: JSON.stringify(remainingSpans.map((sp) => artifactSpanKey(content, sp))) } : {}),
      }));
    }

    return issues;
  }

  /**
   * A drawing whose art is /Artifact (outside any MCID) while its labels, or the Figure it lies in, are tagged
   * (hidden-drawing.ts): the structure tree has the labels, or the Figure, without the drawing. One issue per page,
   * its drawings' boxes and paint counts in `element`, for the Tier 2 vision check (ai-analysis.service.ts) and the
   * fix that wraps each drawing with its labels (pdf-structure-writer.service.ts's fixHiddenDrawingAsFigure). Art of
   * the same size and paint count on RECURRING_PAGES or more pages is recurring decoration (a page-size dot backdrop,
   * say) and is left out, as validateArtifactSwallowsContent leaves out recurring curved spans. Also returns, per
   * page, the content offsets of the reported drawings' Artifact spans, so validateArtifactSwallowsContent doesn't
   * report them again.
   */
  private validateHiddenDrawings(parsedPdf: ParsedPDF): { issues: AuditIssue[]; spanStartsByPage: Map<number, Set<number>> } {
    const issues: AuditIssue[] = [];
    const spanStartsByPage = new Map<number, Set<number>>();
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch {
      return { issues, spanStartsByPage };
    }
    const perPage: HiddenDrawing[][] = [];
    const signaturePages = new Map<string, Set<number>>();
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const drawings = findHiddenDrawings(parsedPdf.pdfLibDoc, pageNumber);
      if (drawings.length === 0) continue;
      perPage.push(drawings);
      for (const d of drawings) {
        const pages = signaturePages.get(d.signature) ?? new Set<number>();
        pages.add(pageNumber);
        signaturePages.set(d.signature, pages);
      }
    }
    for (const drawings of perPage) {
      const kept = drawings.filter((d) => (signaturePages.get(d.signature)?.size ?? 0) < RECURRING_PAGES);
      if (kept.length === 0) continue;
      const pageNumber = kept[0].pageNumber;
      spanStartsByPage.set(pageNumber, new Set(kept.flatMap((d) => d.spans.map((s) => s.contentStart))));
      const hosts = [...new Set(kept.map((d) => d.host.kind))].join(', ');
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: HIDDEN_DRAWING_CODE,
        message: `${kept.length} drawing(s) on this page are marked /Artifact while their labels or Figure are tagged (${hosts}) -- the structure tree has the labels without the drawing`,
        wcagCriteria: ['1.1.1', '1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: 'Check the drawing; if it is informative, its art and labels are wrapped into one Figure for the alt-text pipeline to describe.',
        category: 'structure',
        pageNumber,
        // Real content marked as artifact.
        matterhornCheckpoint: '01-002',
        matterhornHow: 'H',
        // Each drawing's identity (rounded box, paint count), for re-matching at analysis and apply time.
        element: JSON.stringify(kept.map(hiddenDrawingKey)),
      }));
    }
    return { issues, spanStartsByPage };
  }

  /**
   * Validates for real letters an authoring tool mis-marked `/Artifact`
   * immediately beside an already-correctly-tagged `/Span <</ActualText>>`
   * sibling -- see findArtifactWrappedActualTextSiblings's own doc comment
   * for the full defect (confirmed real on T1:
   * Adobe InDesign's export splits a running-header word letter-by-letter,
   * and the letters whose decorative/swash glyph substitution it couldn't
   * resolve back to Unicode at export time got `/Artifact` instead of the
   * `ActualText` fallback its OTHER letters correctly got -- 991
   * occurrences, 156 pages, closely matching a real PAC UA report's own
   * 1133 "Text object not tagged" errors on the same document). Reported
   * one issue per page, aggregating every occurrence on it, same
   * convention as validateArtifactSwallowsContent above.
   *
   * Deterministic and auto-fix-eligible without any AI judgment call --
   * see ai-analysis.service.ts's own ARTIFACT_HIDES_ACTUALTEXT_SIBLING_CODES
   * doc comment.
   */
  private validateArtifactHidesActualText(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for Artifact-hides-ActualText check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for Artifact-hides-ActualText check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      const candidates = findArtifactWrappedActualTextSiblings(content);
      if (candidates.length === 0) continue;

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'ARTIFACT-HIDES-ACTUALTEXT-SIBLING',
        message: `${candidates.length} letter(s) on this page are marked /Artifact (invisible to assistive technology) immediately beside an already-tagged /Span <</ActualText>> sibling spelling the rest of the same word -- real heading/running-header text is being silently dropped from the accessible structure`,
        wcagCriteria: ['1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: 'Each letter will be retagged as /Span <</ActualText>>, matching how its own already-tagged siblings in the same word are written.',
        category: 'structure',
        pageNumber,
        matterhornCheckpoint: '01-005',
        matterhornHow: 'M',
      }));
    }

    return issues;
  }

  /**
   * Validates for `/Span <</ActualText>>` content with no real `/MCID` --
   * real text sitting in the content stream with no struct-tree
   * reachability at all. The ACTUAL fix for the defect
   * validateArtifactHidesActualText targets: confirmed live on
   * T1 AFTER that earlier check's own fix
   * (PR #780) shipped and deployed -- a fresh PAC run on the remediated
   * output still reported "Text object not tagged" on the exact same
   * running-header text, because `/Span <</ActualText>>` with no
   * `/MCID` is just as invisible to PDF/UA conformance checking as
   * `/Artifact` is. See findActualTextRunsMissingMcid's own doc comment
   * for the full defect and why this check (not the earlier one) is
   * what actually needs to run a real fix.
   *
   * Reported one issue per page, aggregating every occurrence on it,
   * same convention as every other check in this file.
   */
  private validateActualTextMissingMcid(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for ActualText-missing-MCID check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for ActualText-missing-MCID check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      const runs = findActualTextRunsMissingMcid(content);
      if (runs.length === 0) continue;

      const totalFragments = runs.reduce((sum, r) => sum + r.mcidInsertPoints.length, 0);
      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'ACTUALTEXT-MISSING-MCID',
        message: `${totalFragments} /Span <</ActualText>> fragment(s) in ${runs.length} run(s) on this page have no real /MCID -- invisible to the structure tree even though a screen reader reading the content stream directly would announce them correctly`,
        wcagCriteria: ['1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: 'Each run will be given a real /MCID per fragment, reachable via /ParentTree from a new /Span structure element.',
        category: 'structure',
        pageNumber,
        matterhornCheckpoint: '01-005',
        matterhornHow: 'M',
      }));
    }

    return issues;
  }

  /**
   * Detects content wrapped in Adobe InDesign's own non-standard
   * `/PlacedPDF` marked-content tag -- used for vector art "placed" into
   * the layout from an external file (Illustrator logos, hand-drawn
   * elements, diagrams). Confirmed live on T4.pdf: 56 of
   * 124 pages, 77 top-level spans, and in EVERY instance the tag's own
   * properties reference (e.g. `/MC0`) resolves to `<< /Metadata ... >>` --
   * InDesign's own provenance metadata for the placed object, never an
   * `/MCID`. With no MCID, this content has no possible path into the
   * structure tree via /ParentTree -- it LOOKS tagged (a real BDC/EMC
   * wrapper exists) to any check that only verifies "is there an existing
   * tag" (which is exactly why findUntaggedPathRuns's own "any existing
   * BDC/BMC counts as already handled" design -- correct for every OTHER
   * untagged-content shape this file checks -- silently misses it), but
   * it's exactly as inaccessible as bare content. PAC correctly reports
   * every path/text object inside it as "not tagged".
   *
   * Reported against 01-005, same checkpoint as the other genuinely-
   * untagged-content shapes in this file -- PAC itself reports this shape
   * identically to bare content, since the root cause (unreachable from
   * the structure tree) is the same.
   *
   * Only blocks with untagged drawable content are reported. A block whose
   * contents already include MCID-tagged content (an auto-tagger tagged the
   * text of a placed text panel, leaving the wrapper) is not: retagging it
   * as a Figure would nest every one of those sequences inside the Figure's
   * own MCID. A block whose drawing all sits under a nested /Artifact, or
   * that draws nothing, is not untagged either. See placed-pdf-content.ts.
   */
  private validatePlacedPdfContent(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    let pageCount: number;
    try {
      pageCount = parsedPdf.pdfLibDoc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for /PlacedPDF check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for /PlacedPDF check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      const found = findPlacedPdfSpans(content);
      if (found.length === 0) continue;
      let props: Map<string, number | null> | null = null;
      try {
        props = pagePropertyMcids(parsedPdf.pdfLibDoc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not read page ${pageNumber} /Properties for /PlacedPDF check: ${err instanceof Error ? err.message : String(err)}`);
      }
      const spans = found.filter(span => {
        const held = placedPdfSpanContent(content, span, name => props?.get(name) ?? null);
        return held.taggedSequences === 0 && held.untaggedDrawableOps > 0;
      });
      if (spans.length === 0) continue;

      issues.push(this.createIssue({
        source: 'pdf-structure',
        severity: 'serious',
        code: 'PLACEDPDF-NOT-TAGGED',
        message: `${spans.length} /PlacedPDF region(s) on this page carry no real MCID and are unreachable from the structure tree -- producer-authored placed artwork (Adobe InDesign) that was never given accessibility tagging`,
        wcagCriteria: ['1.3.1'],
        location: `Page ${pageNumber}`,
        suggestion: 'Each region will be retagged as a real /Figure structure element, wired into the document flow; alt text follows via the normal missing-alt-text review.',
        category: 'structure',
        pageNumber,
        matterhornCheckpoint: '01-005',
        matterhornHow: 'M',
      }));
    }

    return issues;
  }

  private hasPdfUaIdentifier(parsedPdf: ParsedPDF): boolean {
    try {
      const metadataRef = parsedPdf.pdfLibDoc.catalog.get(PDFName.of('Metadata'));
      if (!metadataRef) return false;
      const stream = parsedPdf.pdfLibDoc.context.lookup(metadataRef) as { contents?: Uint8Array };
      if (!stream?.contents) return false;
      const xmp = Buffer.from(stream.contents).toString('utf8');
      return xmp.includes('pdfuaid:part');
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read XMP for PDF/UA identifier check: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Create an audit issue with auto-incremented ID
   *
   * @param data - Issue data without ID
   * @returns Complete audit issue
   */
  /**
   * Structure-tree reference integrity (new, added after a real live
   * incident -- X1.pdf's remediated output had 3 struct
   * elements silently dropped by pdf-lib's own loader, with the parent's
   * own /K array, /ParentTree's Nums entries, and a surviving child's /P
   * all left pointing at objects that no longer existed. No check anywhere
   * in this file (or anywhere else in the audit pipeline) could see that --
   * it was only caught because an external tool, PAC 2026, hard-crashed on
   * it ("Invalid kid in structure element"). This closes that blind spot.
   *
   * Deliberately scoped to the common case: /ParentTree with a direct
   * top-level /Nums array (confirmed the real shape on the actual incident
   * document). A number tree using intermediate /Kids nodes instead of a
   * flat /Nums is rare in practice for a single-document /ParentTree and is
   * skipped rather than guessed at -- same "bail rather than guess"
   * discipline as the rest of this codebase's structure-tree code.
   */
  private validateStructTreeReferenceIntegrity(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    const doc: PDFDocument = parsedPdf.pdfLibDoc;
    const context = doc.context;

    let structTreeRoot: PDFDict | undefined;
    try {
      const catalog = doc.catalog;
      const raw = context.lookup(catalog.get(PDFName.of('StructTreeRoot')));
      if (raw instanceof PDFDict) structTreeRoot = raw;
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not resolve /StructTreeRoot for reference-integrity check: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!structTreeRoot) return issues;

    const seen = new Set<string>();

    const describeElement = (dict: PDFDict, fallback: string): string => {
      const s = dict.get(PDFName.of('S'));
      const role = s instanceof PDFName ? s.asString().replace(/^\//, '') : 'element';
      return `${role} structure element (${fallback})`;
    };

    const walkKids = (kRaw: unknown, parentDesc: string, parentPageNumber: number | undefined): void => {
      const resolved = kRaw instanceof PDFRef ? context.lookup(kRaw) : kRaw;
      const entries = resolved instanceof PDFArray
        ? Array.from({ length: resolved.size() }, (_, i) => resolved.get(i))
        : [kRaw];

      for (let idx = 0; idx < entries.length; idx++) {
        const entry = entries[idx];
        if (!(entry instanceof PDFRef)) continue; // bare MCID integers are always leaves, nothing to resolve
        const child = context.lookup(entry);
        if (child === undefined) {
          issues.push(this.createIssue({
            source: 'pdf-structure',
            severity: 'critical',
            code: 'STRUCTURE-DANGLING-REFERENCE',
            message: `${parentDesc}'s Kids array references object ${entry.toString()} at index ${idx}, which does not exist`,
            wcagCriteria: ['1.3.1'],
            location: parentDesc,
            suggestion: 'Remove this dangling reference from the structure element\'s /K array, or restore the missing object. External conformance tools (e.g. PAC) can refuse to open a document with this defect.',
            category: 'structure',
            pageNumber: parentPageNumber ?? 1,
          }));
          continue;
        }
        if (!(child instanceof PDFDict)) continue; // MCR/OBJR leaf dicts -- not walked further

        const childTag = entry.toString();
        if (seen.has(childTag)) continue; // cycle guard
        seen.add(childTag);

        const pgRaw = child.get(PDFName.of('Pg'));
        const pg = pgRaw instanceof PDFRef ? context.lookup(pgRaw) : undefined;
        const pageNumber = pg instanceof PDFDict ? this.resolvePageNumber(doc, pgRaw as PDFRef) : parentPageNumber;

        const parentRaw = child.get(PDFName.of('P'));
        if (parentRaw instanceof PDFRef && context.lookup(parentRaw) === undefined) {
          issues.push(this.createIssue({
            source: 'pdf-structure',
            severity: 'critical',
            code: 'STRUCTURE-DANGLING-REFERENCE',
            message: `${describeElement(child, childTag)}'s /P (parent) points at object ${parentRaw.toString()}, which does not exist`,
            wcagCriteria: ['1.3.1'],
            location: describeElement(child, childTag),
            suggestion: 'This element is orphaned from the structure tree. Re-parent it to a valid ancestor or remove it.',
            category: 'structure',
            pageNumber: pageNumber ?? 1,
          }));
        }

        const childK = child.get(PDFName.of('K'));
        if (childK !== undefined) walkKids(childK, describeElement(child, childTag), pageNumber);
      }
    };

    try {
      const rootK = structTreeRoot.get(PDFName.of('K'));
      if (rootK !== undefined) walkKids(rootK, 'StructTreeRoot', undefined);
    } catch (err) {
      logger.warn(`[PDFStructureValidator] Structure-tree walk failed during reference-integrity check: ${err instanceof Error ? err.message : String(err)}`);
    }

    // /ParentTree: only the common flat-/Nums shape (see this method's own
    // doc comment for why intermediate /Kids nodes are skipped).
    try {
      const parentTreeRaw = structTreeRoot.get(PDFName.of('ParentTree'));
      const parentTree = parentTreeRaw instanceof PDFRef ? context.lookup(parentTreeRaw) : parentTreeRaw;
      if (parentTree instanceof PDFDict) {
        const numsRaw = parentTree.get(PDFName.of('Nums'));
        const nums = numsRaw instanceof PDFRef ? context.lookup(numsRaw) : numsRaw;
        if (nums instanceof PDFArray) {
          for (let i = 0; i + 1 < nums.size(); i += 2) {
            const keyObj = nums.get(i);
            const valueRaw = nums.get(i + 1);
            const value = valueRaw instanceof PDFRef ? context.lookup(valueRaw) : valueRaw;
            const perPageRefs = value instanceof PDFArray
              ? Array.from({ length: value.size() }, (_, j) => value.get(j))
              : [value];
            const structParentsKey = keyObj instanceof PDFNumber ? keyObj.asNumber() : undefined;
            const pageNumber = structParentsKey !== undefined
              ? this.resolvePageByStructParents(doc, structParentsKey)
              : undefined;

            for (const ref of perPageRefs) {
              if (ref instanceof PDFRef && context.lookup(ref) === undefined) {
                issues.push(this.createIssue({
                  source: 'pdf-structure',
                  severity: 'critical',
                  code: 'STRUCTURE-DANGLING-REFERENCE',
                  message: `/ParentTree entry (StructParents ${structParentsKey ?? '?'}) references object ${ref.toString()}, which does not exist`,
                  wcagCriteria: ['1.3.1'],
                  location: pageNumber ? `Page ${pageNumber}` : '/ParentTree',
                  suggestion: 'Content on this page is marked as belonging to a structure element that no longer exists. Remove or re-tag the corresponding marked-content sequence.',
                  category: 'structure',
                  pageNumber: pageNumber ?? 1,
                }));
              }
            }
          }
        }
      }
    } catch (err) {
      logger.warn(`[PDFStructureValidator] /ParentTree walk failed during reference-integrity check: ${err instanceof Error ? err.message : String(err)}`);
    }

    return issues;
  }

  /**
   * Content-stream operator well-formedness -- added after a real live
   * incident: X1.pdf had a malformed `rg` operator (wrong
   * operand count) on one page, left behind by an old, failed color-
   * contrast fix whose revert never completed. Nothing in this pipeline
   * could see it -- only PAC 2026's own strict content-stream parser
   * caught it ("'rg' operator must have 3 operand(s)"). This closes that
   * same class of blind spot.
   *
   * Deliberately narrow: not a general content-stream grammar validator
   * (that needs real string/array/dict lexing to be correct against
   * arbitrary third-party-authored operators) -- scoped instead to the
   * small, fixed set of operators THIS codebase's own remediation code
   * actually writes (pdf-contrast-writer.service.ts's spliceColorFix,
   * pdf-contrast-backplate.ts's spliceBackplate, pdf-structure-writer.
   * service.ts's element-creation helpers), since that's the real risk
   * surface the incident came from. Checks operand COUNT only, not operand
   * values -- exactly the defect shape PAC flagged and this incident
   * produced.
   *
   * CORRECTION (real incident, confirmed live 2026-11-21): the original
   * version of this check tokenized via a naive `content.split(/\s+/)`,
   * with no awareness of PDF string-literal boundaries at all. All 14
   * "malformed operator" issues found across T3, X7
   * and X5 were false positives of the exact same shape:
   * ordinary English words ending in a letter sequence that collides with
   * a tracked operator name ('...pedaling', '...peak', '...prepare', '6
   * cm proximal') inside a Tj/TJ string literal, where the raw bytes use
   * PDF32000 7.3.4.2's own string-literal line-continuation escape
   * (REVERSE SOLIDUS immediately followed by an end-of-line, which
   * renders as NO character at all) to wrap the string across a raw line
   * boundary -- e.g. "pedalin\<CR>g c)". A whitespace split treats that
   * escaped EOL as a token boundary, isolating "g" as if it were its own
   * standalone operator with zero preceding numeric operands. Now
   * tokenizes with the real, shared content-stream tokenizer (already
   * used by Seam C) instead, which keeps an entire string literal as one
   * 's'-type token -- operator-name-like substrings inside a string can
   * never be emitted as their own token, eliminating this false-positive
   * class by construction rather than special-casing the escape.
   */
  private validateContentStreamWellFormedness(parsedPdf: ParsedPDF): AuditIssue[] {
    const issues: AuditIssue[] = [];
    const doc = parsedPdf.pdfLibDoc;
    let pageCount: number;
    try {
      pageCount = doc.getPageCount();
    } catch (err) {
      logger.debug(`[PDFStructureValidator] Could not read page count for content-stream well-formedness check: ${err instanceof Error ? err.message : String(err)}`);
      return issues;
    }

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let content: string | null;
      try {
        content = decodePageContent(doc, pageNumber);
      } catch (err) {
        logger.debug(`[PDFStructureValidator] Could not decode page ${pageNumber} for content-stream well-formedness check: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!content) continue;

      // Real, proper content-stream tokenizer (already shared with Seam C),
      // not a naive content.split(/\s+/) -- see this method's own doc
      // comment below for why a whitespace split false-positives on any
      // ordinary word ending in 'g'/'k'/'cm', or "re", shown via Tj/TJ.
      const tokens = tokenizeContentStream(content);

      // Marked content that does not balance (marked-content-balance.ts): a
      // BMC/BDC never closed hides the rest of the page inside it, which
      // the Artifact-nesting check (findTaggedContentInsideArtifact) cannot
      // see, since nothing is nested inside the sequence, only left in it.
      // Its own pass: it skips inline-image data before tokenizing. Not on a
      // page with a /Contents segment that could not be decoded: the missing
      // segment may hold the EMCs (or BMCs) that balance it, as the write
      // guard in writePageContent already assumes.
      const balance = markedContentBalance(content);
      if (imbalanceOf(balance) > 0 && !pageContentDecodeIncomplete(doc, pageNumber)) {
        const parts: string[] = [];
        if (balance.unclosed > 0) parts.push(`${balance.unclosed} marked-content sequence(s) (BMC/BDC) never closed by EMC`);
        if (balance.strayCloses > 0) parts.push(`${balance.strayCloses} EMC operator(s) with no sequence open`);
        issues.push(this.createIssue({
          source: 'pdf-structure',
          severity: 'critical',
          code: MARKED_CONTENT_UNBALANCED_CODE,
          message: `Page ${pageNumber}: ${parts.join('; ')} (${balance.opens} opened, ${balance.closes} closed)`,
          wcagCriteria: ['1.3.1'],
          location: `Page ${pageNumber}`,
          suggestion: 'The page\'s marked content does not balance: an unclosed sequence (an Artifact, most often) takes in everything after it on the page, hiding it from assistive technology. Needs manual review and a targeted repair of the content stream.',
          category: 'structure',
          pageNumber,
        }));
      }

      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].t !== 'op') continue;
        const expected = CONTENT_STREAM_OPERATOR_OPERAND_COUNTS[tokens[i].v];
        if (expected === undefined) continue;

        let j = i - 1;
        let actual = 0;
        while (j >= 0 && tokens[j].t === 'n') {
          actual++;
          j--;
        }
        if (actual === expected) continue;

        const snippet = tokens.slice(Math.max(0, i - 6), i + 2).map((t) => t.v).join(' ');
        issues.push(this.createIssue({
          source: 'pdf-structure',
          severity: 'critical',
          code: 'CONTENT-STREAM-MALFORMED-OPERATOR',
          message: `Page ${pageNumber}: '${tokens[i].v}' operator has ${actual} preceding numeric operand(s), expected ${expected} -- near "...${snippet}..."`,
          wcagCriteria: ['1.3.1'],
          location: `Page ${pageNumber}`,
          suggestion: 'This content stream has a malformed operator invocation. External conformance tools (e.g. PAC) can refuse to open a document with this defect. Needs manual review and a targeted repair -- no safe automated fix exists for arbitrary malformed syntax.',
          category: 'structure',
          pageNumber,
        }));
      }
    }

    return issues;
  }

  private resolvePageNumber(doc: PDFDocument, pageRef: PDFRef): number | undefined {
    try {
      const pages = doc.getPages();
      for (let i = 0; i < pages.length; i++) {
        if (pages[i].ref.toString() === pageRef.toString()) return i + 1;
      }
    } catch {
      /* fall through */
    }
    return undefined;
  }

  private resolvePageByStructParents(doc: PDFDocument, structParents: number): number | undefined {
    try {
      const pages = doc.getPages();
      for (let i = 0; i < pages.length; i++) {
        const sp = pages[i].node.get(PDFName.of('StructParents'));
        if (sp instanceof PDFNumber && sp.asNumber() === structParents) return i + 1;
      }
    } catch {
      /* fall through */
    }
    return undefined;
  }

  private createIssue(data: Omit<AuditIssue, 'id'>): AuditIssue {
    return {
      id: uuidv4(),
      ...data,
    };
  }

  /**
   * Calculate summary counts by severity
   *
   * @param issues - Array of issues
   * @returns Summary with counts
   */
  private calculateSummary(issues: AuditIssue[]): StructureValidationResult['summary'] {
    return {
      critical: issues.filter(i => i.severity === 'critical').length,
      serious: issues.filter(i => i.severity === 'serious').length,
      moderate: issues.filter(i => i.severity === 'moderate').length,
      minor: issues.filter(i => i.severity === 'minor').length,
      total: issues.length,
    };
  }
}

export const pdfStructureValidator = new PDFStructureValidator();
