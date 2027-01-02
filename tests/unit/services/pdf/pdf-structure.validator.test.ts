/**
 * Tests for PDF Structure Validator
 *
 * Tests validation of PDF structure for accessibility compliance.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFNumber, PDFString } from 'pdf-lib';
import { pdfStructureValidator } from '../../../../src/services/pdf/validators/pdf-structure.validator';
import { structureAnalyzerService, DocumentStructure, TableCell } from '../../../../src/services/pdf/structure-analyzer.service';
import { pdfParserService, ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { artifactSpanKey, findOversizedArtifactSpans } from '../../../../src/services/pdf/pdf-artifact-tagger';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// Mock dependencies
vi.mock('../../../../src/services/pdf/structure-analyzer.service');
vi.mock('../../../../src/services/pdf/pdf-parser.service');

describe('PDFStructureValidator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('validateFromFile', () => {
    it('should validate a tagged PDF with no issues', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      // Only the PDFUA-IDENTIFIER-MISSING issue (mock pdfLibDoc has no XMP)
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0].code).toBe('PDFUA-IDENTIFIER-MISSING');
      expect(result.metadata.isTaggedPDF).toBe(true);
      expect(result.metadata.hasDocumentLanguage).toBe(true);
      expect(result.metadata.hasDocumentTitle).toBe(true);
      expect(pdfParserService.close).toHaveBeenCalledWith(mockParsedPdf);
    });

    it('should identify critical issue for untagged PDF', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: false,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: false,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.summary.critical).toBe(1);

      const taggedIssue = result.issues.find(i => i.code === 'PDF-UNTAGGED');
      expect(taggedIssue).toBeDefined();
      expect(taggedIssue?.severity).toBe('critical');
      expect(taggedIssue?.message).toContain('not tagged');
      expect(taggedIssue?.wcagCriteria).toContain('1.3.1');
    });

    it('should identify serious issue for missing document language', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: false,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: false,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const languageIssue = result.issues.find(i => i.code === 'MATTERHORN-11-001');
      expect(languageIssue).toBeDefined();
      expect(languageIssue?.severity).toBe('serious');
      expect(languageIssue?.message).toContain('language is not specified');
      expect(languageIssue?.wcagCriteria).toContain('3.1.1');
    });

    it('should identify serious issue for missing document title', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: false,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const titleIssue = result.issues.find(i => i.code === 'WCAG-2.4.2');
      expect(titleIssue).toBeDefined();
      expect(titleIssue?.severity).toBe('serious');
      expect(titleIssue?.message).toContain('title is not present');
      expect(titleIssue?.wcagCriteria).toContain('2.4.2');
    });

    // Real incident: T1.pdf's /Info/Title was
    // "9780306406157_PRINT.indd" -- the original InDesign export filename,
    // non-empty, so the bare "does a title exist" check alone never fired.
    it('should identify serious issue when the title is just a leaked InDesign export filename', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
        title: '9780306406157_PRINT.indd',
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const titleIssue = result.issues.find(i => i.code === 'WCAG-2.4.2');
      expect(titleIssue).toBeDefined();
      expect(titleIssue?.message).toContain('leaked filename');
      expect(titleIssue?.message).toContain('9780306406157_PRINT.indd');
    });

    it('should NOT flag a genuinely meaningful title as filename-like', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
        title: 'A Field Guide to Rivers',
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'WCAG-2.4.2')).toBeUndefined();
    });
  });

  // Found on a real title (U1): Info /Title and XMP dc:title both read
  // "Description: <the actual title>" -- a metadata-entry tool left its own
  // field label in front of the real title.
  describe('title metadata checks (XMP dc:title, field label, Info/XMP mismatch, content mismatch)', () => {
    async function setXmpTitle(doc: PDFDocument, title: string): Promise<void> {
      const xml = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>
        <rdf:Alt>
          <rdf:li xml:lang="x-default">${title}</rdf:li>
        </rdf:Alt>
      </dc:title>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
      const bytes = Buffer.from(xml, 'utf8');
      const stream = doc.context.stream(bytes, {
        Type: PDFName.of('Metadata'),
        Subtype: PDFName.of('XML'),
        Length: bytes.length,
      });
      doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
    }

    function setFirstH1(doc: PDFDocument, actualText: string): void {
      const h1Ref = doc.context.register(doc.context.obj({ S: PDFName.of('H1'), ActualText: PDFString.of(actualText) }));
      const structTreeRootRef = doc.context.register(doc.context.obj({ Type: 'StructTreeRoot', K: [h1Ref] }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    }

    async function validateWithDoc(
      options: { hasTitle: boolean; title?: string },
      build: (doc: PDFDocument) => void | Promise<void>
    ) {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      if (options.hasTitle && options.title) doc.setTitle(options.title);
      await build(doc);

      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, ...options }), pdfLibDoc: doc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      return pdfStructureValidator.validateFromFile('/path/to/test.pdf');
    }

    it('does not flag a missing title when Info /Title is empty but XMP dc:title has a real title', async () => {
      const result = await validateWithDoc({ hasTitle: false }, async (doc) => {
        await setXmpTitle(doc, 'The Silent Orchard');
      });

      expect(result.issues.find(i => i.code === 'WCAG-2.4.2')).toBeUndefined();
    });

    it('flags a field-label prefix left in front of the real title in both Info /Title and XMP dc:title', async () => {
      const result = await validateWithDoc({ hasTitle: true, title: 'Description: The Silent Orchard' }, async (doc) => {
        await setXmpTitle(doc, 'Description: The Silent Orchard');
      });

      const issue = result.issues.find(i => i.code === 'PDF-TITLE-FIELD-LABEL');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('serious');
      expect(issue?.message).toContain('Info /Title ("Description:")');
      expect(issue?.message).toContain('XMP dc:title ("Description:")');
      // Same value in both, once normalized for the label -- not a mismatch.
      expect(result.issues.find(i => i.code === 'PDF-TITLE-METADATA-MISMATCH')).toBeUndefined();
    });

    it('flags Info /Title and XMP dc:title disagreeing', async () => {
      const result = await validateWithDoc({ hasTitle: true, title: 'The Silent Orchard' }, async (doc) => {
        await setXmpTitle(doc, 'A Field Guide to Rivers');
      });

      const issue = result.issues.find(i => i.code === 'PDF-TITLE-METADATA-MISMATCH');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('moderate');
      expect(issue?.message).toContain('The Silent Orchard');
      expect(issue?.message).toContain('A Field Guide to Rivers');
      expect(result.issues.find(i => i.code === 'PDF-TITLE-FIELD-LABEL')).toBeUndefined();
    });

    it("flags a title that doesn't match the first H1", async () => {
      const result = await validateWithDoc({ hasTitle: true, title: 'A Field Guide to Rivers' }, (doc) => {
        setFirstH1(doc, 'The Silent Orchard');
      });

      const issue = result.issues.find(i => i.code === 'PDF-TITLE-CONTENT-MISMATCH');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('moderate');
      expect(issue?.message).toContain('A Field Guide to Rivers');
      expect(issue?.message).toContain('The Silent Orchard');
    });

    it('does not flag a title that matches the first H1', async () => {
      const result = await validateWithDoc({ hasTitle: true, title: 'The Silent Orchard' }, (doc) => {
        setFirstH1(doc, 'The Silent Orchard');
      });

      expect(result.issues.find(i => i.code === 'PDF-TITLE-CONTENT-MISMATCH')).toBeUndefined();
    });

    // The label-prefix issue (above) is its own finding -- a title that's
    // otherwise correct shouldn't also fail the content-match check just
    // because of the label in front of it.
    it('does not flag content mismatch when the field-label prefix is the only difference from the first H1', async () => {
      const result = await validateWithDoc({ hasTitle: true, title: 'Description: The Silent Orchard' }, (doc) => {
        setFirstH1(doc, 'The Silent Orchard');
      });

      expect(result.issues.find(i => i.code === 'PDF-TITLE-FIELD-LABEL')).toBeDefined();
      expect(result.issues.find(i => i.code === 'PDF-TITLE-CONTENT-MISMATCH')).toBeUndefined();
    });

    it('skips the content-match check when neither a first H1 nor a cover title is available', async () => {
      const result = await validateWithDoc({ hasTitle: true, title: 'A Field Guide to Rivers' }, () => {
        // No StructTreeRoot, no title page -- nothing to compare against.
      });

      expect(result.issues.find(i => i.code === 'PDF-TITLE-CONTENT-MISMATCH')).toBeUndefined();
    });
  });

  describe('untagged content (Matterhorn 01-005)', () => {
    async function validateWithRealPage(content: string): Promise<ParsedPDF['pdfLibDoc']> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      return doc;
    }

    it('flags a page with an untagged painted-path region', async () => {
      const pdfLibDoc = await validateWithRealPage('0 0 m\n10 10 l\nS\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'UNTAGGED-CONTENT');
      expect(issue).toBeDefined();
      expect(issue?.matterhornCheckpoint).toBe('01-005');
      expect(issue?.matterhornHow).toBe('M');
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.location).toBe('Page 1');
    });

    it('routes a page with a curved untagged path to UNTAGGED-CONTENT-COMPLEX instead of auto-fixable UNTAGGED-CONTENT (may be meaningful graphics, not decoration)', async () => {
      const pdfLibDoc = await validateWithRealPage('0 0 m\n10 10 20 20 30 30 c\nS\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'UNTAGGED-CONTENT')).toBeUndefined();
      const complexIssue = result.issues.find(i => i.code === 'UNTAGGED-CONTENT-COMPLEX');
      expect(complexIssue).toBeDefined();
      expect(complexIssue?.matterhornCheckpoint).toBe('01-005');
    });

    it('routes a page with ANY curved run to UNTAGGED-CONTENT-COMPLEX even when other runs on the same page are simple', async () => {
      const pdfLibDoc = await validateWithRealPage(
        '0 0 m\n10 10 l\nS\n' + 'BT\n(x)Tj\nET\n' + '20 20 m\n5 5 10 10 15 15 c\nS\n'
      );
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      // The whole page routes to the conservative code -- even the simple
      // straight-line run isn't auto-fixed once ANY run on the page is
      // curve-based (see validateUntaggedContent's own doc comment for why
      // this is deliberately page-level, not per-run).
      expect(result.issues.find(i => i.code === 'UNTAGGED-CONTENT')).toBeUndefined();
      expect(result.issues.find(i => i.code === 'UNTAGGED-CONTENT-COMPLEX')).toBeDefined();
    });

    it('does not flag a page whose painted paths are all already tagged', async () => {
      const pdfLibDoc = await validateWithRealPage('/Artifact BMC\n0 0 m\n10 10 l\nS\nEMC\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'UNTAGGED-CONTENT')).toBeUndefined();
    });

    it('does not run this check on an untagged PDF (Seam-C autotag handles paths for those)', async () => {
      const pdfLibDoc = await validateWithRealPage('0 0 m\n10 10 l\nS\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'UNTAGGED-CONTENT')).toBeUndefined();
    });

    describe('recurring decorative curve refinement', () => {
      // A byte-identical curve run repeated across `curvePageCount` pages
      // (a decorative page-template shape, e.g. a chapter-tab corner
      // badge), each also carrying an unrelated straight-line run.
      const CURVE = '0 0 m\n5 0 5 5 0 5 c\nS\n';
      const STRAIGHT = '20 20 m\n30 30 l\nS\n';

      async function docWithRepeatedCurvePages(curvePageCount: number, totalPages: number): Promise<ParsedPDF['pdfLibDoc']> {
        const doc = await PDFDocument.create();
        for (let i = 0; i < totalPages; i++) {
          doc.addPage([612, 792]);
          const content = i < curvePageCount ? `${CURVE}${STRAIGHT}` : STRAIGHT;
          writePageContent(doc, i + 1, content);
        }
        return doc;
      }

      function mockSetup(pdfLibDoc: ParsedPDF['pdfLibDoc']) {
        const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
        const mockStructure = createMockStructure({
          isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
        });
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);
      }

      it('still routes to UNTAGGED-CONTENT-COMPLEX when the same curve recurs on fewer than the recurrence threshold', async () => {
        // 2 occurrences -- below RECURRING_SIGNATURE_THRESHOLD (3).
        const pdfLibDoc = await docWithRepeatedCurvePages(2, 2);
        mockSetup(pdfLibDoc);

        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

        expect(result.issues.filter(i => i.code === 'UNTAGGED-CONTENT-COMPLEX')).toHaveLength(2);
        expect(result.issues.find(i => i.code === 'UNTAGGED-CONTENT')).toBeUndefined();
      });

      it('routes to plain auto-fixable UNTAGGED-CONTENT once the same curve recurs on at least the recurrence threshold -- including its FIRST occurrence', async () => {
        // 3 occurrences -- exactly RECURRING_SIGNATURE_THRESHOLD, confirmed
        // decorative. The two-pass design means even the first page (which
        // alone has no way to know it'll recur) gets the same treatment as
        // the third, not just pages seen after the threshold is reached.
        const pdfLibDoc = await docWithRepeatedCurvePages(3, 3);
        mockSetup(pdfLibDoc);

        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

        expect(result.issues.filter(i => i.code === 'UNTAGGED-CONTENT-COMPLEX')).toHaveLength(0);
        const plainIssues = result.issues.filter(i => i.code === 'UNTAGGED-CONTENT');
        expect(plainIssues).toHaveLength(3);
        expect(plainIssues.map(i => i.pageNumber).sort()).toEqual([1, 2, 3]);
      });

      it('does not let a recurring curve on some pages exempt a DIFFERENT, only-seen-once curve elsewhere in the same document', async () => {
        const doc = await PDFDocument.create();
        // 3 pages with the recurring decorative curve.
        for (let i = 0; i < 3; i++) {
          doc.addPage([612, 792]);
          writePageContent(doc, i + 1, `${CURVE}${STRAIGHT}`);
        }
        // A 4th page with a DIFFERENT, one-off curve shape.
        doc.addPage([612, 792]);
        writePageContent(doc, 4, '0 0 m\n99 1 99 99 1 99 c\nS\n');
        mockSetup(doc);

        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

        expect(result.issues.filter(i => i.code === 'UNTAGGED-CONTENT')).toHaveLength(3);
        const complexIssues = result.issues.filter(i => i.code === 'UNTAGGED-CONTENT-COMPLEX');
        expect(complexIssues).toHaveLength(1);
        expect(complexIssues[0].pageNumber).toBe(4);
      });
    });
  });

  describe('tagged content inside an Artifact span (Matterhorn 01-004)', () => {
    async function validateWithRealPage(content: string): Promise<ParsedPDF['pdfLibDoc']> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      return doc;
    }

    it('flags a page with a real tag nested inside an /Artifact span', async () => {
      const pdfLibDoc = await validateWithRealPage('/Artifact BMC\n/Span <</MCID 0 >>BDC\n(x)Tj\nEMC\nEMC\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'TAGGED-CONTENT-INSIDE-ARTIFACT');
      expect(issue).toBeDefined();
      expect(issue?.matterhornCheckpoint).toBe('01-004');
      expect(issue?.matterhornHow).toBe('M');
      expect(issue?.severity).toBe('serious');
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.location).toBe('Page 1');
      expect(issue?.message).toContain('1 real structure element');
    });

    it('does not flag a page where real content sits beside, not inside, an Artifact', async () => {
      const pdfLibDoc = await validateWithRealPage('/Artifact BMC\n0 0 m\n10 10 l\nS\nEMC\n/P <</MCID 0 >>BDC\n(x)Tj\nEMC\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'TAGGED-CONTENT-INSIDE-ARTIFACT')).toBeUndefined();
    });

    it('does not run this check on an untagged document (no /Artifact spans exist to nest inside)', async () => {
      const pdfLibDoc = await validateWithRealPage('/Artifact BMC\n/Span <</MCID 0 >>BDC\n(x)Tj\nEMC\nEMC\n');
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'TAGGED-CONTENT-INSIDE-ARTIFACT')).toBeUndefined();
    });

    it('reports one issue per page, counting multiple nested real tags on that page', async () => {
      const content =
        '/Artifact BMC\n/Span <</MCID 0 >>BDC\n(a)Tj\nEMC\n' +
        '/Span <</MCID 1 >>BDC\n(b)Tj\nEMC\n' +
        '/Span <</MCID 2 >>BDC\n(c)Tj\nEMC\nEMC\n';
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issues = result.issues.filter(i => i.code === 'TAGGED-CONTENT-INSIDE-ARTIFACT');
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('3 real structure element');
    });
  });

  describe('oversized Artifact spans swallowing real content (ARTIFACT-SWALLOWS-CONTENT)', () => {
    async function validateWithRealPage(content: string): Promise<ParsedPDF['pdfLibDoc']> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      return doc;
    }

    const manyTj = (count: number): string =>
      Array.from({ length: count }, (_, i) => `(line ${i})Tj\n`).join('');

    it('flags a page with a text-only oversized top-level Artifact span', async () => {
      const content = `/Artifact BMC\nBT\n${manyTj(20)}ET\nEMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT');
      expect(issue).toBeDefined();
      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX')).toBeUndefined();
      expect(issue?.matterhornCheckpoint).toBe('01-005');
      expect(issue?.matterhornHow).toBe('M');
      expect(issue?.severity).toBe('serious');
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.location).toBe('Page 1');
      expect(issue?.message).toContain('1 /Artifact span');
    });

    it('flags a span containing path-paint ops (not just text) as the -COMPLEX variant instead', async () => {
      const content = `/Artifact BMC\nBT\n${manyTj(20)}ET\n0 0 m\n10 10 l\nS\nEMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT')).toBeUndefined();
      const issue = result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX');
      expect(issue).toBeDefined();
      expect(issue?.matterhornCheckpoint).toBe('01-005');
      expect(issue?.message).toContain('vector graphics');
    });

    it('does not flag an oversized span whose only text is a running head and page number; flags it when the head does not recur', async () => {
      // A running head set letter by letter (one show per letter, 16+ ops) and a page number, in the bands.
      const letters = 'Part Two Notes'.split('').map((c) => `(${c})Tj\n`).join('');
      const spanFor = (n: number) => `/Artifact BMC\nBT\n1 0 0 1 72 760 Tm\n${letters}(.)Tj\n(.)Tj\n(.)Tj\nET\nBT 1 0 0 1 300 30 Tm (${n})Tj ET\nEMC\n`;
      const run = async (headOnOtherPages: boolean) => {
        const pdfLibDoc = await PDFDocument.create();
        for (let p = 1; p <= 3; p++) {
          pdfLibDoc.addPage([612, 792]);
          writePageContent(pdfLibDoc, p, p === 1 || headOnOtherPages ? spanFor(10 + p) : `BT 1 0 0 1 300 30 Tm (${10 + p})Tj ET\n`);
        }
        const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(createMockStructure({
          isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
        }));
        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
        return result.issues.filter((i) => i.code === 'ARTIFACT-SWALLOWS-CONTENT' || i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX');
      };
      expect(await run(true)).toHaveLength(0);
      const flagged = await run(false);
      expect(flagged.map((i) => [i.code, i.pageNumber])).toEqual([['ARTIFACT-SWALLOWS-CONTENT', 1]]);
    });

    it('does not flag a small legitimate Artifact span (e.g. a real page number + running head)', async () => {
      const content = `/Artifact BMC\nBT\n(5)Tj\n(Running Head)Tj\nET\nEMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT')).toBeUndefined();
      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX')).toBeUndefined();
    });

    it('does not run this check on an untagged document (no /Artifact spans exist to swallow anything)', async () => {
      const content = `/Artifact BMC\nBT\n${manyTj(20)}ET\nEMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT')).toBeUndefined();
    });

    it('reports one issue per page, counting multiple oversized spans and their total op count', async () => {
      const content = `/Artifact BMC\nBT\n${manyTj(20)}ET\nEMC\n/Artifact BMC\nBT\n${manyTj(20)}ET\nEMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issues = result.issues.filter(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT');
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('2 /Artifact span');
      expect(issues[0].message).toContain('40 content operation');
    });

    // Tier 1 (geometric, no AI cost) of the -COMPLEX split: a complex span
    // with NO real text inside it is "confirmed decorative, nothing
    // swallowed" -- and this check need not even report it -- when it has
    // no curves at all, or a curve it does contain recurs identically
    // across RECURRING_SIGNATURE_THRESHOLD+ distinct pages. See
    // ai-analysis.service.ts's ARTIFACT_SWALLOWS_CONTENT_COMPLEX_CODES
    // Tier 2 for the genuine residual (AI vision judgment) this leaves
    // behind.
    const gridLine = '0 0 m\n100 0 l\nS\n';
    const straightLineGrid = (count: number): string => Array.from({ length: count }, () => gridLine).join('');

    it('does not report a complex span with no real text and no curves at all (confirmed real: T1.pdf\'s own table-grid pages)', async () => {
      const content = `/Artifact BMC\n${straightLineGrid(17)}EMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX')).toBeUndefined();
      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT')).toBeUndefined();
    });

    it('still reports a complex span with no real text when it DOES contain a curve seen on fewer than the recurring-signature threshold\'s worth of pages', async () => {
      const curvedShape = `0 0 m\n10 10 20 20 30 30 c\nf\n`;
      const content = `/Artifact BMC\n${straightLineGrid(10)}${curvedShape}${straightLineGrid(10)}EMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX');
      expect(issue).toBeDefined();
    });

    it('still judges the drawing of a complex span whose only text is a page number', async () => {
      const curvedShape = `0 0 m\n10 10 20 20 30 30 c\nf\n`;
      const pageNumber = 'BT 1 0 0 1 300 30 Tm (1)Tj ET\n';
      const codesFor = async (drawing: string) => {
        const pdfLibDoc = await validateWithRealPage(`/Artifact BMC\n${drawing}${pageNumber}EMC\n`);
        const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(createMockStructure({
          isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
        }));
        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
        return result.issues.map((i) => i.code).filter((c) => c.startsWith('ARTIFACT-SWALLOWS-CONTENT'));
      };
      // A one-off curve behind the number: still a possible diagram, so still reported for review.
      expect(await codesFor(`${straightLineGrid(10)}${curvedShape}${straightLineGrid(10)}`)).toEqual(['ARTIFACT-SWALLOWS-CONTENT-COMPLEX']);
      // Straight lines only behind the number: decorative, as without the number.
      expect(await codesFor(straightLineGrid(17))).toEqual([]);
    });

    it('does not report a curve-containing complex span whose own normalized content recurs identically across 3+ distinct pages (confirmed recurring decorative template element, not a one-off diagram)', async () => {
      const curvedShape = `0 0 m\n10 10 20 20 30 30 c\nf\n`;
      // The span sets its own colours: art whose colour is inherited from outside the span is never matched.
      const content = `/Artifact BMC\n0 g 0 G\n${straightLineGrid(10)}${curvedShape}${straightLineGrid(10)}EMC\n`;

      const doc = await PDFDocument.create();
      for (let i = 0; i < 3; i++) {
        doc.addPage([612, 792]);
        writePageContent(doc, i + 1, content);
      }
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc: doc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX')).toBeUndefined();
      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT')).toBeUndefined();
    });

    describe('recurring art: identical normalized content only', () => {
      // A small mark drawn at (dx, dy): 20 straight lines and a curve, so 21 paints, in `colour`.
      const mark = (dx: number, dy: number, colour = '0 g 0 G'): string => {
        const pt = (x: number, y: number) => `${dx + x} ${dy + y}`;
        const lines = Array.from({ length: 10 }, () => `${pt(0, 0)} m\n${pt(100, 0)} l\nS\n`).join('');
        return `/Artifact BMC\n${colour}\n${lines}${pt(0, 0)} m\n${pt(10, 10)} ${pt(20, 20)} ${pt(30, 30)} c\nf\n${lines}EMC\n`;
      };
      const complexIssues = async (pages: string[]) => {
        const doc = await PDFDocument.create();
        pages.forEach((content, i) => { doc.addPage([612, 792]); writePageContent(doc, i + 1, content); });
        const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc: doc };
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(createMockStructure({
          isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
        }));
        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
        return result.issues.filter((i) => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX');
      };

      it('reports the same mark drawn at different positions: its content differs, so it is not recurring', async () => {
        expect(await complexIssues([mark(50, 100), mark(200, 400), mark(70, 650)])).toHaveLength(3);
        expect(await complexIssues([mark(50, 100), mark(50, 100), mark(50, 100)])).toHaveLength(0);
      });

      it('reports drawings with the same corner points but different connections', async () => {
        // A square's corners, joined around its sides, across its diagonals, or as two bars: same points, other art.
        const corners = { a: '100 100', b: '200 100', c: '200 200', d: '100 200' };
        const drawing = (pairs: Array<[keyof typeof corners, keyof typeof corners]>): string => {
          const strokes = Array.from({ length: 5 }, () => pairs.map(([p, q]) => `${corners[p]} m\n${corners[q]} l\nS\n`).join('')).join('');
          return `/Artifact BMC\n0 g 0 G\n${strokes}100 100 m\n120 140 160 160 200 200 c\nf\nEMC\n`;
        };
        const pages = [
          drawing([['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'a']]),
          drawing([['a', 'c'], ['b', 'd'], ['a', 'c'], ['b', 'd']]),
          drawing([['a', 'b'], ['d', 'c'], ['a', 'b'], ['d', 'c']]),
        ];
        expect(await complexIssues(pages)).toHaveLength(3);
      });

      it('reports three same-template line charts with different data', async () => {
        const chart = (data: number[], dx: number, dy: number): string => {
          let out = `/Artifact BMC\n0.9 g 0 G\n${dx} ${dy} 200 100 re\nf\n`;
          for (let i = 0; i < 20; i++) out += `${dx} ${dy + i * 5} m\n${dx + 200} ${dy + i * 5} l\nS\n`;
          const pt = (i: number) => `${dx + (i * 200) / (data.length - 1)} ${dy + data[i] * 100}`;
          out += `${pt(0)} m\n`;
          for (let i = 1; i < data.length; i++) out += `${pt(i - 1)} ${pt(i)} ${pt(i)} c\n`;
          return `${out}S\nEMC\n`;
        };
        expect(await complexIssues([
          chart([0.1, 0.5, 0.3, 0.9, 0.6, 0.2, 0.8], 50, 100),
          chart([0.7, 0.2, 0.6, 0.1, 0.4, 0.9, 0.3], 50, 100),
          chart([0.4, 0.8, 0.1, 0.5, 0.95, 0.3, 0.6], 50, 100),
        ])).toHaveLength(3);
      });

      it('reports identical content painted in a different colour on each page', async () => {
        expect(await complexIssues([mark(50, 100, '1 0 0 rg 0 G'), mark(50, 100, '0 0 1 rg 0 G'), mark(50, 100, '0 1 0 0 k 0 G')])).toHaveLength(3);
      });

      it('reports identical content whose colour is set outside its span (unknown here)', async () => {
        const inherited = mark(50, 100).replace('0 g 0 G\n', '');
        expect(await complexIssues([inherited, inherited, inherited])).toHaveLength(3);
      });

      it('lists the reported spans by key on the issue', async () => {
        const content = mark(50, 100);
        const [issue] = await complexIssues([content]);
        const span = findOversizedArtifactSpans(content).find((s) => s.hasPathOps)!;
        expect(JSON.parse(issue.element ?? 'null')).toEqual([artifactSpanKey(content, span)]);
      });
    });

    it('still reports a complex span with real text interleaved, even when it also has no curves (Tier 1 never applies to the real-text case -- that already has its own deterministic apply-to-pdf fix)', async () => {
      const content = `/Artifact BMC\n${straightLineGrid(10)}BT\n${manyTj(5)}ET\n${straightLineGrid(10)}EMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX')).toBeDefined();
    });
  });

  describe('real letters mis-marked /Artifact beside an ActualText sibling (ARTIFACT-HIDES-ACTUALTEXT-SIBLING)', () => {
    async function validateWithRealPage(content: string): Promise<ParsedPDF['pdfLibDoc']> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      return doc;
    }

    // Real shape confirmed live on T1, page
    // 12: the running-header word "Description", "D"/"O" mis-marked
    // /Artifact, "ESCRIPTI"/"N" correctly tagged /Span <</ActualText>>.
    const DESCRIPTION_SHAPE =
      '/Artifact BMC \nBT\n(D)Tj\n EMC /Span<</ActualText<0065>>> BDC \n(ESCRIPTI)Tj\n' +
      'EMC /Artifact BMC  \n(O)Tj\n EMC /Span<</ActualText<006e>>> BDC \n(N)Tj\nEMC\nET\n';

    it('flags a page with the real defect shape', async () => {
      const pdfLibDoc = await validateWithRealPage(DESCRIPTION_SHAPE);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'ARTIFACT-HIDES-ACTUALTEXT-SIBLING');
      expect(issue).toBeDefined();
      expect(issue?.matterhornCheckpoint).toBe('01-005');
      expect(issue?.matterhornHow).toBe('M');
      expect(issue?.severity).toBe('serious');
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.location).toBe('Page 1');
      expect(issue?.message).toContain('2 letter(s)');
    });

    it('does not flag a genuinely standalone decorative /Artifact (e.g. a page number) with no ActualText sibling nearby', async () => {
      const content = `/Artifact BMC\nBT\n(5)Tj\n(Running Head)Tj\nET\nEMC\n`;
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-HIDES-ACTUALTEXT-SIBLING')).toBeUndefined();
    });

    it('does not run this check on an untagged document', async () => {
      const pdfLibDoc = await validateWithRealPage(DESCRIPTION_SHAPE);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ARTIFACT-HIDES-ACTUALTEXT-SIBLING')).toBeUndefined();
    });
  });

  describe('/Span <</ActualText>> content with no real /MCID (ACTUALTEXT-MISSING-MCID)', () => {
    async function validateWithRealPage(content: string): Promise<ParsedPDF['pdfLibDoc']> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      return doc;
    }

    // Real shape confirmed live on page 12 AFTER findArtifactWrappedActualTextSiblings's
    // own fix (PR #780) already ran: "Description" split into 4 uniformly
    // ActualText-no-MCID fragments.
    const DESCRIPTION_SHAPE =
      '/Span <</ActualText (D)>> BDC \n(D)Tj\n EMC /Span<</ActualText<0065>>> BDC \n(ESCRIPTI)Tj\n' +
      'EMC /Span <</ActualText (o)>> BDC \n(O)Tj\n EMC /Span<</ActualText<006e>>> BDC \n(N)Tj\nEMC\n';

    it('flags a page with the real defect shape', async () => {
      const pdfLibDoc = await validateWithRealPage(DESCRIPTION_SHAPE);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'ACTUALTEXT-MISSING-MCID');
      expect(issue).toBeDefined();
      expect(issue?.matterhornCheckpoint).toBe('01-005');
      expect(issue?.matterhornHow).toBe('M');
      expect(issue?.severity).toBe('serious');
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.message).toContain('4 /Span <</ActualText>> fragment(s)');
    });

    it('does not flag a /Span <</ActualText>> that already has a real /MCID', async () => {
      const content = '/Span <</MCID 0 /ActualText (D)>> BDC \n(D)Tj\nEMC /Span<</MCID 1 /ActualText<0065>>> BDC \n(e)Tj\nEMC\n';
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ACTUALTEXT-MISSING-MCID')).toBeUndefined();
    });

    it('does not run this check on an untagged document', async () => {
      const pdfLibDoc = await validateWithRealPage(DESCRIPTION_SHAPE);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'ACTUALTEXT-MISSING-MCID')).toBeUndefined();
    });
  });

  describe('/PlacedPDF content unreachable from the structure tree (PLACEDPDF-NOT-TAGGED)', () => {
    async function validateWithRealPage(content: string): Promise<ParsedPDF['pdfLibDoc']> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      return doc;
    }

    it('flags a page with a top-level /PlacedPDF span', async () => {
      const content = '/PlacedPDF /MC0 BDC\n0 0 m\n10 10 l\nf\nEMC\n';
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'PLACEDPDF-NOT-TAGGED');
      expect(issue).toBeDefined();
      expect(issue?.matterhornCheckpoint).toBe('01-005');
      expect(issue?.matterhornHow).toBe('M');
      expect(issue?.severity).toBe('serious');
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.location).toBe('Page 1');
      expect(issue?.message).toContain('1 /PlacedPDF region');
    });

    it('does not flag a page with no /PlacedPDF content at all', async () => {
      const content = '/P <</MCID 0 >>BDC\n(Ordinary paragraph)Tj\nEMC\n';
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'PLACEDPDF-NOT-TAGGED')).toBeUndefined();
    });

    it('does not run this check on an untagged document', async () => {
      const content = '/PlacedPDF /MC0 BDC\n0 0 m\n10 10 l\nf\nEMC\n';
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'PLACEDPDF-NOT-TAGGED')).toBeUndefined();
    });

    it('reports one issue per page, counting multiple top-level spans', async () => {
      const content = '/PlacedPDF /MC0 BDC\n0 0 m\nf\nEMC\n(between)Tj\n/PlacedPDF /MC1 BDC\n1 1 m\nf\nEMC\n';
      const pdfLibDoc = await validateWithRealPage(content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issues = result.issues.filter(i => i.code === 'PLACEDPDF-NOT-TAGGED');
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('2 /PlacedPDF region');
    });

    async function placedPdfIssues(content: string, properties?: Record<string, number>): Promise<AuditIssue[]> {
      const pdfLibDoc = await validateWithRealPage(content);
      if (properties) {
        const props = pdfLibDoc.context.obj({});
        for (const [name, mcid] of Object.entries(properties)) props.set(PDFName.of(name), pdfLibDoc.context.obj({ MCID: mcid }));
        pdfLibDoc.getPage(0).node.Resources()!.set(PDFName.of('Properties'), props);
      }
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);
      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
      return result.issues.filter(i => i.code === 'PLACEDPDF-NOT-TAGGED');
    }

    it('does not flag a placed block whose text is already tagged with MCIDs', async () => {
      // A boxed text panel: its frame is drawn untagged, but its text was
      // tagged inside the wrapper. Retagging the block as a Figure would
      // nest those sequences inside the Figure's MCID.
      const content =
        '/PlacedPDF /MC0 BDC\n0 0 m\n10 10 l\nf\n' +
        '/P <</MCID 0 >>BDC\nBT (Panel text)Tj ET\nEMC\n' +
        '/LI <</MCID 1 >>BDC\nBT (Panel item)Tj ET\nEMC\n' +
        'EMC\n';
      expect(await placedPdfIssues(content)).toHaveLength(0);
    });

    it('does not flag a placed block tagged through named property lists', async () => {
      const content = '/PlacedPDF /MC0 BDC\n/P /MC1 BDC\nBT (Panel text)Tj ET\nEMC\nEMC\n';
      expect(await placedPdfIssues(content, { MC1: 0 })).toHaveLength(0);
    });

    it('still flags a placed block holding only an image', async () => {
      const content = '/PlacedPDF /MC0 BDC\nq 100 0 0 50 0 0 cm /Im0 Do Q\nEMC\n';
      const issues = await placedPdfIssues(content);
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('1 /PlacedPDF region');
    });

    it('does not flag a placed block that draws nothing, or draws only under a nested /Artifact', async () => {
      expect(await placedPdfIssues('/PlacedPDF /MC0 BDC\nq 1 0 0 1 5 5 cm Q\nEMC\n')).toHaveLength(0);
      expect(await placedPdfIssues('/PlacedPDF /MC0 BDC\n/Artifact BMC\n0 0 m\n10 10 l\nf\nEMC\nEMC\n')).toHaveLength(0);
    });

    it('counts only the untagged blocks on a page that has both kinds', async () => {
      const content =
        '/PlacedPDF /MC0 BDC\n/P <</MCID 0 >>BDC\nBT (Panel text)Tj ET\nEMC\nEMC\n' +
        '/PlacedPDF /MC1 BDC\n0 0 m\n10 10 l\nf\nEMC\n';
      const issues = await placedPdfIssues(content);
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('1 /PlacedPDF region');
    });
  });

  describe('structure-tree reference integrity (STRUCTURE-DANGLING-REFERENCE)', () => {
    // Real incident this check closes a blind spot for: X1.pdf's
    // remediated output had 3 struct elements silently dropped by pdf-lib's own
    // loader, with the parent's /K array, /ParentTree's Nums entries, and a
    // surviving child's /P all left pointing at objects that no longer existed.
    // Nothing in this file could see it -- an external tool (PAC 2026) had to
    // hard-crash on it first. These fixtures reproduce each of those three
    // reference shapes directly via pdf-lib's low-level object APIs (mirrors
    // this session's own colorspace-test fixture pattern).
    function registerStructElem(doc: PDFDocument, fields: Record<string, unknown>): PDFRef {
      return doc.context.register(doc.context.obj(fields));
    }

    function mockSetup(pdfLibDoc: ParsedPDF['pdfLibDoc']) {
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
      const mockStructure = createMockStructure({
        isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);
    }

    it('reports no findings for a structure tree with no dangling references', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      const childRef = registerStructElem(doc, { Type: 'StructElem', S: 'P' });
      const structTreeRootRef = doc.context.register(
        doc.context.obj({ Type: 'StructTreeRoot', K: [childRef] })
      );
      doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
      mockSetup(doc);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.filter(i => i.code === 'STRUCTURE-DANGLING-REFERENCE')).toHaveLength(0);
    });

    it('flags a dangling /K (Kids) entry that references a nonexistent object', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      const validChildRef = registerStructElem(doc, { Type: 'StructElem', S: 'P' });
      const danglingRef = PDFRef.of(99999, 0); // never registered
      const structTreeRootRef = doc.context.register(
        doc.context.obj({ Type: 'StructTreeRoot', K: [validChildRef, danglingRef] })
      );
      doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
      mockSetup(doc);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'STRUCTURE-DANGLING-REFERENCE' && i.message.includes('Kids array'));
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('critical');
      expect(issue?.message).toContain(danglingRef.toString());
    });

    it('flags a dangling /P (parent) pointer on a surviving child', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      const danglingParentRef = PDFRef.of(77777, 0); // never registered
      const orphanRef = registerStructElem(doc, { Type: 'StructElem', S: 'LI', P: danglingParentRef });
      const structTreeRootRef = doc.context.register(
        doc.context.obj({ Type: 'StructTreeRoot', K: [orphanRef] })
      );
      doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
      mockSetup(doc);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'STRUCTURE-DANGLING-REFERENCE' && i.message.includes('/P (parent)'));
      expect(issue).toBeDefined();
      expect(issue?.message).toContain(danglingParentRef.toString());
    });

    it('flags a dangling /ParentTree Nums entry, attributing it to the real page via /StructParents', async () => {
      const doc = await PDFDocument.create();
      const page = doc.addPage([612, 792]);
      page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
      const danglingMcidTarget = PDFRef.of(88888, 0); // never registered
      const parentTreeRef = doc.context.register(
        doc.context.obj({ Nums: [0, [danglingMcidTarget]] })
      );
      const structTreeRootRef = doc.context.register(
        doc.context.obj({ Type: 'StructTreeRoot', K: [], ParentTree: parentTreeRef })
      );
      doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
      mockSetup(doc);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'STRUCTURE-DANGLING-REFERENCE' && i.message.includes('/ParentTree'));
      expect(issue).toBeDefined();
      expect(issue?.pageNumber).toBe(1);
      expect(issue?.location).toBe('Page 1');
    });

    it('does not run this check on an untagged PDF (no /StructTreeRoot to speak of)', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      // No /StructTreeRoot set at all.
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged: false, hasLanguage: true, hasTitle: true }), pdfLibDoc: doc };
      const mockStructure = createMockStructure({
        isTaggedPDF: false, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.filter(i => i.code === 'STRUCTURE-DANGLING-REFERENCE')).toHaveLength(0);
    });
  });

  describe('content-stream well-formedness (CONTENT-STREAM-MALFORMED-OPERATOR)', () => {
    // Real incident this check closes a blind spot for: X1.pdf
    // had a malformed /rg operator (wrong operand count) left behind by an
    // old, failed color-contrast fix -- nothing in this pipeline could see it,
    // it took PAC 2026's own strict parser to catch it.
    async function docWithPageContent(content: string, isTagged: boolean): Promise<{ doc: ParsedPDF['pdfLibDoc']; mockParsedPdf: ParsedPDF }> {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      writePageContent(doc, 1, content);
      const mockParsedPdf = { ...createMockParsedPdf({ isTagged, hasLanguage: true, hasTitle: true }), pdfLibDoc: doc };
      return { doc, mockParsedPdf };
    }

    function mockStructureFor(isTaggedPDF: boolean) {
      return createMockStructure({
        isTaggedPDF, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
      });
    }

    it('reports no findings for well-formed color/matrix operators', async () => {
      const { mockParsedPdf } = await docWithPageContent('0 0 0 rg\n1 0 0 1 0 0 cm\n0.5 g\n0 0 0 1 k\n0 0 10 10 re\n', true);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.filter(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR')).toHaveLength(0);
    });

    it('flags an rg operator with too few operands', async () => {
      const { mockParsedPdf } = await docWithPageContent('BT\n0.5 0.5 rg\n(x) Tj\nET\n', true);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('critical');
      expect(issue?.message).toContain("'rg' operator has 2 preceding numeric operand(s), expected 3");
      expect(issue?.pageNumber).toBe(1);
    });

    describe('marked content that does not balance (MARKED-CONTENT-UNBALANCED)', () => {
      const PARAGRAPHS =
        '/P <</MCID 0>> BDC\nBT /F1 10 Tf 72 700 Td (Alpha) Tj ET\nEMC\n' +
        '/P <</MCID 1>> BDC\nBT /F1 10 Tf 72 680 Td (Beta) Tj ET\nEMC\n';

      async function unbalancedIssues(content: string): Promise<AuditIssue[]> {
        const { mockParsedPdf } = await docWithPageContent(content, true);
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));
        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
        return result.issues.filter((i) => i.code === 'MARKED-CONTENT-UNBALANCED');
      }

      it('flags a page-number Artifact that never closes, which the nesting check misses', async () => {
        // The stream the split fix produced before the tokenizer read `true`
        // as an operand: EMC inserted inside the backplate's property list,
        // which closes nothing, so the page-number Artifact stays open over
        // the paragraphs.
        const content =
          '/Artifact <</Type /Pagination>> BDC\n' +
          '/Artifact <</Type /Background /BBox [300 40 312 50] /NinjaBackplate true EMC >> BDC\n' +
          '0 0 0 rg\n300 40 12 10 re\nf\n1 1 1 rg\nEMC /Artifact BMC \n' +
          'BT /F1 9 Tf 302 42 Td (7) Tj ET\nEMC\n' + PARAGRAPHS;
        const issues = await unbalancedIssues(content);
        expect(issues).toHaveLength(1);
        expect(issues[0].severity).toBe('critical');
        expect(issues[0].pageNumber).toBe(1);
        expect(issues[0].message).toContain('1 marked-content sequence(s) (BMC/BDC) never closed by EMC');
        const { findTaggedContentInsideArtifact } = await import('../../../../src/services/pdf/pdf-artifact-tagger');
        expect(findTaggedContentInsideArtifact(content)).toEqual([]);
      });

      it('flags an EMC with nothing open', async () => {
        const issues = await unbalancedIssues(`${PARAGRAPHS}EMC\n`);
        expect(issues).toHaveLength(1);
        expect(issues[0].message).toContain('1 EMC operator(s) with no sequence open');
      });

      it('does not flag a balanced page whose inline-image data holds ( and <', async () => {
        const content =
          '/Figure <</MCID 2>> BDC\nq 2 0 0 1 72 600 cm\nBI /W 2 /H 1 /BPC 8 /CS /G ID (< EI\nQ\nEMC\n' + PARAGRAPHS;
        expect(await unbalancedIssues(content)).toHaveLength(0);
      });

      it('does not flag a page whose closing EMC sits in a /Contents segment that cannot be decoded', async () => {
        const doc = await PDFDocument.create();
        const page = doc.addPage([612, 792]);
        const readable = doc.context.register(doc.context.flateStream(Buffer.from('/Artifact BMC\nBT /F1 9 Tf 300 40 Td (7) Tj ET\n', 'latin1')));
        // An unsupported filter: decodePageContent skips this segment.
        const unreadable = doc.context.register(doc.context.stream(Buffer.from('EMC\n', 'latin1'), { Filter: 'JBIG2Decode' }));
        page.node.set(PDFName.of('Contents'), doc.context.obj([readable, unreadable]));
        const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc: doc };
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));
        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
        expect(result.issues.filter((i) => i.code === 'MARKED-CONTENT-UNBALANCED')).toHaveLength(0);
      });

      it('guard: the same page with both segments readable is flagged when the EMC is missing', async () => {
        const doc = await PDFDocument.create();
        const page = doc.addPage([612, 792]);
        const first = doc.context.register(doc.context.flateStream(Buffer.from('/Artifact BMC\nBT /F1 9 Tf 300 40 Td (7) Tj ET\n', 'latin1')));
        const second = doc.context.register(doc.context.flateStream(Buffer.from('BT (x) Tj ET\n', 'latin1')));
        page.node.set(PDFName.of('Contents'), doc.context.obj([first, second]));
        const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc: doc };
        vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
        vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
        vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));
        const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');
        expect(result.issues.filter((i) => i.code === 'MARKED-CONTENT-UNBALANCED')).toHaveLength(1);
      });

      it('guard: a balanced page is not flagged', async () => {
        expect(await unbalancedIssues('/Artifact BMC\nBT /F1 9 Tf 300 40 Td (7) Tj ET\nEMC\n' + PARAGRAPHS)).toHaveLength(0);
      });
    });

    it('flags a cm operator with too few operands', async () => {
      const { mockParsedPdf } = await docWithPageContent('1 0 0 1 cm\n', true);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR');
      expect(issue).toBeDefined();
      expect(issue?.message).toContain("'cm' operator has 4 preceding numeric operand(s), expected 6");
    });

    it('runs on an UNTAGGED document too, unlike the structure-tree check', async () => {
      const { mockParsedPdf } = await docWithPageContent('0.5 0.5 rg\n', false);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(false));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.find(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR')).toBeDefined();
    });

    /**
     * Real, confirmed-live incident (T3, X7,
     * X5, all 2026-11-21): a naive content.split(/\s+/) treats
     * PDF32000 7.3.4.2's own string-literal line-continuation escape
     * (REVERSE SOLIDUS immediately followed by an end-of-line, which
     * renders as no character at all) as a token boundary, splitting an
     * ordinary word like "pedaling" (shown via Tj/TJ) into two fake
     * tokens the instant its tail collides with a tracked operator name --
     * here "pedalin\<CR>g" becomes "pedalin\" and "g", and "g" gets
     * flagged as a standalone fill-color operator with 0 operands. All 14
     * real-world findings of this code across those 3 documents were this
     * exact false positive, not a real defect.
     */
    it('does NOT flag an ordinary word ending in a tracked operator name, split across a string-literal line-continuation escape', async () => {
      // "pedalin\<CR>g c)" -- renders as "pedalin" + "g" + " " + "c" = "pedaling c" with no real character at the escape.
      const { mockParsedPdf } = await docWithPageContent('BT\n(the pedalin\\\rg c)-15 (ycle)Tj\nET\n', true);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.filter(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR')).toHaveLength(0);
    });

    it('does NOT flag a unit abbreviation ("6 cm proximal") inside ordinary prose, even though a real number precedes it', async () => {
      const { mockParsedPdf } = await docWithPageContent('BT\n(about 6 cm proximal)Tj\nET\n', true);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.issues.filter(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR')).toHaveLength(0);
    });

    it('still flags a REAL malformed operator sitting right next to a string literal containing operator-like text', async () => {
      const { mockParsedPdf } = await docWithPageContent('BT\n(about 6 cm proximal)Tj\nET\n0.5 0.5 rg\n', true);
      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructureFor(true));

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const findings = result.issues.filter(i => i.code === 'CONTENT-STREAM-MALFORMED-OPERATOR');
      expect(findings).toHaveLength(1);
      expect(findings[0].message).toContain("'rg' operator has 2 preceding numeric operand(s), expected 3");
    });
  });

  describe('heading validation', () => {
    it('should identify missing H1 heading', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'missing-h1',
            severity: 'major' as const,
            description: 'Document has no H1 heading',
            location: 'Document',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      // No standalone Matterhorn condition matches "no H1 anywhere" -- was
      // previously mismapped to 14-003 (whose real text is "heading levels
      // skip", not this), a bug found and fixed alongside adding 14-002/
      // 14-006/14-007 coverage. See the 'skipped-level' test below for
      // where 14-003 actually belongs now.
      const h1Issue = result.issues.find(i => i.code === 'HEADING-MISSING-H1');
      expect(h1Issue).toBeDefined();
      expect(h1Issue?.severity).toBe('serious');
      expect(h1Issue?.matterhornCheckpoint).toBeUndefined();
      expect(h1Issue?.wcagCriteria).toContain('1.3.1');
      expect(h1Issue?.wcagCriteria).toContain('2.4.6');
    });

    it('should identify skipped heading levels', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'skipped-level',
            severity: 'major' as const,
            description: 'Heading level skipped from H1 to H3',
            location: 'Page 2',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const skipIssue = result.issues.find(i => i.code === 'HEADING-SKIP');
      expect(skipIssue).toBeDefined();
      expect(skipIssue?.severity).toBe('serious');
      expect(skipIssue?.suggestion).toContain('not skipping levels');
      // This is the real Matterhorn 14-003 ("heading levels skip") --
      // previously unmapped entirely, so a genuine skip never showed up as
      // a FAIL in the PAC compliance report at all.
      expect(skipIssue?.matterhornCheckpoint).toBe('14-003');
      expect(skipIssue?.matterhornHow).toBe('M');
    });

    it('identifies Matterhorn 14-002: first heading tag is not H1', async () => {
      const mockParsedPdf = createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true });
      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'first-heading-not-h1',
            severity: 'major' as const,
            description: 'Document uses numbered headings, but the first heading tag is H2, not H1.',
            location: 'Page 1',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'HEADING-FIRST-NOT-H1');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('moderate');
      expect(issue?.matterhornCheckpoint).toBe('14-002');
      expect(issue?.matterhornHow).toBe('M');
    });

    it('identifies Matterhorn 14-006: a structure element has more than one direct H tag', async () => {
      const mockParsedPdf = createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true });
      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'multiple-headings-one-node',
            severity: 'minor' as const,
            description: 'A structure element directly contains more than one heading (H) tag.',
            location: 'Page 3',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'HEADING-MULTIPLE-IN-NODE');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('minor');
      expect(issue?.matterhornCheckpoint).toBe('14-006');
      expect(issue?.matterhornHow).toBe('M');
    });

    it('identifies Matterhorn 14-007: document mixes the generic H tag with numbered H1-H9 tags', async () => {
      const mockParsedPdf = createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true });
      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'mixed-heading-tag-types',
            severity: 'minor' as const,
            description: 'Document uses both the generic H tag and numbered heading tags (H1-H9).',
            location: 'Document',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const issue = result.issues.find(i => i.code === 'HEADING-MIXED-TAG-TYPES');
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe('minor');
      expect(issue?.matterhornCheckpoint).toBe('14-007');
      expect(issue?.matterhornHow).toBe('M');
    });

    it('should identify multiple H1 headings as moderate issue', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'multiple-h1',
            severity: 'minor' as const,
            description: 'Document has 3 H1 headings',
            location: 'Document',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const multiH1Issue = result.issues.find(i => i.code === 'HEADING-MULTIPLE-H1');
      expect(multiH1Issue).toBeDefined();
      expect(multiH1Issue?.severity).toBe('moderate');
    });
  });

  describe('reading order validation', () => {
    it('should identify illogical reading order', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: false,
        readingOrderIssues: [
          {
            type: 'column-confusion',
            description: 'Multi-column layout detected without proper tagging',
            pageNumber: 3,
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const readingOrderIssue = result.issues.find(i => i.code === 'MATTERHORN-12-001');
      expect(readingOrderIssue).toBeDefined();
      expect(readingOrderIssue?.severity).toBe('serious');
      expect(readingOrderIssue?.wcagCriteria).toContain('1.3.2');

      const columnIssue = result.issues.find(i => i.code === 'READING-ORDER-COLUMNS');
      expect(columnIssue).toBeDefined();
      expect(columnIssue?.location).toContain('Page 3');
    });
  });

  // Table validation was removed from this validator — pdf-table.validator.ts
  // is now the sole source of table issues (see that validator's own tests).
  // This validator used to independently re-derive TABLE-ACCESSIBILITY/
  // TABLE-INACCESSIBLE from the same structureAnalyzerService table data,
  // which double-reported every real table issue since the two validators'
  // differing source/code/message meant the shared dedup pass never
  // recognized them as the same underlying problem.

  describe('list validation', () => {
    it('should identify lists in untagged PDF', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: false,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: false,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        lists: [
          {
            id: 'list_p1_0',
            pageNumber: 1,
            type: 'unordered',
            itemCount: 5,
            items: [],
            position: { x: 50, y: 100 },
            isProperlyTagged: false,
          },
          {
            id: 'list_p2_0',
            pageNumber: 2,
            type: 'ordered',
            itemCount: 3,
            items: [],
            position: { x: 50, y: 150 },
            isProperlyTagged: false,
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const listIssue = result.issues.find(i => i.code === 'LIST-NOT-TAGGED');
      expect(listIssue).toBeDefined();
      expect(listIssue?.severity).toBe('moderate');
      expect(listIssue?.message).toContain('2 list(s)');
    });

    it('should identify improperly tagged lists', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: true,
        hasLanguage: true,
        hasTitle: true,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        lists: [
          {
            id: 'list_p1_0',
            pageNumber: 1,
            type: 'unordered',
            itemCount: 5,
            items: [],
            position: { x: 50, y: 100 },
            isProperlyTagged: false,
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const listIssue = result.issues.find(i => i.code === 'LIST-IMPROPER-MARKUP');
      expect(listIssue).toBeDefined();
      expect(listIssue?.severity).toBe('moderate');
      expect(listIssue?.location).toContain('Page 1');
      expect(listIssue?.suggestion).toContain('L (list), LI (list item)');
    });
  });

  describe('boundingBox coverage', () => {
    // Table boundingBox coverage now lives entirely in pdf-table.validator.ts's
    // own tests — this validator no longer emits table issues at all.

    it('does not attach a boundingBox to heading issues (no per-element geometry)', async () => {
      const mockParsedPdf = createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true });
      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        headingIssues: [
          {
            type: 'missing-h1',
            severity: 'major' as const,
            description: 'Document has no H1 heading',
            location: 'Document',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const heading = result.issues.find(i => i.code === 'HEADING-MISSING-H1');
      expect(heading).toBeDefined();
      expect(heading?.boundingBox).toBeUndefined();
    });

    it('does not attach a boundingBox to list issues (ListInfo has no width/height)', async () => {
      const mockParsedPdf = createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true });
      const mockStructure = createMockStructure({
        isTaggedPDF: true,
        hasProperHeadingHierarchy: true,
        hasDocumentLanguage: true,
        hasLogicalReadingOrder: true,
        lists: [
          {
            id: 'list_p1_0',
            pageNumber: 1,
            type: 'unordered',
            itemCount: 5,
            items: [],
            position: { x: 50, y: 100 },
            isProperlyTagged: false,
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      const list = result.issues.find(i => i.code === 'LIST-IMPROPER-MARKUP');
      expect(list).toBeDefined();
      expect(list?.boundingBox).toBeUndefined();
    });
  });

  describe('summary calculation', () => {
    it('should correctly calculate issue summary', async () => {
      const mockParsedPdf = createMockParsedPdf({
        isTagged: false,
        hasLanguage: false,
        hasTitle: false,
      });

      const mockStructure = createMockStructure({
        isTaggedPDF: false,
        hasProperHeadingHierarchy: false,
        hasDocumentLanguage: false,
        hasLogicalReadingOrder: false,
        headingIssues: [
          {
            type: 'missing-h1',
            severity: 'major' as const,
            description: 'Document has no H1 heading',
            location: 'Document',
            wcagCriterion: '1.3.1',
          },
        ],
      });

      vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
      vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(mockStructure);

      const result = await pdfStructureValidator.validateFromFile('/path/to/test.pdf');

      expect(result.summary.total).toBe(result.issues.length);
      expect(result.summary.total).toBeGreaterThan(0);
      expect(result.summary.critical + result.summary.serious + result.summary.moderate + result.summary.minor)
        .toBe(result.summary.total);
    });
  });
});

// Helper functions to create mock data

function createMockParsedPdf(options: {
  isTagged: boolean;
  hasLanguage: boolean;
  hasTitle: boolean;
  /** Overrides the default 'Test Document' title when hasTitle is true -- for a leaked-filename title test. */
  title?: string;
}): ParsedPDF {
  return {
    structure: {
      pageCount: 10,
      metadata: {
        isTagged: options.isTagged,
        language: options.hasLanguage ? 'en' : undefined,
        title: options.hasTitle ? (options.title ?? 'Test Document') : undefined,
        suspect: false,
        hasAcroForm: false,
      },
      outline: [],
      pages: Array.from({ length: 10 }, (_, i) => ({
        pageNumber: i + 1,
        width: 612,
        height: 792,
        tags: [],
        images: [],
        links: [],
        annotations: [],
      })),
    },
    pdfLibDoc: {} as ParsedPDF['pdfLibDoc'],
    pdfjsDoc: {} as ParsedPDF['pdfjsDoc'],
  };
}

function createMockStructure(options: {
  isTaggedPDF: boolean;
  hasProperHeadingHierarchy: boolean;
  hasDocumentLanguage: boolean;
  hasLogicalReadingOrder: boolean;
  headingIssues?: Array<{
    type:
      | 'missing-h1'
      | 'multiple-h1'
      | 'skipped-level'
      | 'improper-nesting'
      | 'first-heading-not-h1'
      | 'multiple-headings-one-node'
      | 'mixed-heading-tag-types';
    severity: 'critical' | 'major' | 'minor';
    description: string;
    location: string;
    wcagCriterion: string;
  }>;
  readingOrderIssues?: Array<{
    type: 'visual-order' | 'column-confusion' | 'float-interruption' | 'table-reading';
    description: string;
    pageNumber: number;
    location?: string;
  }>;
  tables?: Array<{
    id: string;
    pageNumber: number;
    position: { x: number; y: number; width: number; height: number };
    rowCount: number;
    columnCount: number;
    hasHeaderRow: boolean;
    hasHeaderColumn: boolean;
    hasSummary: boolean;
    cells: TableCell[];
    issues: string[];
    isAccessible: boolean;
  }>;
  lists?: Array<{
    id: string;
    pageNumber: number;
    type: 'ordered' | 'unordered' | 'definition';
    itemCount: number;
    items: unknown[];
    position: { x: number; y: number };
    isProperlyTagged: boolean;
  }>;
}): DocumentStructure {
  return {
    isTaggedPDF: options.isTaggedPDF,
    headings: {
      headings: [],
      hasProperHierarchy: options.hasProperHeadingHierarchy,
      hasH1: true,
      multipleH1: false,
      skippedLevels: [],
      issues: options.headingIssues || [],
    },
    tables: options.tables || [],
    lists: options.lists || [],
    links: [],
    readingOrder: {
      isLogical: options.hasLogicalReadingOrder,
      hasStructureTree: options.isTaggedPDF,
      issues: options.readingOrderIssues || [],
      confidence: options.hasLogicalReadingOrder ? 0.9 : 0.5,
    },
    language: {
      documentLanguage: options.hasDocumentLanguage ? 'en' : undefined,
      hasDocumentLanguage: options.hasDocumentLanguage,
      languageChanges: [],
      issues: [],
    },
    bookmarks: [],
    formFields: [],
    accessibilityScore: 85,
    summary: {
      totalHeadings: 0,
      totalTables: options.tables?.length || 0,
      totalLists: options.lists?.length || 0,
      totalLinks: 0,
      totalImages: 0,
      totalFormFields: 0,
      criticalIssues: 0,
      majorIssues: 0,
      minorIssues: 0,
    },
  };
}

describe('PDFStructureValidator: nested list directly in a list item (LIST-NESTED-L-IN-LI)', () => {
  /** Document > L > LI [LBody(0), nested]; `nestedInBody` puts the nested L inside the LBody instead. */
  async function listDoc(nestedInBody: boolean): Promise<ParsedPDF['pdfLibDoc']> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const page2 = doc.addPage([612, 792]);
    const reg = (o: Record<string, unknown>) => doc.context.register(doc.context.obj(o as never));
    const innerLi = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('LI'), K: [reg({ S: PDFName.of('LBody'), K: 1 })] });
    const nested = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('L'), K: [innerLi] });
    const body = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('LBody'), K: nestedInBody ? [0, nested] : 0 });
    const li = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('LI'), Pg: page2.ref, K: nestedInBody ? [body] : [body, nested] });
    const list = reg({ Type: PDFName.of('StructElem'), S: PDFName.of('L'), K: [li] });
    doc.catalog.set(PDFName.of('StructTreeRoot'), reg({ Type: PDFName.of('StructTreeRoot'), K: [list] }));
    return doc;
  }

  async function validate(pdfLibDoc: ParsedPDF['pdfLibDoc']) {
    const mockParsedPdf = { ...createMockParsedPdf({ isTagged: true, hasLanguage: true, hasTitle: true }), pdfLibDoc };
    vi.mocked(pdfParserService.parse).mockResolvedValue(mockParsedPdf);
    vi.mocked(pdfParserService.close).mockResolvedValue(undefined);
    vi.mocked(structureAnalyzerService.analyzeStructure).mockResolvedValue(createMockStructure({
      isTaggedPDF: true, hasProperHeadingHierarchy: true, hasDocumentLanguage: true, hasLogicalReadingOrder: true,
    }));
    return pdfStructureValidator.validateFromFile('/path/to/test.pdf');
  }

  it('raises one document-wide issue with the count and the list item pages', async () => {
    const result = await validate(await listDoc(false));
    const issues = result.issues.filter(i => i.code === 'LIST-NESTED-L-IN-LI');
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('1 list item(s)');
    expect(issues[0].location).toBe('Pages 2');
    expect(issues[0].pageNumber).toBe(2);
  });

  it('raises nothing when the nested list is inside the LBody', async () => {
    const result = await validate(await listDoc(true));
    expect(result.issues.some(i => i.code === 'LIST-NESTED-L-IN-LI')).toBe(false);
  });
});
