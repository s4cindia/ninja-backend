/**
 * PDF Heading-Plan Plausibility Validator
 *
 * Runs heading-plan.ts's two plausibility checks (checkDepthOverflow,
 * checkHeadingVolume) against the document's OWN CURRENT tagged headings --
 * the actual result sitting in the structure tree right now, not a
 * prediction from the plan alone. Manual disposition only:
 * HEADING-PLAN-IMPLAUSIBLE never auto-fixes -- there is no safe automatic
 * cap to apply (the plan already ran as intended; this is a signal that the
 * result needs a human look, not a different level to retry).
 *
 * Needs the job's stored heading plan to have anything to compare against
 * (peekHeadingPlan -- never builds one here, an audit pass for a job that
 * hasn't reached a remediation round yet should not take on a full
 * parse-and-build's cost). No plan stored yet: nothing to flag, not an error.
 */

import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { structureAnalyzerService } from '../structure-analyzer.service';
import { evaluateHeadingPlanPlausibility, headingKey, type HeadingPlan, type SourceHeadingEntry } from '../heading-plan';
import { logger } from '../../../lib/logger';

export interface HeadingPlanPlausibilityValidationResult {
  issues: AuditIssue[];
  metadata: { fired: boolean };
}

class PdfHeadingPlanPlausibilityValidator {
  async validate(parsedPdf: ParsedPDF, plan: HeadingPlan | null): Promise<HeadingPlanPlausibilityValidationResult> {
    if (!plan) return { issues: [], metadata: { fired: false } };

    // getHeadingsOnly's own structure-tree walk, not collectHeadingStyleData:
    // confirmed on a real corpus title (QC regression tooling, 2026-12-17)
    // that collectHeadingStyleData's pdfjs-struct-tree walk can find only a
    // handful of /P candidates and zero existing headings on a document
    // getHeadingsOnly correctly reads over two thousand headings from --
    // collectHeadingStyleData is tuned for style-CANDIDATE collection
    // (bbox/font-map-dependent), not a reliable whole-document heading
    // census, and silently returning empty counts would make both
    // plausibility checks below never fire regardless of how implausible
    // the real structure is.
    //
    // getHeadingsOnly itself falls back to a font-size/bold text heuristic
    // (isFromTags: false on every entry) whenever the document has no real
    // tagged headings yet -- confirmed on the same real corpus title: the
    // heuristic invented a plausible-looking 2,107-heading census purely
    // from running text (author bylines, repeated "References" footers,
    // run-in bold lead-ins) on a document real tags later showed had a
    // completely different, much smaller real structure once actually
    // tagged. Only real tags (isFromTags: true) are reliable enough to
    // judge plausibility against; with none, there is nothing trustworthy
    // to evaluate, not evidence of an implausible-but-absent structure.
    const { headings } = await structureAnalyzerService.getHeadingsOnly(parsedPdf);
    // h.text/h.pageNumber feed checkDepthOverflow's per-item bookmark match
    // -- see that function's own "Known limitation" doc comment
    // (heading-plan.ts) for why a placeholder title or an inherited page
    // number here just means this heading matches nothing, not a false
    // match.
    const taggedHeadings: SourceHeadingEntry[] = [];
    for (const h of headings) {
      if (!h.isFromTags) continue;
      taggedHeadings.push({ page: h.pageNumber, key: headingKey(h.text), level: h.level });
    }
    if (taggedHeadings.length === 0) return { issues: [], metadata: { fired: false } };

    const result = evaluateHeadingPlanPlausibility(plan, taggedHeadings, plan.openers.length);
    if (!result.anyFired) return { issues: [], metadata: { fired: false } };

    const reasons: string[] = [];
    if (result.depthOverflow.fires) {
      reasons.push(
        `a heading on page ${result.depthOverflow.contradictingPage} doesn't match the level the ` +
          `document's own outline implies for that same bookmarked item`,
      );
    }
    if (result.headingVolume.fires) {
      reasons.push(
        `${result.headingVolume.headingsPerOpener.toFixed(1)} headings per chapter opener ` +
          `(${result.headingVolume.totalHeadings} headings across ${result.headingVolume.openerCount} openers), ` +
          `above the plausibility threshold of ${result.headingVolume.threshold}/opener`,
      );
    }
    const message = `The heading structure does not look plausible for this document: ${reasons.join('; ')}.`;
    logger.warn(`[PdfHeadingPlanPlausibilityValidator] ${message}`);

    const issue: AuditIssue = {
      id: 'heading-plan-implausible-1',
      source: 'pdf-heading-plan-plausibility',
      severity: 'moderate',
      code: 'HEADING-PLAN-IMPLAUSIBLE',
      message,
      wcagCriteria: ['1.3.1'],
      location: 'Document',
      suggestion: 'Review the heading structure manually -- no automatic fix is safe here.',
      category: 'structure',
      triage: { disposition: 'manual', method: 'heuristic', confidence: 0 },
    };
    return { issues: [issue], metadata: { fired: true } };
  }
}

export const pdfHeadingPlanPlausibilityValidator = new PdfHeadingPlanPlausibilityValidator();
