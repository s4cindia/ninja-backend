/**
 * Defence-in-depth regression for collectHeadingStyleData/
 * walkForCandidatesAndHeadings: a /H1-/H6 nested directly inside a /P.
 *
 * See heading-in-paragraph.ts's own header for the full real-world shape
 * (confirmed on T2/T3/T6): reading-order-float.ts's own fixer relocated a
 * heading into a /P before it learned to decline that destination, and the
 * heading survived there, still correctly tagged /Hn. Before this fix,
 * walkForCandidatesAndHeadings treated every /P as a leaf (PDF32000-1:2008
 * §14.8.4.3 says a /P never legally nests another /P, so it never used to
 * recurse past one) and so never saw a heading hiding inside one -- making
 * it invisible to applyHeadingPlan's relevel walk downstream, the actual
 * coverage gap this closes. heading-in-paragraph.ts's own fixer heals the
 * existing damage; this is the second, independent line of defence -- a
 * heading in this exact shape must still be found even before (or without)
 * that fixer running.
 *
 * Fixture strategy: same real-tagged-PDF approach as
 * pdf-heading-style-mismatch.validator.test.ts (buildStructTreeFromZones
 * gives real, pdfjs-extractable font sizes and text against real MCID-
 * marked content -- a plain pdf-lib struct tree can't). Two ordinary
 * 'paragraph' zones are built first (each becomes a real, independently
 * extractable /P), then one is converted to /H1 and spliced directly into
 * the other's own /K -- reproducing the confirmed real defect shape without
 * depending on any of the zone-tagger's own heading-detection heuristics.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, rgb, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber } from 'pdf-lib';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { collectHeadingStyleData } from '../../../../src/services/pdf/heading-style-classifier';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';

const PAGE_WIDTH = 2400;
const PAGE_HEIGHT = 792;

interface Line { text: string; y: number; size: number }

function zoneForLine(line: Line): OrderableZone {
  return {
    pageNumber: 1,
    zoneType: 'paragraph',
    bbox: { x: 40, y: PAGE_HEIGHT - line.y - line.size * 0.75, w: PAGE_WIDTH - 80, h: line.size * 1.5 },
  };
}

function firstMcidOf(doc: PDFDocument, dict: PDFDict): number | null {
  const resolve = (v: unknown): unknown => (v instanceof PDFRef ? doc.context.lookup(v) : v);
  const k = resolve(dict.get(PDFName.of('K')));
  const fromItem = (item: unknown): number | null => {
    const resolved = resolve(item);
    if (resolved instanceof PDFNumber) return resolved.asNumber();
    if (resolved instanceof PDFDict) {
      const mcid = resolved.get(PDFName.of('MCID'));
      return mcid instanceof PDFNumber ? mcid.asNumber() : null;
    }
    return null;
  };
  if (k instanceof PDFArray) {
    for (const item of k.asArray()) {
      const m = fromItem(item);
      if (m !== null) return m;
    }
    return null;
  }
  return fromItem(k);
}

/** Finds the one /P struct element whose own first MCID matches `targetMcid`. */
function findParagraphByFirstMcid(doc: PDFDocument, structRoot: PDFDict, targetMcid: number): { ref: PDFRef; dict: PDFDict } | undefined {
  let found: { ref: PDFRef; dict: PDFDict } | undefined;
  const visit = (dict: PDFDict): void => {
    if (found) return;
    const kRaw = dict.get(PDFName.of('K'));
    const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    const children: PDFRef[] = [];
    if (kResolved instanceof PDFArray) for (const item of kResolved.asArray()) if (item instanceof PDFRef) children.push(item);
    else if (kRaw instanceof PDFRef) children.push(kRaw);
    for (const childRef of children) {
      if (found) return;
      const childDict = doc.context.lookup(childRef);
      if (!(childDict instanceof PDFDict)) continue;
      const childTag = childDict.get(PDFName.of('S'))?.toString().replace(/^\//, '');
      if (childTag === 'P' && firstMcidOf(doc, childDict) === targetMcid) {
        found = { ref: childRef, dict: childDict };
        return;
      }
      visit(childDict);
    }
  };
  visit(structRoot);
  return found;
}

/** Removes `targetRef` from whichever struct element's own /K currently holds it. */
function removeFromWhereverItIs(doc: PDFDocument, structRoot: PDFDict, targetRef: PDFRef): void {
  const visit = (dict: PDFDict): boolean => {
    const kRaw = dict.get(PDFName.of('K'));
    const kResolved = kRaw instanceof PDFRef ? doc.context.lookup(kRaw) : kRaw;
    if (kResolved instanceof PDFArray) {
      const idx = kResolved.asArray().findIndex((item) => item instanceof PDFRef && item.objectNumber === targetRef.objectNumber);
      if (idx !== -1) {
        kResolved.remove(idx);
        return true;
      }
      for (const item of kResolved.asArray()) {
        if (item instanceof PDFRef) {
          const childDict = doc.context.lookup(item);
          if (childDict instanceof PDFDict && visit(childDict)) return true;
        }
      }
    } else if (kRaw instanceof PDFRef) {
      if (kRaw.objectNumber === targetRef.objectNumber) {
        dict.delete(PDFName.of('K'));
        return true;
      }
      const childDict = doc.context.lookup(kRaw);
      if (childDict instanceof PDFDict) return visit(childDict);
    }
    return false;
  };
  visit(structRoot);
}

describe('collectHeadingStyleData -- a heading nested directly inside a /P', () => {
  it('still finds it as an existing heading (existingHeadings), not just as a /P candidate', async () => {
    // At least MIN_SAMPLE_SIZE (5) /P elements must survive after the
    // heading zone below is converted away from /P, or collectHeadingStyleData
    // bails on the whole document as too thin a sample to trust -- so 5
    // ordinary body paragraphs besides the one heading zone.
    const lines: Line[] = [
      { text: 'Misplaced Heading Text', y: 740, size: 28 },
      { text: 'This is an ordinary body paragraph with plenty of its own real extractable content.', y: 680, size: 11 },
      { text: 'A second body paragraph, also real and independently extractable, right below the first.', y: 630, size: 11 },
      { text: 'A third ordinary paragraph of plain body text, same font size as the others around it.', y: 580, size: 11 },
      { text: 'A fourth body paragraph, still ordinary, still the same body font size throughout.', y: 530, size: 11 },
      { text: 'A fifth and final ordinary body paragraph, completing the minimum sample size needed.', y: 480, size: 11 },
    ];
    const src = await PDFDocument.create();
    const page = src.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    for (const line of lines) {
      page.drawText(line.text, { x: 60, y: line.y, size: line.size, font, color: rgb(0, 0, 0) });
    }
    const doc = await PDFDocument.load(await src.save());
    const zones: OrderableZone[] = lines.map(zoneForLine);
    const built = buildStructTreeFromZones(doc, zones);
    expect(built.elements).toBeGreaterThan(0);
    expect(Object.keys(built.droppedZoneCounts)).toHaveLength(0);

    // Confirm every zone's real content is independently extractable BEFORE
    // any surgery, and learn each one's own (pageNumber, mcid) identity.
    const preBuffer = Buffer.from(await doc.save());
    const preParsed = await pdfParserService.parseBuffer(preBuffer, 'pre.pdf');
    const pre = await collectHeadingStyleData(preParsed);
    await pdfParserService.close(preParsed).catch(() => undefined);
    expect(pre.allCandidates).toHaveLength(6);
    const headingCandidate = pre.allCandidates.find((c) => c.textSample.includes('Misplaced Heading'));
    const bodyCandidate = pre.allCandidates.find((c) => c.textSample.includes('ordinary body paragraph'));
    expect(headingCandidate).toBeDefined();
    expect(bodyCandidate).toBeDefined();

    // Struct-tree surgery: convert the heading zone's /P to /H1, then move
    // it out of its current parent and directly into the body /P's own /K
    // -- the confirmed real shape (a heading as one of several children of
    // an otherwise-ordinary, content-ful /P).
    const structRootRef = doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef;
    const structRoot = doc.context.lookup(structRootRef, PDFDict);
    const headingP = findParagraphByFirstMcid(doc, structRoot, headingCandidate!.mcid);
    const bodyP = findParagraphByFirstMcid(doc, structRoot, bodyCandidate!.mcid);
    expect(headingP).toBeDefined();
    expect(bodyP).toBeDefined();

    headingP!.dict.set(PDFName.of('S'), PDFName.of('H1'));
    removeFromWhereverItIs(doc, structRoot, headingP!.ref);
    const bodyK = bodyP!.dict.get(PDFName.of('K'));
    const bodyKResolved = bodyK instanceof PDFRef ? doc.context.lookup(bodyK, PDFArray) : bodyK;
    if (bodyKResolved instanceof PDFArray) {
      bodyKResolved.push(headingP!.ref);
    } else {
      bodyP!.dict.set(PDFName.of('K'), doc.context.obj([bodyK as never, headingP!.ref]));
    }
    headingP!.dict.set(PDFName.of('P'), bodyP!.ref);

    const postBuffer = Buffer.from(await doc.save());
    const postParsed = await pdfParserService.parseBuffer(postBuffer, 'post.pdf');
    try {
      const post = await collectHeadingStyleData(postParsed);

      // The nested heading is found as a real existing heading...
      expect(post.existingHeadings).toHaveLength(1);
      expect(post.existingHeadings[0]).toMatchObject({ level: 1, pageNumber: 1 });
      expect(post.existingHeadings[0].text).toContain('Misplaced Heading');
      expect(post.existingHeadings[0].fontSize).toBeGreaterThan(20);

      // ...and every body /P -- including the host the heading is now
      // nested inside -- is still correctly reported as its own ordinary
      // candidate, with its real own text, unpolluted by the new child.
      expect(post.allCandidates).toHaveLength(5);
      const hostCandidate = post.allCandidates.find((c) => c.textSample.includes('ordinary body paragraph'));
      expect(hostCandidate).toBeDefined();
      expect(hostCandidate!.textSample).not.toContain('Misplaced Heading');
      expect(post.allCandidates.some((c) => c.textSample.includes('Misplaced Heading'))).toBe(false);
    } finally {
      await pdfParserService.close(postParsed).catch(() => undefined);
    }
  });
});
