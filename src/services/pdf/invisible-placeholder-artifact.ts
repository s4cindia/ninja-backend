/**
 * Invisible placeholder text (a fill-in "blank" word, or a run of
 * underscores, dots or dashes drawn in the colour of the page under it)
 * marked /Artifact, for invisible-text-artifact-fix.
 *
 * Such a placeholder usually sits inside a real tagged span, between real
 * text, often in the same BT...ET as that text. Moving the whole text object
 * out of the tag (the slug-line path) would take the real text with it, so a
 * placeholder is handled here instead: the one show that draws it is located
 * exactly, and the span is split around it, so only that show becomes an
 * Artifact and the rest of the span keeps its tag (a new MCID on the same
 * element for the part after the placeholder).
 *
 * Every step declines rather than guesses, leaving the issue flagged:
 * - the item's text must be a placeholder token, and exactly one show on the
 *   item's line position must draw exactly that text (pdfjs glyph text);
 * - the show's own fill colour must equal the solid fill under it (page
 *   colours), and the item's box must render as one flat colour (pixels,
 *   checked by the caller);
 * - the show's innermost marked content must be a BDC with an inline MCID
 *   and nothing else in its properties, inside the same text object as the
 *   show; no enclosing sequence may be an Artifact, carry an MCID of its own,
 *   or carry alternate or replacement text;
 * - after the rewrite, the stream with every marked-content operator removed
 *   must be byte-for-byte what it was (nothing drawn changes), the balance
 *   must not change, MCIDs must stay unique, and the element's shows must be
 *   its old shows minus the placeholder, in order.
 */
import { PDFArray, PDFDict, PDFName, PDFNull, PDFNumber, PDFRef, type PDFDocument, type PDFObject } from 'pdf-lib';
import { tokenizeSkippingInlineImageData } from './mcid-bounding-box';
import { findRunAnchors, textShowOpStarts, textRenderModesInRange } from './contrast-content-stream';
import { runStartsForItem, showOpText, contrastRatioOfRgb } from './contrast-stream-measure';
import {
  glyphCoreBox,
  solidBackgroundFromOperatorList,
  textShowFillColors,
  textShowOpIndices,
  type PageOperatorList,
} from './contrast-solid-background';
import { findMarkedBackplateBoxes } from './contrast-backplate-marker';
import { markedContentBalance, imbalanceOf } from './marked-content-balance';
import { parentTreePageArray } from './struct-parent-tree';
import { SAME_COLOUR_RATIO } from './validators/pdf-contrast.validator';
import type { AuditIssue } from '../audit/base-audit.service';

/** On by default; INVISIBLE_PLACEHOLDER_ARTIFACT_ENABLED=false turns it off, leaving placeholder rows guidance-only. */
export function isInvisiblePlaceholderArtifactEnabled(): boolean {
  return process.env.INVISIBLE_PLACEHOLDER_ARTIFACT_ENABLED !== 'false';
}

export type PlaceholderKind = 'word' | 'underscores' | 'dots' | 'dashes';

/** Generic fill-in words, whole token, case-insensitive. Kept short on purpose. */
const PLACEHOLDER_WORDS: ReadonlySet<string> = new Set(['blank']);

/** The placeholder kind of a whole (trimmed) text, or null when it is not a placeholder token. */
export function placeholderKind(text: string): PlaceholderKind | null {
  const t = text.trim();
  if (PLACEHOLDER_WORDS.has(t.toLowerCase())) return 'word';
  if (/^_{2,}$/.test(t)) return 'underscores';
  if (/^\.{2,}$/.test(t)) return 'dots';
  if (/^[-\u2013\u2014]{2,}$/.test(t)) return 'dashes';
  return null;
}

/** The no-ink context message pdf-contrast.validator.ts writes: `Text: "<text>", rendered as a single uniform color (...)`. */
const NO_INK_CONTEXT_RE = /^Text: "([^"]*)", rendered as a single uniform color/;

/**
 * The placeholder an issue is about: a COLOR-CONTRAST issue with no measured
 * colours (no visible ink) whose item text is a whole placeholder token.
 * Null for anything else (including every slug line and all real text).
 */
