import { GoogleGenerativeAI, GenerativeModel, GenerationConfig, Content, Schema } from '@google/generative-ai';
import { ZodSchema } from 'zod';
import { aiConfig } from '../../config/ai.config';
import { AppError } from '../../utils/app-error';
import { tokenCounterService, UsageRecord } from './token-counter.service';
import { responseParserService } from './response-parser.service';
import { logger } from '../../lib/logger';
import { geminiRateLimiter } from '../../utils/rate-limiter';
import { GeminiBlockedResponseError } from './gemini-errors';

export interface GeminiResponse {
  text: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  finishReason?: string;
}

export interface GeminiOptions {
  model?: 'flash' | 'pro';
  temperature?: number;
  maxOutputTokens?: number;
  systemInstruction?: string;
  /**
   * Forces the model to emit JSON matching this schema instead of free text
   * (sets responseMimeType: 'application/json' automatically) — eliminates
   * markdown-fence, preamble, and mid-JSON-truncation parsing failures at
   * the source, rather than handling them after the fact.
   */
  responseSchema?: Schema;
}

class GeminiService {
  private client: GoogleGenerativeAI | null = null;

  // Circuit breaker — after a non-retryable failure (invalid/missing API key, quota
  // exceeded), short-circuits further calls for a cooldown window instead of letting
  // every issue in a job (there can be hundreds) each redo the same doomed network call.
  private static readonly CIRCUIT_COOLDOWN_MS = 60_000;
  private circuitOpenUntil = 0;
  private circuitReason: string | null = null;

