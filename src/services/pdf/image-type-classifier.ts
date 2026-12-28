/**
 * Ninja's image-type classification: one Gemini call that names what kind
 * of image a figure is (chart, diagram, photo, ...) and how complex it is.
 * Shared by alt-text drafting (ai-analysis.service.ts, which picks its
 * prompt and length cap from it) and by the alt-text audit
 * (pdf-alttext.validator.ts, which allows a longer alt for a diagram or
 * chart), so both judge a figure the same way. Kept in its own module
 * because the validator cannot import ai-analysis.service.ts (which
 * imports the validator).
 */
import { z } from 'zod';
import { SchemaType, Schema } from '@google/generative-ai';
import { geminiService } from '../ai/gemini.service';
import { logger } from '../../lib/logger';
import { SHORT_ALT_MAX_LENGTH } from './alt-text-length-rules';

/** The values the classifier returns for a chart ('chart' itself is never one). */
export const CHART_TYPES: ReadonlySet<string> = new Set(['bar-chart', 'line-chart', 'pie-chart']);

/**
 * Diagrams and charts: drafted with a short alt and a long description (the
 * structural detail: labels, values, flow order, axes, grid), where every
 * other image gets a short alt only. Lengths: alt-text-length-rules.ts.
 */
export const DIAGRAM_OR_CHART_TYPES: ReadonlySet<string> = new Set(['diagram', ...CHART_TYPES]);

/** The types the classifier stores. Anything else it answers is mapped onto one of these (mapImageType). */
export const IMAGE_TYPES = ['bar-chart', 'line-chart', 'pie-chart', 'equation', 'circuit', 'diagram', 'photo', 'illustration', 'other'] as const;
const IMAGE_COMPLEXITIES = ['simple', 'complex'] as const;

// Schema-constrained, with a 2048-token budget: smaller budgets truncated
// live (finishReason MAX_TOKENS) on diagram and chart responses. The enums
// keep the model to the stored types, as the alt-text verdict's figureKind
// enum does: without them it was free to answer "flowchart" or "map".
export const IMAGE_CLASSIFICATION_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    type: { type: SchemaType.STRING, format: 'enum', enum: [...IMAGE_TYPES] },
    complexity: { type: SchemaType.STRING, format: 'enum', enum: [...IMAGE_COMPLEXITIES] },
    labelCount: { type: SchemaType.INTEGER },
  },
  required: ['type', 'complexity'],
};

// Strings, not enums: an answer outside the list is mapped (mapImageType),
// never a failed parse. A failed parse used to discard the whole
// classification, so drafting treated a flowchart as a plain image (no long
// description), while the audit's verdict called it a diagram.
export const ImageClassificationResult = z.object({
  type: z.string(),
  complexity: z.string(),
  // Optional: a response without it (or with a non-number) still classifies.
  labelCount: z.number().nonnegative().optional().catch(undefined),
});

/** An off-list answer with at least this many printed labels is stored as a diagram. */
export const OFF_LIST_DIAGRAM_MIN_LABELS = 5;

