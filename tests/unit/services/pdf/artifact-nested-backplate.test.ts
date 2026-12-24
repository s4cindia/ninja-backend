/**
 * A contrast backplate drawn inside a page-number Artifact, then ordinary
 * tagged paragraphs. The backplate's property list carries `true`
 * (`/NinjaBackplate true`), which the content tokenizer used to read as an
 * operator: the operand list ended there, the BDC took `>>` as its tag, the
 * split fix saw a real tag inside an Artifact and inserted EMC inside the
 * dictionary. The page-number Artifact then never closed and hid every
 * paragraph after it.
 */

import { describe, it, expect } from 'vitest';
import { tokenize } from '../../../../src/services/zone-extractor/seam-c/content-stream';
import {
  findTaggedContentInsideArtifact,
  splitArtifactAroundTaggedContent,
} from '../../../../src/services/pdf/pdf-artifact-tagger';
import { backplateMarkerOpen } from '../../../../src/services/pdf/contrast-backplate-marker';

const PLATE = `${backplateMarkerOpen(300, 40, 12, 10, false)}0 0 0 rg\n300 40 12 10 re\nf\n1 1 1 rg\nEMC\n`;

/** Page-number Artifact holding a backplate, then two tagged paragraphs. */
const PAGE =
  '/Artifact <</Type /Pagination>> BDC\n' +
  PLATE +
  'BT /F1 9 Tf 302 42 Td (7) Tj ET\n' +
  'EMC\n' +
  '/P <</MCID 0>> BDC\nBT /F1 10 Tf 72 700 Td (Alpha beta) Tj ET\nEMC\n' +
  '/P <</MCID 1>> BDC\nBT /F1 10 Tf 72 680 Td (Gamma delta) Tj ET\nEMC\n';

/** For each MCID-carrying BDC, how many Artifacts are open around it. */
function artifactDepthAtEachMcid(content: string): number[] {
  const tokens = tokenize(content);
  const stack: boolean[] = [];
  const operands: typeof tokens = [];
  const depths: number[] = [];
  for (const tk of tokens) {
    if (tk.t !== 'op') { operands.push(tk); continue; }
    if (tk.v === 'BDC' || tk.v === 'BMC') {
      if (operands.some((o) => o.t === 'name' && o.v === '/MCID')) depths.push(stack.filter(Boolean).length);
      stack.push(operands[0]?.v === '/Artifact');
    } else if (tk.v === 'EMC') {
      stack.pop();
    }
    operands.length = 0;
  }
  return depths;
}

describe('content tokenizer: true, false and null', () => {
  it('reads them as operands, so a BDC keeps its tag', () => {
    const tokens = tokenize('/Artifact <</A true /B false /C null>> BDC');
    const kinds = tokens.map((t) => t.t);
    expect(kinds.filter((k) => k === 'op')).toEqual(['op']);
    expect(tokens.filter((t) => t.t === 'k').map((t) => t.v)).toEqual(['true', 'false', 'null']);
    expect(tokens[tokens.length - 1].v).toBe('BDC');
  });

  it('still reads an operator that merely starts with those letters as an operator', () => {
    const tokens = tokenize('truex nullify');
    expect(tokens.map((t) => t.t)).toEqual(['op', 'op']);
  });
});

describe('split fix: a backplate inside a page-number Artifact', () => {
  it('is not a violation', () => {
    expect(findTaggedContentInsideArtifact(PAGE)).toEqual([]);
  });

  it('leaves the page unchanged, so the paragraphs stay outside every Artifact', () => {
    const result = splitArtifactAroundTaggedContent(PAGE);
    expect(result.count).toBe(0);
    expect(result.content).toBe(PAGE);
    expect(artifactDepthAtEachMcid(result.content)).toEqual([0, 0]);
  });

  it('a plain /NinjaBackplate sequence inside an Artifact is not a violation either', () => {
    const page = PAGE.replace(backplateMarkerOpen(300, 40, 12, 10, false), backplateMarkerOpen(300, 40, 12, 10, true));
    expect(page).toContain('/NinjaBackplate BMC');
    expect(findTaggedContentInsideArtifact(page)).toEqual([]);
  });

  it('a backplate-form BDC carrying an MCID-less property list is skipped by its marker alone', () => {
    // Guard: the marker check, not only the tokenizer, keeps the plate out.
    const page = PAGE.replace('/Artifact <</Type /Background', '/Span <</Type /Background');
    expect(page).toContain('/Span <</Type /Background');
    expect(findTaggedContentInsideArtifact(page)).toEqual([]);
  });

  it('guard: a real tagged span beside the backplate is still split out', () => {
    const page = PAGE.replace('BT /F1 9 Tf 302 42 Td (7) Tj ET\n', '/Span <</MCID 9>> BDC\nBT /F1 9 Tf 302 42 Td (7) Tj ET\nEMC\n');
    const violations = findTaggedContentInsideArtifact(page);
    expect(violations).toHaveLength(1);
    expect(page.slice(violations[0].closeArtifactBefore)).toMatch(/^\/Span <<\/MCID 9>> BDC/);
    const result = splitArtifactAroundTaggedContent(page);
    expect(findTaggedContentInsideArtifact(result.content)).toEqual([]);
    expect(artifactDepthAtEachMcid(result.content)).toEqual([0, 0, 0]);
  });
});