export function placeholderOfIssue(issue: Pick<AuditIssue, 'code' | 'context' | 'contrastData'>): { text: string; kind: PlaceholderKind } | null {
  if (issue.code !== 'COLOR-CONTRAST' || issue.contrastData) return null;
  const m = issue.context ? NO_INK_CONTEXT_RE.exec(issue.context) : null;
  if (!m) return null;
  const text = m[1].trim();
  const kind = placeholderKind(text);
  return kind ? { text, kind } : null;
}

type Tok = ReturnType<typeof tokenizeSkippingInlineImageData>[number];
const SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);
const noSpace = (t: string): string => t.replace(/\s+/g, '');

/** An open marked-content sequence at some offset. */
interface OpenSequence {
  tag: string;
  /** Offset of the tag name operand (where the sequence's operator text begins). */
  start: number;
  /** End offset of the BDC/BMC operator. */
  end: number;
  mcid: number | null;
  /** Property keys of an inline BDC dict ([] for BMC); null for a named property list. */
  keys: string[] | null;
  /** Index of the text object the sequence was opened in, or -1 outside one. */
  textObject: number;
}

/** Where the split goes, decided before anything is written. */
export interface PlaceholderSplitPlan {
  kind: 'middle' | 'start' | 'end' | 'untagged';
  /** The placeholder show's bytes: its operands through its operator. */
  show: { start: number; end: number };
  /** The enclosing BDC and its matching EMC (absent for 'untagged'). */
  bdc?: { start: number; end: number; tag: string; mcid: number };
  emc?: { start: number; end: number };
}

export type PlanResult = { ok: true; plan: PlaceholderSplitPlan; showIndex: number } | { ok: false; reason: string };

/** The operand tokens before tokens[opIdx]: back to the previous operator (or comment). */
function operandStart(tokens: readonly Tok[], opIdx: number): number {
  let i = opIdx;
  while (i > 0 && tokens[i - 1].t !== 'op' && tokens[i - 1].t !== 'c') i--;
  return i;
}

/**
 * Walks the marked content and text objects of `tokens` up to (not
 * including) offset `upTo`: the open sequences there, and the index of the
 * text object `upTo` lies in (-1 outside one).
 */