  private isInfrastructureError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message.toLowerCase();
    return (
      msg.includes('api key') ||
      msg.includes('api_key') ||
      msg.includes('not configured') ||
      msg.includes('invalid') ||
      msg.includes('not found') ||
      msg.includes('quota') ||
      msg.includes('exceeded')
    );
  }

  private isCircuitOpen(): boolean {
    return Date.now() < this.circuitOpenUntil;
  }

  private tripCircuit(reason: string): void {
    const wasOpen = this.isCircuitOpen();
    this.circuitOpenUntil = Date.now() + GeminiService.CIRCUIT_COOLDOWN_MS;
    this.circuitReason = reason;
    if (!wasOpen) {
      logger.error(
        `[Gemini] Circuit breaker OPEN — pausing all Gemini calls for ${GeminiService.CIRCUIT_COOLDOWN_MS / 1000}s: ${reason}`
      );
    }
  }

  /** Current AI service health, for callers that want to surface degraded status (e.g. job stats). */
  getCircuitStatus(): { open: boolean; reason: string | null } {
    const open = this.isCircuitOpen();
    return { open, reason: open ? this.circuitReason : null };
  }

  private getClient(): GoogleGenerativeAI {
    if (!this.client) {
      if (!aiConfig.gemini.apiKey) {
        throw AppError.internal('GEMINI_API_KEY is not configured');
      }
      this.client = new GoogleGenerativeAI(aiConfig.gemini.apiKey);
    }
    return this.client;
  }

  private getModel(options: GeminiOptions = {}): GenerativeModel {
    const client = this.getClient();
    const modelName = options.model === 'pro' 
      ? aiConfig.gemini.modelPro 
      : aiConfig.gemini.model;
    
    const generationConfig: GenerationConfig = {
      temperature: options.temperature ?? aiConfig.defaults.temperature,
      topP: aiConfig.defaults.topP,
      topK: aiConfig.defaults.topK,
      maxOutputTokens: options.maxOutputTokens ?? aiConfig.defaults.maxOutputTokens,
      ...(options.responseSchema
        ? { responseMimeType: 'application/json', responseSchema: options.responseSchema }
        : {}),
    };

    return client.getGenerativeModel(
      {
        model: modelName,
        generationConfig,
        systemInstruction: options.systemInstruction,
      },
      // Without this, a stuck network call (confirmed live: a Gemini vision
      // call during PDF alt-text validation hung forever -- no error, no
      // retry, nothing, for 14+ minutes until the *outer* 900s audit timeout
      // finally gave up on the whole document) waits indefinitely: the SDK
      // has no default timeout, so retryWithBackoff below never even gets a
      // chance to retry a call that never resolves OR rejects. This bounds
      // every request this model issues so a hang becomes a rejection
      // retryWithBackoff can act on instead.
      { timeout: aiConfig.gemini.timeout }
    );
  }

  /**
   * Check rate limit using Redis-based distributed limiter
   * Falls back gracefully when Redis is unavailable
   *
   * This is safe for multi-instance deployments (ECS Fargate, Kubernetes)
   * where in-process counters would allow N × limit requests.
   *
   * Used to race geminiRateLimiter.acquire() against its own 5s timeout here
   * (added 2026-10-17 for a real ioredis Pipeline-hang risk -- see
   * RedisRateLimiter.acquire()'s own comment, which now owns that same
   * protection directly). Real incident (2026-10-19): racing the ENTIRE
   * acquire() call here also cut short its legitimate post-check wait
   * (up to a full window, 60s) the moment the per-window count exceeded the
   * limit -- every subsequent caller that window "timed out" after 5s and
   * proceeded anyway, letting a single large job (X4.pdf's
   * 11991-issue AI analysis pass) blow past the configured 60/min limit by
   * nearly 2x. The Redis round-trip is now bounded at its own source
   * instead, where it can't also clip a legitimate wait that was never the
   * hang risk in the first place.
   */
  private async checkRateLimit(): Promise<void> {
    try {
      // Use Redis-based rate limiter for multi-instance safety
      // If Redis is unavailable, this will skip and retry logic handles 429s
      const startedAt = Date.now();
      await geminiRateLimiter.acquire();
      logger.info(`[Gemini Service] Rate limit check passed in ${Date.now() - startedAt}ms`);
    } catch (error) {
      // Log but don't block - retryWithBackoff will handle 429 responses
      logger.warn('[Gemini Service] Rate limit check failed, proceeding with request:', error);
    }
  }

  private async retryWithBackoff<T>(
    operation: () => Promise<T>,
    retries = aiConfig.gemini.maxRetries
  ): Promise<T> {
    if (this.isCircuitOpen()) {
      throw new Error(`GEMINI_SERVICE_UNAVAILABLE: ${this.circuitReason}`);
    }

    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= retries; attempt++) {
      // Diagnostic instrumentation (2026-10-17): a live PDF-audit incident
      // showed total silence for 13+ minutes around exactly this call, with
      // neither this function's own retry-warning log below nor any
      // SDK-level timeout error ever firing -- meaning operation() itself
      // never settled, one way or the other. These before/after/elapsed-ms
      // logs turn the next occurrence into direct proof of whether that's
      // still true (operation() genuinely hangs past its own requestOptions
      // .timeout), instead of inference from log silence.
      const startedAt = Date.now();
      logger.info(`[Gemini] Dispatching API call (attempt ${attempt + 1}/${retries + 1})...`);
      try {
        const result = await operation();
        logger.info(`[Gemini] API call succeeded in ${Date.now() - startedAt}ms (attempt ${attempt + 1}/${retries + 1})`);
        return result;
      } catch (error) {
        lastError = error as Error;
        logger.warn(`[Gemini] API call failed after ${Date.now() - startedAt}ms (attempt ${attempt + 1}/${retries + 1}): ${lastError.message}`);

        if (this.isInfrastructureError(error)) {
          this.tripCircuit(lastError.message);
          throw error;
        }

        if (attempt < retries) {
          const delay = aiConfig.gemini.retryDelay * Math.pow(2, attempt);
          logger.warn(`Gemini API error, retrying in ${delay}ms (attempt ${attempt + 1}/${retries})...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    throw lastError || new Error('Unknown error in Gemini API call');
  }

  async generateText(prompt: string, options: GeminiOptions = {}): Promise<GeminiResponse> {
    await this.checkRateLimit();
    
    return this.retryWithBackoff(async () => {
      const model = this.getModel(options);
      const result = await model.generateContent(prompt);
      const response = result.response;

      // Read before calling text() -- see GeminiBlockedResponseError's doc
      // comment for why: text() itself throws instead of returning for a
      // SAFETY/RECITATION/LANGUAGE-blocked candidate, which would otherwise
      // make the finish reason unreachable for exactly the case that most
      // needs it explained.
      const finishReason = response.candidates?.[0]?.finishReason;
      let text: string;
      try {
        text = response.text();
      } catch (err) {
        throw new GeminiBlockedResponseError(err instanceof Error ? err.message : String(err), finishReason);
      }

      const usageMetadata = response.usageMetadata;

      return {
        text,
        usage: usageMetadata ? {
          promptTokens: usageMetadata.promptTokenCount || 0,
          completionTokens: usageMetadata.candidatesTokenCount || 0,
          totalTokens: usageMetadata.totalTokenCount || 0,
        } : undefined,
        finishReason,
      };
    });
  }

  async generateStructuredOutput<T>(
    prompt: string,
    options: GeminiOptions = {}
  ): Promise<{ data: T; usage?: GeminiResponse['usage'] }> {
    const jsonPrompt = `${prompt}

IMPORTANT: Respond ONLY with valid JSON. No markdown, no explanation, just the JSON object.`;

    const response = await this.generateText(jsonPrompt, options);
    
    try {
      const jsonText = responseParserService.extractJson(response.text);
      const cleanedJson = responseParserService.cleanJsonResponse(jsonText);
      const data = JSON.parse(cleanedJson) as T;
      return { data, usage: response.usage };
    } catch {
      logger.error(`Failed to parse Gemini response as JSON: ${response.text.substring(0, 200)}`);
      throw AppError.internal('Failed to parse AI response as JSON');
    }
  }

  async generateWithSchema<T>(
    prompt: string,
    schema: ZodSchema<T>,
    options: GeminiOptions = {}
  ): Promise<{ data: T; usage?: GeminiResponse['usage']; attempts: number }> {
    return responseParserService.parseWithRetry(prompt, schema, options, { maxRetries: 2 });
  }

  async generateWithSchemaAndTracking<T>(
    prompt: string,
    schema: ZodSchema<T>,
    tenantId: string,
    userId: string,
    operation: string,
    options: GeminiOptions = {}
  ): Promise<{ data: T; usage?: GeminiResponse['usage']; usageRecord?: UsageRecord; attempts: number }> {
    const result = await this.generateWithSchema(prompt, schema, options);
    
    let usageRecord;
    if (result.usage) {
      const model = options.model === 'pro' ? aiConfig.gemini.modelPro : aiConfig.gemini.model;
      usageRecord = tokenCounterService.recordUsage(
        tenantId,
        userId,
        model,
        operation,
        result.usage
      );
    }
    
    return { ...result, usageRecord };
  }

  async analyzeImage(
    imageBase64: string,
    mimeType: string,
    prompt: string,
    options: GeminiOptions = {}
  ): Promise<GeminiResponse> {
    await this.checkRateLimit();
    
    return this.retryWithBackoff(async () => {
      const model = this.getModel(options);
      
      const imagePart = {
        inlineData: {
          data: imageBase64,
          mimeType,
        },
      };
      
      const result = await model.generateContent([prompt, imagePart]);
      const response = result.response;

      // Read before calling text() -- see generateText above / the
      // GeminiBlockedResponseError doc comment for why.
      const finishReason = response.candidates?.[0]?.finishReason;
      let text: string;
      try {
        text = response.text();
      } catch (err) {
        throw new GeminiBlockedResponseError(err instanceof Error ? err.message : String(err), finishReason);
      }

      return {
        text,
        usage: response.usageMetadata ? {
          promptTokens: response.usageMetadata.promptTokenCount || 0,
          completionTokens: response.usageMetadata.candidatesTokenCount || 0,
          totalTokens: response.usageMetadata.totalTokenCount || 0,
        } : undefined,
        finishReason,
      };
    });
  }

  /**
   * Vision analog of generateWithSchema: analyzes an image, validates the
   * response against a Zod schema, and retries with a correction prompt
   * (re-attaching the same image) if the model doesn't comply. A
   * responseSchema alone isn't a full guarantee — the model can still emit
   * a conversational preamble ("Here is the...") instead of pure JSON on
   * some calls even with responseMimeType: 'application/json' set — this
   * gives failures on a real image a second (and third) chance instead of
   * falling back to a low-confidence default on the very first miss.
   */
  async analyzeImageWithSchema<T>(
    imageBase64: string,
    mimeType: string,
    prompt: string,
    schema: ZodSchema<T>,
    options: GeminiOptions = {},
    parseOptions: { maxRetries?: number; correctionPrompt?: string } = {}
  ): Promise<{ data: T; usage?: GeminiResponse['usage']; attempts: number }> {
    return responseParserService.parseWithRetryUsing(
      (currentPrompt) => this.analyzeImage(imageBase64, mimeType, currentPrompt, options),
      prompt,
      schema,
      parseOptions
    );
  }

  /**
   * Multi-image analog of analyzeImage -- QC finding (2026-12-13): a
   * single numbered figure made of several panel images needs one Gemini
   * call that sees every panel at once (so it can describe how they relate
   * and refer to each by its own printed label), not N independent
   * single-image calls that each only see one crop. Same
   * generateContent/finishReason/GeminiBlockedResponseError handling as
   * analyzeImage -- the Gemini SDK call itself already accepts an array of
   * inlineData parts; this only adds the array-building step.
   */
  async analyzeImages(
    images: Array<{ imageBase64: string; mimeType: string }>,
    prompt: string,
    options: GeminiOptions = {}
  ): Promise<GeminiResponse> {
    await this.checkRateLimit();

    return this.retryWithBackoff(async () => {
      const model = this.getModel(options);

      const imageParts = images.map((img) => ({
        inlineData: {
          data: img.imageBase64,
          mimeType: img.mimeType,
        },
      }));

      const result = await model.generateContent([prompt, ...imageParts]);
      const response = result.response;

      const finishReason = response.candidates?.[0]?.finishReason;
      let text: string;
      try {
        text = response.text();
      } catch (err) {
        throw new GeminiBlockedResponseError(err instanceof Error ? err.message : String(err), finishReason);
      }

      return {
        text,
        usage: response.usageMetadata ? {
          promptTokens: response.usageMetadata.promptTokenCount || 0,
          completionTokens: response.usageMetadata.candidatesTokenCount || 0,
          totalTokens: response.usageMetadata.totalTokenCount || 0,
        } : undefined,
        finishReason,
      };
    });
  }

  /** Multi-image analog of analyzeImageWithSchema -- see analyzeImages above. */
  async analyzeImagesWithSchema<T>(
    images: Array<{ imageBase64: string; mimeType: string }>,
    prompt: string,
    schema: ZodSchema<T>,
    options: GeminiOptions = {},
    parseOptions: { maxRetries?: number; correctionPrompt?: string } = {}
  ): Promise<{ data: T; usage?: GeminiResponse['usage']; attempts: number }> {
    return responseParserService.parseWithRetryUsing(
      (currentPrompt) => this.analyzeImages(images, currentPrompt, options),
      prompt,
      schema,
      parseOptions
    );
  }

  async chat(
    messages: Array<{ role: 'user' | 'model'; content: string }>,
    options: GeminiOptions = {}
  ): Promise<GeminiResponse> {
    await this.checkRateLimit();
    
    return this.retryWithBackoff(async () => {
      const model = this.getModel(options);
      
      const history: Content[] = messages.slice(0, -1).map(msg => ({
        role: msg.role,
        parts: [{ text: msg.content }],
      }));
      
      const chat = model.startChat({ history });
      const lastMessage = messages[messages.length - 1];
      
      const result = await chat.sendMessage(lastMessage.content);
      const response = result.response;
      
      return {
        text: response.text(),
        usage: response.usageMetadata ? {
          promptTokens: response.usageMetadata.promptTokenCount || 0,
          completionTokens: response.usageMetadata.candidatesTokenCount || 0,
          totalTokens: response.usageMetadata.totalTokenCount || 0,
        } : undefined,
        finishReason: response.candidates?.[0]?.finishReason,
      };
    });
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await this.generateText('Say "OK" if you can read this.', {
        maxOutputTokens: 10,
      });
      return response.text.toLowerCase().includes('ok');
    } catch (error) {
      console.error('Gemini health check failed:', error);
      return false;
    }
  }

  async generateTextWithTracking(
    prompt: string,
    tenantId: string,
    userId: string,
    operation: string,
    options: GeminiOptions = {}
  ): Promise<GeminiResponse & { usageRecord?: UsageRecord }> {
    const response = await this.generateText(prompt, options);
    
    let usageRecord;
    if (response.usage) {
      const model = options.model === 'pro' ? aiConfig.gemini.modelPro : aiConfig.gemini.model;
      usageRecord = tokenCounterService.recordUsage(
        tenantId,
        userId,
        model,
        operation,
        response.usage
      );
    }
    
    return { ...response, usageRecord };
  }
}

export const geminiService = new GeminiService();
