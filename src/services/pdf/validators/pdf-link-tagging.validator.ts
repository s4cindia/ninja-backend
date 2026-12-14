/**
 * PDF Link Tagging Validator -- the real Matterhorn 28-011 and 28-001 checks
 * for EXISTING Link annotations.
 *
 * LINK-ANNOT-NOT-IN-LINK-TAG (28-011, "A link annotation is not nested within
 * a Link tag"): every /Link annotation on a page must be the target of an
 * /OBJR whose owning structure element resolves (through /RoleMap) to Link.
 * An annotation no OBJR points at, or one owned by a non-Link element, fails.
 * This covers every Link annotation in the document, so 28-011 is Ninja-
 * testable (pac-report.service.ts). Untagged documents (no /StructTreeRoot)
 * get ONE document-level issue with the count rather than one per link.
 *
 * LINK-ANNOT-READING-ORDER (28-001, "An annotation is not in correct reading
 * order", a Human condition): a Link element whose only kids are /OBJR
 * entries holds none of the link's visible content, so the text a reader
 * hears and the link they can activate sit in different places in the
 * reading order. Auto-taggers that append link elements at the end of the
 * document produce exactly this shape. Reported per annotation, moderate.
 *
 * Ownership is read from /OBJR kids in the structure tree, which is what
 * 28-011 describes; /StructParent and /ParentTree are not consulted, so a
 * tree whose ParentTree disagrees with its OBJRs is judged by its OBJRs.
 *
 * Text that could be a link but has no annotation is a different, advisory
 * finding -- see pdf-link-completeness.validator.ts.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';
import { AuditIssue } from '../../audit/base-audit.service';
import { PdfParseResult } from '../pdf-comprehensive-parser.service';
import { logger } from '../../../lib/logger';
import { buildPageText, type PdfjsContentItem } from '../links/page-lines';
import { planLinkPlacement } from '../links/link-placement';
import { decodePageContent, mcidSpanFingerprints } from '../pdf-content-stream-io';

const MAX_DEPTH = 200;
const MAX_ROLEMAP_HOPS = 10;
const ANNOT_FLAG_HIDDEN = 2;

interface AnnotOwner {
  role: string;
  /** True when the owning element has any kid other than an /OBJR. */
  hasContent: boolean;
}

const refKey = (ref: PDFRef): string => `${ref.objectNumber} ${ref.generationNumber}`;

function nameOf(value: unknown): string | undefined {
  return value instanceof PDFName ? value.decodeText() : undefined;
}

class PdfLinkTaggingValidator {
  name = 'PdfLinkTaggingValidator';
  private issueCounter = 0;

  /**
   * `ran` is false when the check could not run (no pdf-lib document), so
   * pac-report.service.ts keeps 28-011 UNTESTED instead of a false PASS.
   */
  async validate(parsed: PdfParseResult): Promise<{ ran: boolean; issues: AuditIssue[] }> {
    this.issueCounter = 0;
    const doc = parsed.parsedPdf?.pdfLibDoc;
    if (!doc) {
      logger.warn('[PdfLinkTaggingValidator] No pdf-lib document available -- skipping');
      return { ran: false, issues: [] };
    }
    const issues = this.check(doc, parsed);
    await this.attachPlacementPlans(issues, parsed, doc);
    logger.info(`[PdfLinkTaggingValidator] Found ${issues.length} link tagging issue(s)`);
    return { ran: true, issues };
  }