function stateAt(tokens: readonly Tok[], upTo: number): { open: OpenSequence[]; textObject: number } {
  const open: OpenSequence[] = [];
  let textObject = -1;
  let btCount = 0;
  for (let i = 0; i < tokens.length && tokens[i].start < upTo; i++) {
    const tk = tokens[i];
    if (tk.t !== 'op') continue;
    if (tk.v === 'BT') { textObject = btCount++; continue; }
    if (tk.v === 'ET') { textObject = -1; continue; }
    if (tk.v === 'EMC') { open.pop(); continue; }
    if (tk.v !== 'BMC' && tk.v !== 'BDC') continue;
    const first = operandStart(tokens, i);
    const tagTok = tokens[first];
    const tag = tagTok && tagTok.t === 'name' ? tagTok.v.replace(/^\//, '') : '';
    let mcid: number | null = null;
    let keys: string[] | null = [];
    if (tk.v === 'BDC') {
      const props = tokens.slice(first + 1, i);
      if (props.length > 0 && props[0].t === '<<') {
        const dict = dictKeys(props);
        keys = dict.keys;
        mcid = dict.mcid;
      } else {
        keys = null; // a named property list: its MCID is in /Properties, not read here
      }
    }
    open.push({ tag, start: tagTok ? tagTok.start : tk.start, end: tk.end, mcid, keys, textObject });
  }
  return { open, textObject };
}

/**
 * The top-level keys of an inline dict given as its tokens (from `<<` to
 * `>>`), and its /MCID when that is a number. Values may be nested dicts or
 * arrays; they are skipped whole.
 */
function dictKeys(props: readonly Tok[]): { keys: string[]; mcid: number | null } {
  const keys: string[] = [];
  let mcid: number | null = null;
  let depth = 0;
  let expectKey = true;
  let key: string | null = null;
  for (const p of props) {
    const opens = p.t === '<<' || p.t === '[';
    const closes = p.t === '>>' || p.t === ']';
    if (depth === 0) {
      if (p.t === '<<') depth = 1;
      continue;
    }
    if (depth === 1 && closes) { depth = 0; continue; }
    if (depth === 1 && expectKey) {
      if (p.t === 'name') { key = p.v.replace(/^\//, ''); keys.push(key); expectKey = false; }
      continue;
    }
    if (depth === 1) {
      // The value of `key`: one token, or a nested dict or array.
      if (key === 'MCID' && p.t === 'n') mcid = Number(p.v);
      if (opens) depth++;
      else expectKey = true;
      continue;
    }
    if (opens) depth++;
    else if (closes && --depth === 1) expectKey = true;
  }
  return { keys, mcid };
}

/** The EMC closing the sequence open at `fromIdx` (depth 1), and whether an ET came first. */
function matchingEmc(tokens: readonly Tok[], fromIdx: number): { idx: number; etFirst: boolean } | null {
  let depth = 1;
  let etFirst = false;
  for (let i = fromIdx; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.t !== 'op') continue;
    if (tk.v === 'ET') etFirst = true;
    else if (tk.v === 'BMC' || tk.v === 'BDC') depth++;
    else if (tk.v === 'EMC' && --depth === 0) return { idx: i, etFirst };
  }
  return null;
}

/**
 * Locates the one show that draws the placeholder item and decides how to
 * split its span. Pure: `content` is the page's content stream and `ops` the
 * pdfjs operator list of the same page version. `bb` is the issue's box (x
 * at the item's left edge, y = pageHeight - baseline, height = font size).
 */
export function planPlaceholderSplit(
  content: string,
  ops: PageOperatorList,
  bb: { x: number; y: number; width: number; height: number; pageHeight: number },
  token: string,
): PlanResult {
  const no = (reason: string): PlanResult => ({ ok: false, reason });
  const tokens = tokenizeSkippingInlineImageData(content);
  const showToks = tokens.map((t, i) => ({ t, i })).filter((e) => e.t.t === 'op' && SHOW_OPS.has(e.t.v));
  const starts = textShowOpStarts(content);
  const showOps = textShowOpIndices(ops);
  const colors = textShowFillColors(ops);
  const modes = textRenderModesInRange(content, 0, content.length);
  if (showToks.length !== starts.length || showToks.some((e, k) => e.t.start !== starts[k])) return no('the content stream\'s text shows could not be read consistently');
  if (showOps.length !== starts.length || colors.length !== starts.length || modes.length !== starts.length) return no('the page\'s text shows and the renderer\'s do not line up one for one');

  // The runs the item draws from: those anchored in its box, and the run its left edge falls in.
  const item = { x: bb.x, baselineY: bb.pageHeight - bb.y, width: bb.width, height: bb.height };
  const runs = runStartsForItem(content, item);
  if (runs.size === 0) return no('no text run found at the placeholder\'s position');
  const runStarts = findRunAnchors(content).map((a) => a.start).sort((a, b) => a - b);
  const runOf = (offset: number): number | null => {
    let lo = 0;
    let hi = runStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (runStarts[mid] <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? runStarts[lo - 1] : null;
  };
  const want = noSpace(token);
  const candidates: number[] = [];
  for (let s = 0; s < starts.length; s++) {
    const run = runOf(starts[s]);
    if (run === null || !runs.has(run)) continue;
    const text = showOpText(ops, showOps[s]);
    if (text !== null && noSpace(text) === want) candidates.push(s);
  }
  if (candidates.length !== 1) return no(candidates.length === 0 ? 'no single text show draws exactly the placeholder\'s text there' : 'more than one text show there draws the placeholder\'s text');
  const s = candidates[0];

  // Invisible by page colours: its own fill equals the solid fill under it.
  if (modes[s] !== 0) return no('the placeholder is not drawn in the plain fill mode');
  const fill = colors[s];
  if (!fill) return no('the placeholder\'s fill colour is not known');
  const bg = solidBackgroundFromOperatorList(ops, glyphCoreBox(bb), { first: showOps[s], last: showOps[s] }, findMarkedBackplateBoxes(content));
  if (!bg) return no('no solid background could be read under the placeholder (paint over it, an image, a gradient, or transparency)');
  if (contrastRatioOfRgb(fill, bg.rgb) >= SAME_COLOUR_RATIO) return no('the placeholder\'s ink differs from its background');

  const opIdx = showToks[s].i;
  const show = { start: tokens[operandStart(tokens, opIdx)].start, end: tokens[opIdx].end };
  const { open, textObject } = stateAt(tokens, show.start);
  if (textObject < 0) return no('the placeholder show is outside a text object');
  if (open.some((o) => o.tag === 'Artifact')) return no('the placeholder is already inside an Artifact');
  if (open.some((o) => o.keys === null || o.keys.some((k) => k === 'ActualText' || k === 'Alt' || k === 'E'))) {
    return no('an enclosing marked-content sequence carries a named property list or alternate/replacement text');
  }
  if (open.length === 0) return { ok: true, plan: { kind: 'untagged', show }, showIndex: s };

  const inner = open[open.length - 1];
  if (inner.mcid === null) return no('the placeholder\'s innermost marked content has no MCID (a nested span)');
  if (open.slice(0, -1).some((o) => o.mcid !== null)) return no('the placeholder\'s span is nested inside another MCID span');
  if (inner.keys!.some((k) => k !== 'MCID')) return no('the placeholder\'s span has properties besides its MCID');
  if (inner.textObject !== textObject) return no('the placeholder\'s span begins outside its text object');
  const bdcOpIdx = tokens.findIndex((t) => t.end === inner.end && t.t === 'op');
  const emcAt = matchingEmc(tokens, opIdx + 1);
  if (bdcOpIdx < 0 || !emcAt) return no('the placeholder\'s span has no matching EMC');
  if (emcAt.etFirst) return no('the placeholder\'s span ends outside its text object');
  const emc = { start: tokens[emcAt.idx].start, end: tokens[emcAt.idx].end };

  const showsBetween = (a: number, b: number): boolean => starts.some((o) => o >= a && o < b);
  const lead = showsBetween(inner.end, show.start);
  const trail = showsBetween(show.end, emc.start);
  if (!lead && !trail) return no('the placeholder is the whole span (needs the empty-element rule)');
  const bdc = { start: inner.start, end: inner.end, tag: inner.tag, mcid: inner.mcid };
  return { ok: true, plan: { kind: lead && trail ? 'middle' : lead ? 'end' : 'start', show, bdc, emc }, showIndex: s };
}

/** Applies `edits` (non-overlapping [start, end) replacements) to `content`. */
function splice(content: string, edits: Array<{ start: number; end: number; text: string }>): string {
  let out = content;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** The rewritten content for `plan`; `newMcid` is used only by 'middle'. */
export function rewriteForPlan(content: string, plan: PlaceholderSplitPlan, newMcid: number): string {
  const { show, bdc, emc } = plan;
  const bytes = content.slice(show.start, show.end);
  switch (plan.kind) {
    case 'untagged':
      return splice(content, [{ start: show.start, end: show.end, text: `/Artifact BMC\n${bytes}\nEMC` }]);
    case 'middle':
      return splice(content, [{ start: show.start, end: show.end, text: `\nEMC\n/Artifact BMC\n${bytes}\nEMC\n/${bdc!.tag} <</MCID ${newMcid}>> BDC\n` }]);
    case 'start': {
      const open = content.slice(bdc!.start, bdc!.end);
      return splice(content, [
        { start: bdc!.start, end: bdc!.end, text: '' },
        { start: show.start, end: show.end, text: `/Artifact BMC\n${bytes}\nEMC\n${open}\n` },
      ]);
    }
    case 'end':
      return splice(content, [
        { start: show.start, end: show.end, text: `\nEMC\n/Artifact BMC\n${bytes}\nEMC\n` },
        { start: emc!.start, end: emc!.end, text: '' },
      ]);
  }
}

/** The content's tokens with every marked-content operator and its operands removed, joined: what draws. */
export function withoutMarkedContent(content: string): string {
  const tokens = tokenizeSkippingInlineImageData(content);
  const drop = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.t !== 'op' || (tk.v !== 'BMC' && tk.v !== 'BDC' && tk.v !== 'EMC')) continue;
    for (let j = tk.v === 'EMC' ? i : operandStart(tokens, i); j <= i; j++) drop.add(j);
  }
  return tokens.filter((_, i) => !drop.has(i)).map((t) => content.slice(t.start, t.end)).join(' ');
}

/** Every MCID opened by a BDC with an inline dict, in stream order. */
function bdcMcids(content: string): number[] {
  const tokens = tokenizeSkippingInlineImageData(content);
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].t !== 'op' || tokens[i].v !== 'BDC') continue;
    for (let j = operandStart(tokens, i); j < i; j++) {
      if (tokens[j].t === 'name' && tokens[j].v === '/MCID' && tokens[j + 1]?.t === 'n') { out.push(Number(tokens[j + 1].v)); break; }
    }
  }
  return out;
}

