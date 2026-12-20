/**
 * What a top-level `/PlacedPDF` block (findPlacedPdfSpans) already holds.
 *
 * An auto-tagger may tag the text inside a placed block (a boxed text panel,
 * say) with ordinary MCID sequences while leaving the `/PlacedPDF` wrapper
 * itself in place. Such a block is not untagged, and retagging its opener as
 * a `/Figure` with an MCID would open every one of those sequences inside the
 * Figure's own: each piece of text would belong to two structure elements
 * (MARKED-CONTENT-NESTED-MCID).
 *
 * MCIDs are read the same way the nested-MCID check reads them (see
 * nested-marked-content.ts): inline property dictionaries, or for the named
 * form the page's /Resources /Properties entry.
 */

import { tokenize } from '../zone-extractor/seam-c/content-stream';
import { markedContentOpenings, effectiveMcid } from './figure-content-tagger';
import type { PlacedPdfSpan } from './pdf-artifact-tagger';

export interface PlacedPdfContent {
  /** MCID-bearing marked-content sequences opened inside the block. */
  taggedSequences: number;
  /** Painting, text-showing, shading, XObject and inline-image operators inside the block that sit outside any nested /Artifact. */
  untaggedDrawableOps: number;
}

const DRAWABLE_OPS = new Set([
  'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'S', 's',
  'Tj', 'TJ', "'", '"',
  'sh', 'Do', 'BI',
]);

/** The tagged sequences and untagged drawable operators inside one /PlacedPDF block. */
export function placedPdfSpanContent(
  content: string,
  span: PlacedPdfSpan,
  propertyMcid: (name: string) => number | null = () => null,
): PlacedPdfContent {
  const inner = content.slice(span.contentStart, span.closeOpStart);

  let taggedSequences = 0;
  for (const o of markedContentOpenings(inner)) {
    if (effectiveMcid(o.opened, propertyMcid) !== null) taggedSequences++;
  }

  let untaggedDrawableOps = 0;
  // Depth of marked content opened inside the block, and how many of those
  // levels are /Artifact: content under an Artifact is already marked.
  const artifactAt: boolean[] = [];
  let artifactDepth = 0;
  let lastName = '';
  let lastNameIsFirstOperand = false;
  let operandCount = 0;
  const tokens = tokenize(inner);
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') {
      if (operandCount === 0 && tk.v.startsWith('/')) { lastName = tk.v; lastNameIsFirstOperand = true; }
      operandCount++;
      continue;
    }
    const op = tk.v;
    if (op === 'BDC' || op === 'BMC') {
      const isArtifact = lastNameIsFirstOperand && lastName === '/Artifact';
      artifactAt.push(isArtifact);
      if (isArtifact) artifactDepth++;
    } else if (op === 'EMC') {
      if (artifactAt.pop()) artifactDepth--;
    } else if (DRAWABLE_OPS.has(op)) {
      if (artifactDepth === 0) untaggedDrawableOps++;
      if (op === 'BI') {
        // Skip the inline image's binary payload (same hazard as the other
        // scanners in pdf-artifact-tagger.ts).
        const idm = /\bID\b/.exec(inner.slice(tk.end));
        const from = idm ? tk.end + idm.index + 2 : tk.end;
        const eim = /\sEI\b/.exec(inner.slice(from));
        const eiEnd = eim ? from + eim.index + eim[0].length : inner.length;
        while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
      }
    }
    operandCount = 0;
    lastNameIsFirstOperand = false;
  }

  return { taggedSequences, untaggedDrawableOps };
}
