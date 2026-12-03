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
import { PDFDocument, PDFName, PDFDict, PDFBool, PDFRawStream } from 'pdf-lib';
import { pdfModifierService, isFilenameLike } from '../../../../src/services/pdf/pdf-modifier.service';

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

  it('recognizes a job file stem: underscore-joined tokens with a long digit run (QC F-01)', () => {
    expect(isFilenameLike('Name_123456_9780306406157')).toBe(true);
    expect(isFilenameLike('Book_123456_draft')).toBe(true);
    expect(isFilenameLike('Title_12345')).toBe(true);
  });

  it('recognizes an ISBN-13 inside a title string', () => {
    expect(isFilenameLike('9780306406157 print')).toBe(true);
    expect(isFilenameLike('Rivers-9791090636071')).toBe(true);
  });

  it('does not flag real titles that contain numbers or underscores', () => {
    expect(isFilenameLike('1984')).toBe(false);
    expect(isFilenameLike('Rivers of the World, 2nd Edition (2026)')).toBe(false);
    expect(isFilenameLike('Field_Notes')).toBe(false);
    expect(isFilenameLike('Population 12345 and Beyond')).toBe(false);
  });

  it('does not flag a genuinely meaningful title', () => {
    expect(isFilenameLike('A Field Guide to Rivers')).toBe(false);
    expect(isFilenameLike('The Fundamentals of River Ecology')).toBe(false);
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