/** Each show's bytes with the MCID it is drawn under ('A' inside an Artifact, null when untagged), in stream order. */
function showsByOwner(content: string): Array<{ owner: number | 'A' | null; bytes: string }> {
  const tokens = tokenizeSkippingInlineImageData(content);
  const out: Array<{ owner: number | 'A' | null; bytes: string }> = [];
  const stack: Array<{ mcid: number | null; artifact: boolean }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.t !== 'op') continue;
    if (tk.v === 'EMC') { stack.pop(); continue; }
    if (tk.v === 'BMC' || tk.v === 'BDC') {
      const first = operandStart(tokens, i);
      let mcid: number | null = null;
      for (let j = first; j < i; j++) if (tokens[j].t === 'name' && tokens[j].v === '/MCID' && tokens[j + 1]?.t === 'n') mcid = Number(tokens[j + 1].v);
      stack.push({ mcid, artifact: tokens[first]?.v === '/Artifact' });
      continue;
    }
    if (!SHOW_OPS.has(tk.v)) continue;
    const owner = stack.some((e) => e.artifact) ? 'A' : ([...stack].reverse().find((e) => e.mcid !== null)?.mcid ?? null);
    out.push({ owner, bytes: content.slice(tokens[operandStart(tokens, i)].start, tk.end) });
  }
  return out;
}

