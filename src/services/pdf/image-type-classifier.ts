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
import { SHORT_ALT_MAX_LENGTH } from './alt-text-length-rules';

/** The values the classifier returns for a chart ('chart' itself is never one). */
export const CHART_TYPES: ReadonlySet<string> = new Set(['bar-chart', 'line-chart', 'pie-chart']);

/**
 * Diagrams and charts: drafted with a short alt and a long description (the
 * structural detail: labels, values, flow order, axes, grid), where every
 * other image gets a short alt only. Lengths: alt-text-length-rules.ts.
 */
export const DIAGRAM_OR_CHART_TYPES: ReadonlySet<string> = new Set(['diagram', ...CHART_TYPES]);

// Schema-constrained, with a 2048-token budget: smaller budgets truncated
// live (finishReason MAX_TOKENS) on diagram and chart responses.
export const IMAGE_CLASSIFICATION_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    type: { type: SchemaType.STRING },
    complexity: { type: SchemaType.STRING },
    labelCount: { type: SchemaType.INTEGER },
  },
  required: ['type', 'complexity'],
};

export const ImageClassificationResult = z.object({
  type: z.enum(['bar-chart', 'line-chart', 'pie-chart', 'equation', 'circuit', 'diagram', 'photo', 'illustration', 'other']),
  complexity: z.enum(['simple', 'complex']),
  // Optional: a response without it (or with a non-number) still classifies.
  labelCount: z.number().nonnegative().optional().catch(undefined),
});

export interface ImageClassification {
  type: string;
  complexity: 'simple' | 'complex';
  /** Distinct text labels, headings or list items printed in the image, as the classifier counted them. */
  labelCount?: number;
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
    return {
      ...data,
      labelCount: data.labelCount === undefined ? undefined : Math.floor(data.labelCount),
      usage: usage ? { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens } : undefined,
    };
  } catch {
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
 */
export function wantsLongDescription(
  classification: { type: string; labelCount?: number } | null | undefined,
  figureText = ''
): boolean {
  if (classification && (classification.type === 'equation' || classification.type === 'circuit')) return false;
  if (classification && DIAGRAM_OR_CHART_TYPES.has(classification.type)) return true;
  if ((classification?.labelCount ?? 0) >= LONG_DESCRIPTION_MIN_LABELS) return true;
  return figureText.replace(/\s+/g, ' ').trim().length > SHORT_ALT_MAX_LENGTH;
}