  /**
   * For each LINK-ANNOT-READING-ORDER issue, where the annotation's text
   * sits in the page's marked content (links/link-placement.ts), so the
   * fixer can move the Link element there. One pdfjs text pass per page
   * that has such an issue. A page that fails leaves its issues without a
   * plan (guidance only); it never fails the audit.
   */
  private async attachPlacementPlans(issues: AuditIssue[], parsed: PdfParseResult, doc: PDFDocument): Promise<void> {
    const pdfjsDoc = parsed.parsedPdf?.pdfjsDoc;
    if (!pdfjsDoc) return;
    const byPage = new Map<number, AuditIssue[]>();
    for (const i of issues) {
      if (i.code !== 'LINK-ANNOT-READING-ORDER' || !i.pageNumber || !i.boundingBox) continue;
      byPage.set(i.pageNumber, [...(byPage.get(i.pageNumber) ?? []), i]);
    }
    for (const [pageNumber, pageIssues] of byPage) {
      let page: Awaited<ReturnType<typeof pdfjsDoc.getPage>> | undefined;
      try {
        page = await pdfjsDoc.getPage(pageNumber);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent({ includeMarkedContent: true });
        const text = buildPageText(content.items as PdfjsContentItem[], viewport.width);
        let streamText: string | null | undefined;
        for (const issue of pageIssues) {
          const b = issue.boundingBox!;
          const plan = planLinkPlacement(text, [b.x, b.pageHeight - b.y - b.height, b.x + b.width, b.pageHeight - b.y]);
          // The fixer declines a whole-MCID plan whose spans changed since.
          if (plan.mode === 'whole-mcid') {
            if (streamText === undefined) streamText = decodePageContent(doc, pageNumber);
            if (streamText) plan.spanFingerprints = mcidSpanFingerprints(streamText, plan.mcids);
          }
          issue.linkPlacementData = plan;
        }
      } catch (err) {
        logger.warn(`[PdfLinkTaggingValidator] Placement plan failed on page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        page?.cleanup();
      }
    }
  }

  /** Exposed for unit tests (the parse result only feeds page sizes). */
  check(doc: PDFDocument, parsed?: Pick<PdfParseResult, 'pages'>): AuditIssue[] {
    const issues: AuditIssue[] = [];
    const structRoot = this.lookupDict(doc, doc.catalog.get(PDFName.of('StructTreeRoot')));
    const owners = structRoot ? this.collectAnnotOwners(doc, structRoot) : null;
    let untaggedLinks = 0;

    doc.getPages().forEach((page, idx) => {
      const pageNumber = idx + 1;
      const annotsRaw = page.node.get(PDFName.of('Annots'));
      const annots = annotsRaw instanceof PDFRef ? doc.context.lookup(annotsRaw) : annotsRaw;
      if (!(annots instanceof PDFArray)) return;
      const size = parsed?.pages[idx] ?? { width: page.getWidth(), height: page.getHeight() };

      for (let annotIndex = 0; annotIndex < annots.size(); annotIndex++) {
        const entry = annots.get(annotIndex);
        const annot = this.lookupDict(doc, entry);
        if (!annot || nameOf(annot.get(PDFName.of('Subtype'))) !== 'Link') continue;
        const flags = annot.get(PDFName.of('F'));
        if (flags instanceof PDFNumber && (flags.asNumber() & ANNOT_FLAG_HIDDEN) !== 0) continue;

        if (!owners) {
          untaggedLinks++;
          continue;
        }
        const ref = entry instanceof PDFRef ? entry : undefined;
        const owner = ref ? owners.get(refKey(ref)) : undefined;
        const annotRef = { annotIndex, objNum: ref?.objectNumber, gen: ref?.generationNumber };
        const box = this.annotBox(annot, size.height);

        if (!owner || owner.role !== 'Link') {
          issues.push({
            id: `link-tagging-${++this.issueCounter}`,
            source: 'link-tagging-validator',
            severity: 'serious',
            code: 'LINK-ANNOT-NOT-IN-LINK-TAG',
            message: owner
              ? `Link annotation is nested in a structure element with role ${owner.role}, not a Link element`
              : 'Link annotation is not referenced from the structure tree (no Link element holds it)',
            wcagCriteria: ['1.3.1', '4.1.2'],
            matterhornCheckpoint: '28-011',
            matterhornHow: 'M',
            location: `Page ${pageNumber}`,
            category: 'links',
            suggestion:
              'Wrap the link annotation in a Link structure element: an /OBJR to the annotation plus the link\'s visible text, placed where that text sits in the reading order.',
            pageNumber,
            ...(box ? { boundingBox: { ...box, pageWidth: size.width, pageHeight: size.height } } : {}),
            linkAnnotRef: annotRef,
          });
          continue;
        }

        if (!owner.hasContent) {
          issues.push({
            id: `link-tagging-${++this.issueCounter}`,
            source: 'link-tagging-validator',
            severity: 'moderate',
            code: 'LINK-ANNOT-READING-ORDER',
            message: 'Link element holds only the annotation, not the link\'s visible text -- the link and its text are read in different places',
            wcagCriteria: ['1.3.2'],
            matterhornCheckpoint: '28-001',
            matterhornHow: 'H',
            location: `Page ${pageNumber}`,
            category: 'links',
            suggestion:
              'Move the Link element to where the link\'s text is in the reading order, and make that text a child of the Link element alongside the annotation\'s /OBJR.',
            pageNumber,
            ...(box ? { boundingBox: { ...box, pageWidth: size.width, pageHeight: size.height } } : {}),
            linkAnnotRef: annotRef,
          });
        }
      }
    });

    if (untaggedLinks > 0) {
      issues.push({
        id: `link-tagging-${++this.issueCounter}`,
        source: 'link-tagging-validator',
        severity: 'serious',
        code: 'LINK-ANNOT-NOT-IN-LINK-TAG',
        message: `${untaggedLinks} link annotation${untaggedLinks === 1 ? ' is' : 's are'} not nested in Link elements (the document has no structure tree)`,
        wcagCriteria: ['1.3.1', '4.1.2'],
        matterhornCheckpoint: '28-011',
        matterhornHow: 'M',
        location: 'Document-wide',
        category: 'links',
        suggestion: 'Tag the document; each link annotation then needs its own Link structure element.',
      });
    }
    return issues;
  }

  /**
   * Maps each annotation (by indirect-object identity) to the structure
   * element whose /K holds an /OBJR pointing at it. Depth-capped and cycle-
   * safe; /RoleMap is followed up to MAX_ROLEMAP_HOPS. When several OBJRs
   * point at one annotation, a Link owner wins over any other (so the
   * result never depends on traversal order), and among Link owners the
   * annotation counts as having content if any of them does.
   */
  private collectAnnotOwners(doc: PDFDocument, structRoot: PDFDict): Map<string, AnnotOwner> {
    const roleMap = this.lookupDict(doc, structRoot.get(PDFName.of('RoleMap')));
    const resolveRole = (raw: string): string => {
      let role = raw;
      for (let hop = 0; hop < MAX_ROLEMAP_HOPS && roleMap; hop++) {
        const next = nameOf(roleMap.get(PDFName.of(role)));
        if (!next || next === role) break;
        role = next;
      }
      return role;
    };

    const owners = new Map<string, AnnotOwner>();
    const visited = new Set<string>();

    const walkElement = (elem: PDFDict, depth: number): void => {
      if (depth > MAX_DEPTH) return;
      const rawRole = nameOf(elem.get(PDFName.of('S')));
      const kidsRaw = elem.get(PDFName.of('K'));
      const kids: unknown[] = [];
      const kidsVal = kidsRaw instanceof PDFRef ? doc.context.lookup(kidsRaw) : kidsRaw;
      if (kidsVal instanceof PDFArray) for (let i = 0; i < kidsVal.size(); i++) kids.push(kidsVal.get(i));
      else if (kidsVal !== undefined) kids.push(kidsRaw);

      const objrTargets: string[] = [];
      let hasContent = false;
      for (const kid of kids) {
        if (kid instanceof PDFNumber) { hasContent = true; continue; }
        const kidDict = this.lookupDict(doc, kid);
        if (!kidDict) continue;
        const type = nameOf(kidDict.get(PDFName.of('Type')));
        if (type === 'OBJR') {
          const obj = kidDict.get(PDFName.of('Obj'));
          if (obj instanceof PDFRef) objrTargets.push(refKey(obj));
          continue;
        }
        if (type === 'MCR') { hasContent = true; continue; }
        // A child structure element counts as content (e.g. a Span or a
        // Figure inside the Link).
        hasContent = true;
        if (kid instanceof PDFRef) {
          const key = refKey(kid);
          if (visited.has(key)) continue;
          visited.add(key);
        }
        walkElement(kidDict, depth + 1);
      }
      if (rawRole) {
        const role = resolveRole(rawRole);
        for (const key of objrTargets) {
          const prev = owners.get(key);
          if (!prev || (role === 'Link' && prev.role !== 'Link')) owners.set(key, { role, hasContent });
          else if (role === 'Link' && prev.role === 'Link') prev.hasContent = prev.hasContent || hasContent;
        }
      }
    };

    walkElement(structRoot, 0);
    return owners;
  }

  private lookupDict(doc: PDFDocument, value: unknown): PDFDict | undefined {
    const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
    return resolved instanceof PDFDict ? resolved : undefined;
  }

  /** /Rect (bottom-left origin) to AuditIssue.boundingBox (top-left origin). */
  private annotBox(annot: PDFDict, pageHeight: number): { x: number; y: number; width: number; height: number } | null {
    const rect = annot.get(PDFName.of('Rect'));
    if (!(rect instanceof PDFArray) || rect.size() !== 4) return null;
    const n = [0, 1, 2, 3].map((i) => {
      const v = rect.get(i);
      return v instanceof PDFNumber ? v.asNumber() : null;
    });
    if (n.some((v) => v === null)) return null;
    const [x1, y1, x2, y2] = n as number[];
    const llx = Math.min(x1, x2);
    const urx = Math.max(x1, x2);
    const lly = Math.min(y1, y2);
    const ury = Math.max(y1, y2);
    return { x: llx, y: pageHeight - ury, width: urx - llx, height: ury - lly };
  }
}

export const pdfLinkTaggingValidator = new PdfLinkTaggingValidator();