/**
 * Checks a rewrite against the content it replaces: nothing drawn changes,
 * the balance doesn't change, MCIDs stay unique, and the shows move exactly
 * as planned (the placeholder to an Artifact, the span's other shows stay
 * with MCID `mcid` or `newMcid`, in order; every other show keeps its owner).
 * Returns null when it holds, else what failed.
 */
export function verifyRewrite(before: string, after: string, plan: PlaceholderSplitPlan, newMcid: number, showIndex: number): string | null {
  if (withoutMarkedContent(before) !== withoutMarkedContent(after)) return 'the rewrite changed something other than marked content';
  if (imbalanceOf(markedContentBalance(after)) !== imbalanceOf(markedContentBalance(before))) return 'the rewrite changed the marked-content balance';
  const ids = bdcMcids(after);
  if (new Set(ids).size !== ids.length) return 'the rewrite left a duplicate MCID on the page';
  const a = showsByOwner(before);
  const b = showsByOwner(after);
  if (a.length !== b.length) return 'the rewrite changed the number of text shows';
  const mcid = plan.bdc?.mcid;
  for (let k = 0; k < a.length; k++) {
    if (a[k].bytes !== b[k].bytes) return 'the rewrite reordered text shows';
    if (k === showIndex) {
      if (b[k].owner !== 'A') return 'the placeholder did not become an Artifact';
      continue;
    }
    const moved = plan.kind === 'middle' && a[k].owner === mcid && b[k].owner === newMcid && k > showIndex;
    if (!moved && a[k].owner !== b[k].owner) return 'the rewrite moved a text show other than the placeholder';
  }
  return null;
}

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);

