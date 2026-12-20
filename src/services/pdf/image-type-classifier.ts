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

/** The values the classifier returns for a chart ('chart' itself is never one). */
export const CHART_TYPES: ReadonlySet<string> = new Set(['bar-chart', 'line-chart', 'pie-chart']);

/**
 * Diagrams and charts: drafted with a structural description (axes,
 * quadrants, flow order, grid) up to DIAGRAM_OR_CHART_ALT_MAX characters,
 * where every other image gets a short alt.
 */
export const DIAGRAM_OR_CHART_TYPES: ReadonlySet<string> = new Set(['diagram', ...CHART_TYPES]);

/** The longest alt drafting writes for a diagram or chart. */
export const DIAGRAM_OR_CHART_ALT_MAX = 300;

// Schema-constrained, with a 2048-token budget: smaller budgets truncated
// live (finishReason MAX_TOKENS) on diagram and chart responses.
export const IMAGE_CLASSIFICATION_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    type: { type: SchemaType.STRING },
    complexity: { type: SchemaType.STRING },
  },
  required: ['type', 'complexity'],
};

export const ImageClassificationResult = z.object({
  type: z.enum(['bar-chart', 'line-chart', 'pie-chart', 'equation', 'circuit', 'diagram', 'photo', 'illustration', 'other']),
  complexity: z.enum(['simple', 'complex']),
});

export interface ImageClassification {
  type: string;
  complexity: 'simple' | 'complex';
  usage?: { promptTokens: number; completionTokens: number };
}

/** Classifies one image. Null when the call fails. */
export async function classifyImageType(base64: string, mimeType: string): Promise<ImageClassification | null> {
  const prompt =
    'Classify this image.\n' +
    '"type" is one of: bar-chart, line-chart, pie-chart, equation, circuit, diagram, photo, illustration, other.\n' +
    '"complexity" is simple or complex -- complex means: multi-series charts, compound diagrams, multi-variable equations, detailed circuit schematics.';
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
      usage: usage ? { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens } : undefined,
    };
  } catch {
    return null;
  }
}
