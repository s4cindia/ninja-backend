/**
 * isFilenameLike / deriveAndSetTitle -- design-tool export filename gap.
 *
 * Real incident: T1.pdf's /Info/Title was
 * "9780306406157_PRINT.indd" -- the original InDesign export filename,
 * leaked verbatim. The original isFilenameLike extension list only covered
 * document-format filenames (pdf/docx?/txt/epub), never design-tool export
 * formats, so deriveAndSetTitle treated this filename as "already
 * meaningful" and left it untouched -- PAC flagged "Display of document
 * title in window title" (Matterhorn 06-001).
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFBool, PDFRawStream, PDFString } from 'pdf-lib';
import {
  pdfModifierService,
  isFilenameLike,
  isFilenameLikeTitle,
  isGenericOrPlaceholderAlt,
} from '../../../../src/services/pdf/pdf-modifier.service';

/** A one-element structure tree: StructTreeRoot -> H1 carrying /ActualText. */
function addH1(doc: PDFDocument, actualText: string): void {
  const ctx = doc.context;
  const rootRef = ctx.nextRef();
  const h1 = ctx.register(ctx.obj({ Type: 'StructElem', S: 'H1', P: rootRef, ActualText: PDFString.of(actualText) }));
  ctx.assign(rootRef, ctx.obj({ Type: 'StructTreeRoot', K: [h1] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
}

describe('isFilenameLike', () => {
  it('recognizes design-tool export filenames (.indd/.idml/.ai/.psd/.eps/.qxp)', () => {
    expect(isFilenameLike('9780306406157_PRINT.indd')).toBe(true);
    expect(isFilenameLike('cover-art.ai')).toBe(true);
    expect(isFilenameLike('layout.idml')).toBe(true);
    expect(isFilenameLike('background.psd')).toBe(true);
    expect(isFilenameLike('diagram.eps')).toBe(true);
    expect(isFilenameLike('newsletter.qxp')).toBe(true);
  });

  it('still recognizes the pre-existing document-format filenames (regression)', () => {
    expect(isFilenameLike('report.pdf')).toBe(true);
    expect(isFilenameLike('draft.docx')).toBe(true);
    expect(isFilenameLike('notes.txt')).toBe(true);
    expect(isFilenameLike('book.epub')).toBe(true);
    expect(isFilenameLike('a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toBe(true); // UUID
    expect(isFilenameLike('9791090636071')).toBe(true); // long digit-only code
  });

  it('does not flag a genuinely meaningful title', () => {
    expect(isFilenameLike('A Field Guide to Rivers')).toBe(false);
    expect(isFilenameLike('The Fundamentals of River Ecology')).toBe(false);
  });
});

describe('isFilenameLikeTitle (title-only rules)', () => {
  it('recognizes a job file stem: underscore-joined tokens with a long digit run (QC F-01)', () => {
    expect(isFilenameLikeTitle('Name_123456_9780306406157')).toBe(true);
    expect(isFilenameLikeTitle('Book_123456_draft')).toBe(true);
    expect(isFilenameLikeTitle('Title_12345')).toBe(true);
  });

  it('recognizes an ISBN-13 inside a title string', () => {
    expect(isFilenameLikeTitle('9780306406157 print')).toBe(true);
    expect(isFilenameLikeTitle('Rivers-9791090636071')).toBe(true);
  });

  it('still includes every isFilenameLike rule', () => {
    expect(isFilenameLikeTitle('9780306406157_PRINT.indd')).toBe(true);
    expect(isFilenameLikeTitle('a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toBe(true);
  });

  it('does not flag real titles that contain numbers or underscores', () => {
    expect(isFilenameLikeTitle('1984')).toBe(false);
    expect(isFilenameLikeTitle('Rivers of the World, 2nd Edition (2026)')).toBe(false);
    expect(isFilenameLikeTitle('Field_Notes')).toBe(false);
    expect(isFilenameLikeTitle('Population 12345 and Beyond')).toBe(false);
  });

  it('stays out of the alt-text check: authored alt text with an ISBN or code is not a placeholder', () => {
    expect(isFilenameLike('Barcode for ISBN 9780306406157')).toBe(false);
    expect(isGenericOrPlaceholderAlt('Barcode for ISBN 9780306406157')).toBe(false);
    expect(isGenericOrPlaceholderAlt('Sample_12345_label')).toBe(false);
  });
});

describe('deriveAndSetTitle', () => {
  it('replaces a leaked .indd export filename rather than keeping it as "already meaningful"', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.setTitle('9780306406157_PRINT.indd');

    const result = await pdfModifierService.deriveAndSetTitle(doc, 'fallback-filename-stem');

    expect(result.success).toBe(true);
    expect(result.before).toBe('9780306406157_PRINT.indd');
    // No H1 in this minimal test doc's structure tree -- falls through to the filename stem.
    expect(doc.getTitle()).toBe('fallback-filename-stem');
    expect(doc.getTitle()).not.toBe('9780306406157_PRINT.indd');
  });

  it('prefers the title page over the filename stem, and sets Info, XMP and DisplayDocTitle', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.setTitle('Name_123456_9780306406157');

    const result = await pdfModifierService.deriveAndSetTitle(doc, 'Name_123456_9780306406157', {
      titlePageTitle: 'A Field Guide to Rivers: Crossings, Currents and Floods',
    });

    expect(result.success).toBe(true);
    expect(doc.getTitle()).toBe('A Field Guide to Rivers: Crossings, Currents and Floods');
    const prefs = doc.catalog.lookup(PDFName.of('ViewerPreferences'), PDFDict);
    expect(prefs.get(PDFName.of('DisplayDocTitle'))).toBe(PDFBool.True);
    const xmp = doc.context.lookup(doc.catalog.get(PDFName.of('Metadata'))!, PDFRawStream);
    expect(Buffer.from(xmp.contents).toString('utf8')).toContain('A Field Guide to Rivers: Crossings, Currents and Floods');
  });

  it('does not set a filename-like stem when there is no title page and no H1 (F-01 must not return)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.setTitle('9780306406157_PRINT.indd');

    const result = await pdfModifierService.deriveAndSetTitle(doc, 'Name_123456_9780306406157', { titlePageTitle: null });

    expect(result.success).toBe(false);
    expect(doc.getTitle()).toBe('9780306406157_PRINT.indd');
    expect(doc.catalog.get(PDFName.of('ViewerPreferences'))).toBeUndefined();
    expect(doc.catalog.get(PDFName.of('Metadata'))).toBeUndefined();
  });

  it('leaves a document with no title untitled rather than using a filename-like stem', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);

    const result = await pdfModifierService.deriveAndSetTitle(doc, 'Book_123456_draft');

    expect(result.success).toBe(false);
    expect(doc.getTitle()).toBeUndefined();
  });

  it('uses a real first-H1 text when there is no title page', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    addH1(doc, 'River Ecology');

    await pdfModifierService.deriveAndSetTitle(doc, 'Name_123456_9780306406157');

    expect(doc.getTitle()).toBe('River Ecology');
  });

  it('skips a filename-like first-H1 text the same way as a filename-like stem', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    addH1(doc, 'Book_123456_draft');

    const result = await pdfModifierService.deriveAndSetTitle(doc, 'Name_123456_9780306406157');

    expect(result.success).toBe(false);
    expect(doc.getTitle()).toBeUndefined();
  });

  it('ignores a title-page title that is itself a file name', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);

    await pdfModifierService.deriveAndSetTitle(doc, 'stem', { titlePageTitle: 'Book_123456_draft' });

    expect(doc.getTitle()).toBe('stem');
  });

  it('keeps an existing real title even when a title-page title is offered', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.setTitle('River Ecology');

    await pdfModifierService.deriveAndSetTitle(doc, 'stem', { titlePageTitle: 'Something Else' });

    expect(doc.getTitle()).toBe('River Ecology');
  });

  it('keeps an already-meaningful existing title untouched', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.setTitle('A Field Guide to Rivers');

    const result = await pdfModifierService.deriveAndSetTitle(doc, 'fallback-filename-stem');

    expect(result.success).toBe(true);
    expect(doc.getTitle()).toBe('A Field Guide to Rivers');
  });
});