/**
 * The structure changes for a 'middle' split, prepared without writing:
 * the element owning `mcid` on the page gets `newMcid` right after it in its
 * /K (same entry form: an integer, or an MCR dict), and the page's
 * ParentTree array gets `newMcid` -> that element. Null with a reason when
 * the owner can't be found exactly once, or carries /ActualText or /Alt
 * (itself or an ancestor).
 */
export function prepareStructSplit(doc: PDFDocument, pageNumber: number, mcid: number, newMcid: number): { apply: () => void } | { reason: string } {
  const arr = parentTreePageArray(doc, pageNumber);
  if (!arr) return { reason: 'the page has no ParentTree entry' };
  const ownerRef = arr.get(mcid);
  const owner = look(doc, ownerRef);
  if (!(ownerRef instanceof PDFRef) || !(owner instanceof PDFDict)) return { reason: 'the span\'s MCID has no owning structure element' };
  if (arr.size() > newMcid) return { reason: 'the new MCID is already in the page\'s ParentTree' };
  for (let el: PDFObject | undefined = owner, depth = 0; el instanceof PDFDict && depth < 64; el = look(doc, el.get(PDFName.of('P'))), depth++) {
    if (el.get(PDFName.of('ActualText')) !== undefined || el.get(PDFName.of('Alt')) !== undefined) return { reason: 'the owning element (or an ancestor) carries /ActualText or /Alt' };
    const type = look(doc, el.get(PDFName.of('Type')));
    if (type instanceof PDFName && type.decodeText() === 'StructTreeRoot') break;
  }
  const pageRef = doc.getPage(pageNumber - 1).ref;
  const sameRef = (o: PDFObject | undefined): boolean => o instanceof PDFRef && o.objectNumber === pageRef.objectNumber && o.generationNumber === pageRef.generationNumber;
  const ownerOnPage = sameRef(owner.get(PDFName.of('Pg')));
  const isEntry = (o: PDFObject | undefined): boolean => {
    const v = look(doc, o);
    if (v instanceof PDFNumber) return v.asNumber() === mcid && ownerOnPage;
    if (v instanceof PDFDict) {
      const m = look(doc, v.get(PDFName.of('MCID')));
      if (!(m instanceof PDFNumber) || m.asNumber() !== mcid) return false;
      const pg = v.get(PDFName.of('Pg'));
      return pg === undefined ? ownerOnPage : sameRef(pg);
    }
    return false;
  };
  const newEntryLike = (o: PDFObject | undefined): PDFObject => {
    const v = look(doc, o);
    if (v instanceof PDFDict) {
      const d = doc.context.obj({ Type: 'MCR', MCID: newMcid });
      const pg = v.get(PDFName.of('Pg'));
      if (pg !== undefined) d.set(PDFName.of('Pg'), pg);
      return d;
    }
    return PDFNumber.of(newMcid);
  };
  const kRaw = owner.get(PDFName.of('K'));
  const k = look(doc, kRaw);
  let insert: () => void;
  if (k instanceof PDFArray) {
    const at = k.asArray().map((o, i) => (isEntry(o) ? i : -1)).filter((i) => i >= 0);
    if (at.length !== 1) return { reason: 'the span\'s MCID is not exactly once in its element\'s /K' };
    const entry = newEntryLike(k.get(at[0]));
    insert = () => k.insert(at[0] + 1, entry);
  } else if (isEntry(kRaw)) {
    const entry = newEntryLike(kRaw);
    insert = () => owner.set(PDFName.of('K'), doc.context.obj([kRaw!, entry]));
  } else {
    return { reason: 'the span\'s MCID is not in its element\'s /K' };
  }
  return {
    apply: () => {
      insert();
      while (arr.size() < newMcid) arr.push(PDFNull);
      arr.push(ownerRef);
    },
  };
}

/** The page's next free MCID: past every MCID in its content and its ParentTree array. */
export function nextFreeMcid(doc: PDFDocument, pageNumber: number, content: string): number {
  const ids = bdcMcids(content);
  const arr = parentTreePageArray(doc, pageNumber);
  return Math.max(-1, ...ids, (arr?.size() ?? 0) - 1) + 1;
}
