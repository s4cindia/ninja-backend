import { describe, it, expect } from 'vitest';
import { buildTaggedPdf, mc } from './fixtures/build-tagged-pdf';
import { readTaggedPdfTree } from '../../../../src/services/epub-from-pdf/tagged-pdf-tree-reader';
import { readTaggedPdfTreeInThread, TreeReaderThreadError } from '../../../../src/services/epub-from-pdf/tree-reader-thread';

describe('readTaggedPdfTreeInThread', () => {
  it('returns exactly what the in-process reader returns, and leaves the caller its bytes', async () => {
    const pdf = await buildTaggedPdf({
      lang: 'en',
      title: 'Synthetic Book',
      pages: [mc('H1', 0, 'Chapter One', '{F2}', 720) + mc('P', 1, 'First paragraph.', '{F1}', 700)],
      tree: [{ tag: 'Document', kids: [{ tag: 'H1', kids: [{ mcid: 0 }] }, { tag: 'P', kids: [{ mcid: 1 }] }] }],
    });
    const length = pdf.byteLength;

    const [inThread, inProcess] = [await readTaggedPdfTreeInThread(pdf), await readTaggedPdfTree(pdf)];

    expect(inThread).toEqual(inProcess);
    expect(inThread.lang).toBe('en');
    expect(pdf.byteLength).toBe(length);
  }, 60000);

  it('passes the reader\'s error back from the thread', async () => {
    const error = await readTaggedPdfTreeInThread(new TextEncoder().encode('not a pdf')).catch((e) => e);
    expect(error).toBeInstanceOf(TreeReaderThreadError);
    expect(error.message).toBeTruthy();
  }, 60000);
});