const normalise = (s: string): string => s.toLowerCase().replace(/[-_/]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Off-list answers, normalised (lower case, hyphens as spaces), by the
 * stored type. Errs towards a long description: anything diagram-like is a
 * diagram, and a chart with no chart type of its own is a diagram too.
 */
const OFF_LIST_TYPES: ReadonlyMap<string, (typeof IMAGE_TYPES)[number]> = new Map([
  ...[
    'flowchart', 'flow chart', 'process', 'process diagram', 'cycle', 'cycle diagram', 'schematic', 'schematic diagram',
    'concept map', 'mind map', 'mindmap', 'timeline', 'infographic', 'map',
    'anatomical illustration', 'anatomical diagram', 'labelled illustration', 'labeled illustration',
    'org chart', 'organization chart', 'organisation chart', 'organizational chart', 'organisational chart',
    'chart', 'graph', 'plot', 'histogram', 'scatter', 'scatter plot', 'scatterplot', 'scatter chart',
  ].map((s) => [s, 'diagram'] as const),
  ['bar graph', 'bar-chart'],
  ['line graph', 'line-chart'],
]);

/**
 * An off-list answer naming a chart or a diagram anywhere in it ("stacked
 * bar chart", "flow diagram", "tree"). The stored types have no plain chart,
 * so both are stored as a diagram.
 */
const DIAGRAM_KEYWORDS = /\b(?:chart|graph|plot|diagram|map|flow|flowchart|timeline|tree)s?\b/;

/** The model's own answer, as logged: at most 80 characters, on one line. */
const ANSWER_LOG_MAX = 80;
const forLog = (answer: string): string => {
  const flat = answer.replace(/\s+/g, ' ').trim();
  return flat.length > ANSWER_LOG_MAX ? `${flat.slice(0, ANSWER_LOG_MAX)}...` : flat;
};

/**
 * The type for the classifier's answer: the answer itself when it is one of
 * IMAGE_TYPES (case and hyphens aside), else its OFF_LIST_TYPES mapping,
 * else 'diagram' when it names a chart or diagram (DIAGRAM_KEYWORDS) or
 * counted at least OFF_LIST_DIAGRAM_MIN_LABELS labels. Anything else is
 * 'other', but not `recognised`: it is not stored (recordFigureClassification),
 * so the alt-text audit's own verdict still decides whether the figure needs
 * a long description, as when the classification failed. Every mapping is
 * logged.
 */
export function mapImageType(answer: string, labelCount?: number): { type: (typeof IMAGE_TYPES)[number]; recognised: boolean } {
  const key = normalise(answer);
  const listed = IMAGE_TYPES.find((t) => normalise(t) === key);
  if (listed) return { type: listed, recognised: true };
  const mapped =
    OFF_LIST_TYPES.get(key) ??
    (DIAGRAM_KEYWORDS.test(key) || (labelCount ?? 0) >= OFF_LIST_DIAGRAM_MIN_LABELS ? 'diagram' : undefined);
  const labels = labelCount !== undefined ? ` (labelCount ${labelCount})` : '';
  if (mapped) {
    logger.warn(`[ImageTypeClassifier] off-list type "${forLog(answer)}" -> stored as "${mapped}"${labels}`);
    return { type: mapped, recognised: true };
  }
  logger.warn(`[ImageTypeClassifier] off-list type "${forLog(answer)}" -> drafted as "other", not stored${labels}`);
  return { type: 'other', recognised: false };
}

function mapComplexity(answer: string): (typeof IMAGE_COMPLEXITIES)[number] {
  const key = normalise(answer);
  const listed = IMAGE_COMPLEXITIES.find((c) => c === key);
  if (listed) return listed;
  logger.warn(`[ImageTypeClassifier] off-list complexity "${forLog(answer)}" -> stored as "simple"`);
  return 'simple';
}

export interface ImageClassification {
  type: string;
  complexity: 'simple' | 'complex';
  /** Distinct text labels, headings or list items printed in the image, as the classifier counted them. */
  labelCount?: number;
  /**
   * True when `type` is 'other' only because the answer was unrecognised
   * (mapImageType). Such a type is drafted from but never stored.
   */
  unrecognisedType?: true;
  usage?: { promptTokens: number; completionTokens: number };
}

/** Classifies one image. Null when the call fails. */
export async function classifyImageType(base64: string, mimeType: string): Promise<ImageClassification | null> {
  const prompt =
    'Classify this image.\n' +
    '"type" is one of: bar-chart, line-chart, pie-chart, equation, circuit, diagram, photo, illustration, other.\n' +
    '"complexity" is simple or complex -- complex means: multi-series charts, compound diagrams, multi-variable equations, detailed circuit schematics.\n' +
    '"labelCount" is how many distinct text labels, headings or list items are printed in the image (0 if none).';
  try {
    const { data, usage } = await geminiService.analyzeImageWithSchema(
      base64,
      mimeType,
      prompt,
      ImageClassificationResult,
      { model: 'flash', maxOutputTokens: 2048, responseSchema: IMAGE_CLASSIFICATION_SCHEMA }
    );
    const labelCount = data.labelCount === undefined ? undefined : Math.floor(data.labelCount);
    const { type, recognised } = mapImageType(data.type, labelCount);
    return {
      type,
      complexity: mapComplexity(data.complexity),
      labelCount,
      ...(recognised ? {} : { unrecognisedType: true as const }),
      usage: usage ? { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens } : undefined,
    };
  } catch (err) {
    // Drafting then treats the figure as a plain image; say so.
    logger.warn(`[ImageTypeClassifier] classification failed, so no type is stored: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** A figure with this many printed labels or more gets a long description, whatever its type. */
export const LONG_DESCRIPTION_MIN_LABELS = 3;

/**
 * Whether alt-text drafting asks for a long description as well as a short
 * alt. A diagram or chart always does. So does any other figure that prints
 * more than a short alt can carry: LONG_DESCRIPTION_MIN_LABELS or more
 * labels (the classifier's count), or more text of its own (the Figure's
 * tagged text, or text drawn over it) than SHORT_ALT_MAX_LENGTH characters.
 * Equations and circuits are excluded: they always go to an expert.
 * A photo skips the label count: the classifier counts things it sees in a
 * photo as labels (signs, a product's own print), which a long description
 * would only repeat. Only its own text (`figureText`) decides for a photo.
 */
export function wantsLongDescription(
  classification: { type: string; labelCount?: number } | null | undefined,
  figureText = ''
): boolean {
  if (classification && (classification.type === 'equation' || classification.type === 'circuit')) return false;
  if (classification && DIAGRAM_OR_CHART_TYPES.has(classification.type)) return true;
  if (classification?.type !== 'photo' && (classification?.labelCount ?? 0) >= LONG_DESCRIPTION_MIN_LABELS) return true;
  return figureText.replace(/\s+/g, ' ').trim().length > SHORT_ALT_MAX_LENGTH;
}
