import { describe, it, expect } from 'vitest';
import { ownPaintsContent } from '../../../../src/services/pdf/span-own-paints';
import { findOversizedArtifactSpans, spanPaintColourHash } from '../../../../src/services/pdf/pdf-artifact-tagger';

const between = (content: string, open: string, close = 'EMC') => {
  const start = content.indexOf(open) + open.length;
  return { start, end: content.indexOf(close, start) };
};

describe('ownPaintsContent', () => {
  const content = [
    'q 0 0 1 rg 0 0 50 50 re f Q',
    'BT /F1 10 Tf 10 10 Td (AA) Tj (BB) \' ET',
    '/Im0 Do /Sh0 sh',
    '10 10 100 100 re W n',
    '/Artifact BMC 1 0 0 RG 5 5 m 60 60 l S /Im1 Do EMC',
    '0 0 m 9 9 l S % a comment',
  ].join('\n');
  const out = ownPaintsContent(content, between(content, '/Artifact BMC'));

  it('keeps every operator inside the span as is', () => {
    expect(out).toContain('1 0 0 RG');
    expect(out).toContain('5 5 m');
    expect(out).toContain('60 60 l\nS');
    expect(out).toContain('/Im1 Do');
  });

  it('ends paths outside the span unpainted, keeping their clip', () => {
    expect(out).toContain('0 0 50 50 re\nn');
    expect(out).toContain('10 10 100 100 re\nW\nn');
    expect(out).not.toMatch(/0 0 50 50 re\nf/);
    expect(out.match(/\bS\b/g)).toHaveLength(1);
  });

  it('drops text, images and shadings outside the span, keeping state and line moves', () => {
    expect(out).not.toContain('Tj');
    expect(out).not.toContain('(AA)');
    expect(out).not.toContain('/Im0');
    expect(out).not.toContain('sh');
    expect(out).toContain('/F1 10 Tf');
    expect(out).toContain('10 10 Td');
    expect(out).toContain('T*');
    expect(out).toContain('q\n0 0 1 rg');
    expect(out).not.toContain('comment');
  });

  it('keeps an inline image only inside the span', () => {
    const c = 'BI /W 1 /H 1 ID x EI\n/Artifact BMC BI /W 2 /H 2 ID y EI 0 0 m 1 1 l S EMC';
    const o = ownPaintsContent(c, between(c, '/Artifact BMC'));
    expect(o).not.toContain('/W 1');
    expect(o).toContain('BI /W 2 /H 2 ID y EI');
  });

  it('drops a comment between operands and their operator, so the operator is kept, inside the span and out', () => {
    const c = '0 0 % a note\nm 9 9 l n\n/Artifact BMC 1 % a note\n0 0 RG 5 5 % a note\nm 60 60 l S EMC';
    const o = ownPaintsContent(c, between(c, '/Artifact BMC'));
    expect(o).not.toContain('%');
    expect(o.split('\n')).toEqual(expect.arrayContaining(['0 0 m', '1 0 0 RG', '5 5 m', 'S']));
  });
});

describe('spanPaintColourHash', () => {
  const art = '/Artifact BMC\n' + Array.from({ length: 18 }, () => '0 0 m 10 10 l S').join('\n') + '\nEMC\n';
  const hash = (content: string) => spanPaintColourHash(content, findOversizedArtifactSpans(content).filter((s) => s.hasPathOps)[0]);

  it('is the same for the same colours, set or inherited', () => {
    expect(hash(`0 G\n${art}`)).toBe(hash(`0 G\n${art}`));
    expect(hash(art)).toBe(hash(`q 1 0 0 RG Q\n${art}`));
  });

  it('changes with an inherited stroke colour, not with a fill colour the span never uses', () => {
    expect(hash(`1 0 0 RG\n${art}`)).not.toBe(hash(`0 0 1 RG\n${art}`));
    expect(hash(`1 0 0 rg\n${art}`)).toBe(hash(art));
  });
});
