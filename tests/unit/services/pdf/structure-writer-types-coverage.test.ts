import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

vi.mock('../../../../src/lib/prisma', () => ({ default: {}, prisma: {} }));

import { STRUCTURE_WRITER_TYPES } from '../../../../src/services/pdf/ai-analysis.service';

/**
 * applyApprovedSuggestions fails any suggestion that arrives with no `value`
 * unless its type is in STRUCTURE_WRITER_TYPES. Rule-based types built with
 * no value were added to the dispatch several times without being added to
 * the set, so every batch or Auto Mode apply of them failed. This derives
 * those types from the source itself instead of a hand-kept list:
 *
 *  - value-less: an object literal that sets `suggestionType` (a string, or a
 *    conditional between strings), whose `applyMode` can be 'apply-to-pdf',
 *    and that has no `value` property and no spread (a spread may carry one);
 *  - dispatchable: compared as `suggestionType === '<type>'` inside
 *    applyApprovedSuggestions.
 *
 * Every type that is both must be in the set.
 */
interface Derived { valueless: Set<string>; dispatched: Set<string>; applyMethodFound: boolean }

function stringLiterals(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return stringLiterals(node.expression);
  if (ts.isConditionalExpression(node)) return [...stringLiterals(node.whenTrue), ...stringLiterals(node.whenFalse)];
  return [];
}

function derive(source: string): Derived {
  const sf = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const valueless = new Set<string>();
  const dispatched = new Set<string>();
  let applyMethod: ts.MethodDeclaration | null = null;

  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const props = new Map<string, ts.ObjectLiteralElementLike>();
      for (const p of node.properties) if (p.name) props.set(p.name.getText(sf), p);
      const typeProp = props.get('suggestionType');
      const modeProp = props.get('applyMode');
      if (typeProp && modeProp && ts.isPropertyAssignment(typeProp) && ts.isPropertyAssignment(modeProp)
        && stringLiterals(modeProp.initializer).includes('apply-to-pdf')
        && !props.has('value') && !node.properties.some(ts.isSpreadAssignment)) {
        for (const t of stringLiterals(typeProp.initializer)) valueless.add(t);
      }
    }
    if (ts.isMethodDeclaration(node) && node.name.getText(sf) === 'applyApprovedSuggestions') applyMethod = node;
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const collect = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      && ts.isIdentifier(node.left) && node.left.text === 'suggestionType' && ts.isStringLiteralLike(node.right)) {
      dispatched.add(node.right.text);
    }
    ts.forEachChild(node, collect);
  };
  if (applyMethod) collect(applyMethod);
  return { valueless, dispatched, applyMethodFound: applyMethod !== null };
}

const missingFrom = (d: Derived, set: ReadonlySet<string>): string[] =>
  [...d.valueless].filter((t) => d.dispatched.has(t) && !set.has(t)).sort();

describe('STRUCTURE_WRITER_TYPES coverage', () => {
  it('derivation finds a value-less dispatched type missing from a set, and ignores ones with a value or not applied', () => {
    const source = `
      function build(kind) {
        if (kind === 1) return { suggestionType: 'alpha-fix', applyMode: 'apply-to-pdf' };
        if (kind === 2) return { suggestionType: kind ? 'beta-fix' : 'gamma-fix', applyMode: mode === 'g' ? 'guidance-only' : 'apply-to-pdf' };
        if (kind === 3) return { suggestionType: 'delta-fix', value: 'x', applyMode: 'apply-to-pdf' };
        if (kind === 4) return { suggestionType: 'epsilon-fix', applyMode: 'guidance-only' };
        return { suggestionType: 'zeta-fix', applyMode: 'apply-to-pdf' };
      }
      class S {
        async applyApprovedSuggestions() {
          if (suggestionType === 'alpha-fix') {} else if (suggestionType === 'beta-fix' || suggestionType === 'gamma-fix') {}
          else if (suggestionType === 'delta-fix') {} else if (suggestionType === 'epsilon-fix') {}
        }
      }`;
    const d = derive(source);
    expect(d.applyMethodFound).toBe(true);
    // zeta-fix is value-less but never dispatched: no branch, so the set can't help it.
    expect(missingFrom(d, new Set(['alpha-fix']))).toEqual(['beta-fix', 'gamma-fix']);
  });

  it('every value-less, dispatchable suggestion type in ai-analysis.service.ts is in STRUCTURE_WRITER_TYPES', () => {
    const file = path.resolve(__dirname, '../../../../src/services/pdf/ai-analysis.service.ts');
    const d = derive(fs.readFileSync(file, 'utf8'));
    // Guards against the derivation silently matching nothing after a refactor.
    expect(d.applyMethodFound).toBe(true);
    expect(d.dispatched.size).toBeGreaterThan(40);
    expect(d.valueless.size).toBeGreaterThan(20);
    expect(d.valueless.has('hyphenated-line-break-fix')).toBe(true);
    expect(missingFrom(d, STRUCTURE_WRITER_TYPES)).toEqual([]);
  });
});
