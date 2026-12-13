/**
 * LLM Service (main process)
 *
 * Provides access to LLM via gateway proxy for MIDI generation and other AI-powered features.
 * Uses the existing main-process gateway client (which has Electron auth and IPC error handling).
 */

import { getLLMRequestLogger } from '../tracking/llm-request-logger';
import {
  buildMidiGenerationSystemPrompt,
  buildMidiGenerationUserPrompt,
} from './midi-generation-prompt';
import { geminiChatCompletion, geminiGenerateWithToolsPI } from './gateway-client';
import {
  GEMINI_THINKING,
  type GeminiThinkingLevel,
  getModelsForProvider,
  resolveModelId,
} from '../config/llm-models';
import type { LLMProvider } from '../../shared/types/llm-types';
import type { ChatCompletionRequest } from '../../shared/types/gateway-client.types';
import type {
  LLMToolUseRequest,
  LLMToolUseResponse,
} from '../../shared/types/plugin-sdk.types';

/**
 * The app is single-provider (Gemini). OpenAI/GPT support was removed — Gemini
 * is the best fit for MIDI generation and we don't want two LLM providers.
 */
function getCurrentProvider(): LLMProvider {
  return 'gemini';
}

export class LLMService {
  private static instance: LLMService | null = null;
  private isInitialized: boolean = false;

  private constructor() {
    this.initialize();
  }

  static getInstance(): LLMService {
    if (!LLMService.instance) {
      LLMService.instance = new LLMService();
    }
    return LLMService.instance;
  }

  private initialize(): void {
    try {
      this.isInitialized = true;
      console.error('[LLMService] Successfully initialized (main process, using gateway-client)');
    } catch (error) {
      console.error('[LLMService] Failed to initialize:', error);
      this.isInitialized = false;
    }
  }

  public reinitialize(): void {
    console.error('[LLMService] Reinitializing...');
    this.isInitialized = false;
    this.initialize();
  }

  isAvailable(): boolean {
    return this.isInitialized;
  }

  /**
   * Generate content using the LLM via gateway proxy.
   * Uses BEST model by default for complex tasks like MIDI generation.
   *
   * `model` may be a role alias (`best` / `lightweight`, SDK 3.17.0) or a raw
   * id — resolved here, the single choke point. Thinking depth follows the
   * registry policy (`GEMINI_THINKING`) unless the caller or the operator
   * env override says otherwise.
   */
  async generate(
    prompt: { system: string; user: string },
    model?: string,
    options?: LLMGenerateOptions
  ): Promise<string> {
    if (!this.isAvailable()) {
      throw new Error('LLM service not available - not logged in');
    }

    try {
      const provider = getCurrentProvider();
      void getModelsForProvider(provider); // provider is fixed to Gemini; registry resolves the id
      const selectedModel = resolveModelId(model);
      const thinkingLevel = resolveThinkingLevel(options?.thinkingLevel);

      console.error(`[LLMService] Using provider: ${provider}, model: ${selectedModel}, thinking: ${thinkingLevel ?? 'model default'}`);

      const request: ChatCompletionRequest = {
        model: selectedModel,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        ...(options?.maxTokens ? { max_tokens: options.maxTokens } : {}),
        ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
      };

      console.error('[LLMService] === GATEWAY API CALL ===');
      console.error('[LLMService] Provider:', provider);
      console.error('[LLMService] Model:', selectedModel);
      console.error('[LLMService] System prompt length:', request.messages[0].content.length);
      console.error('[LLMService] User prompt:', request.messages[1].content);
      console.error('[LLMService] === END API CALL ===');

      const response = await geminiChatCompletion(request);

      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error('No content in LLM response');
      }

      return content;
    } catch (error: unknown) {
      console.error('[LLMService] Generation failed:', error);

      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('daily_limit_exceeded') || errorMessage.includes('daily token quota')) {
        throw new Error('Daily token quota exceeded. Please upgrade your plan or wait until midnight UTC.');
      } else if (errorMessage.includes('monthly_limit_exceeded') || errorMessage.includes('monthly token quota')) {
        throw new Error('Monthly token quota exceeded. Please upgrade your plan.');
      } else if (errorMessage.includes('Authentication expired') || errorMessage.includes('No authentication')) {
        throw new Error('Please log in to use AI features.');
      }

      throw new Error(`LLM generation failed: ${errorMessage}`);
    }
  }

  /**
   * Generate using native tool-use (Gemini function calling).
   *
   * This is the agent-mode entry point — exposed to plugins via
   * `host.generateWithLLMTools`. Forwards Gemini-native generateContent
   * shapes through the gateway (auth + central API key + token tracking).
   *
   * @param request Gemini-native generateContent request body.
   * @param options.timeout_ms Request timeout (default 5min).
   */
  async generateWithTools(
    requestIn: LLMToolUseRequest,
    options?: { timeout_ms?: number }
  ): Promise<LLMToolUseResponse> {
    let request = requestIn;
    if (!this.isAvailable()) {
      throw new Error('LLM service not available - not logged in');
    }

    if (getCurrentProvider() !== 'gemini') {
      throw new Error(
        'generateWithTools requires the Gemini provider. ' +
        'Set LLM_PROVIDER=gemini or omit it (Gemini is the default).'
      );
    }

    try {
      console.error('[LLMService] === GATEWAY TOOL-USE CALL ===');
      request = { ...request, model: resolveModelId(request.model) };
      console.error('[LLMService] Model:', request.model);
      console.error('[LLMService] Contents:', request.contents.length);
      console.error(
        '[LLMService] Tools:',
        request.tools?.reduce((acc, t) => acc + t.functionDeclarations.length, 0) ?? 0
      );
      console.error('[LLMService] === END TOOL-USE CALL ===');

      return await geminiGenerateWithToolsPI(request, options);
    } catch (error: unknown) {
      console.error('[LLMService] Tool-use generation failed:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);

      if (errorMessage.includes('daily_limit_exceeded') || errorMessage.includes('daily token quota')) {
        throw new Error('Daily token quota exceeded. Please upgrade your plan or wait until midnight UTC.');
      } else if (errorMessage.includes('monthly_limit_exceeded') || errorMessage.includes('monthly token quota')) {
        throw new Error('Monthly token quota exceeded. Please upgrade your plan.');
      } else if (errorMessage.includes('Authentication expired') || errorMessage.includes('No authentication')) {
        throw new Error('Please log in to use AI features.');
      }

      throw new Error(`LLM tool-use generation failed: ${errorMessage}`);
    }
  }

  /**
   * Generate MIDI data using the LLM.
   * Specialized method with appropriate MIDI generation prompting.
   */
  async generateMIDI(request: {
    description: string;
    bars: number;
    key?: string;
    mode?: string;
    style?: string;
    context?: string;
    role?: string;
    trackName?: string;
    genre?: string | null;
    /**
     * Scene meter "N/D" (Migration 078). Forwarded verbatim to the prompt
     * builder (absent/'4/4' → byte-identical legacy prompt) and the
     * request logger.
     */
    timeSignature?: string;
    /**
     * Rendered BAND GROOVE block (groove-digest.ts) — the scene's shared
     * accents/rests. Forwarded to the prompt builder; absent → byte-identical
     * legacy prompt.
     */
    grooveDigest?: string;
    chordProgressionForLog?: {
      chordsPerBeat: string[];
      barsPerChord?: number;
      key?: string;
      mode?: string;
      genre?: string | null;
    };
    concurrentTracks?: Array<{
      role: string;
      category?: string;
      trackId?: string;
      noteCount: number;
      /** Display name — prompt context only, never an identifier. */
      name?: string;
      /** True = pinned REFERENCE material (dsl_generate_midi referenceTracks). */
      pinned?: boolean;
      notesByChord?: Array<{
        chord: string;
        startQn: number;
        endQn: number;
        notes: Array<{
          start_qn: number;
          dur_qn: number;
          pitch: number;
          vel: number;
          chan: number;
        }>;
      }>;
    }>;
    generationId?: string;
    attemptNumber?: number;
    maxAttempts?: number;
  }): Promise<Record<string, unknown>> {
    if (!this.isAvailable()) {
      throw new Error('Cannot generate MIDI - not logged in');
    }

    const systemPrompt = buildMidiGenerationSystemPrompt(request);
    const userPrompt = buildMidiGenerationUserPrompt(request);

    console.error('[LLMService] ============================================');
    console.error('[LLMService] MIDI GENERATION PROMPT DETAILS');
    console.error('[LLMService] ============================================');
    console.error('[LLMService] Request:', {
      description: request.description,
      bars: request.bars,
      key: request.key,
      mode: request.mode,
      role: request.role
    });
    console.error('[LLMService] System Prompt Length:', systemPrompt.length);
    console.error('[LLMService] User Prompt:', userPrompt);
    console.error('[LLMService] ============================================');

    const startTime = Date.now();
    const jsonResponse = await this.generate({
      system: systemPrompt,
      user: userPrompt
    });
    const duration = Date.now() - startTime;

    console.error(`[LLMService] MIDI Generation LLM call took ${duration}ms`);

    try {
      let cleanJson = jsonResponse;
      if (jsonResponse.includes('```json')) {
        cleanJson = jsonResponse.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
      } else if (jsonResponse.includes('```')) {
        cleanJson = jsonResponse.replace(/```\n?/g, '').trim();
      }

      const planMatch = cleanJson.match(/\/\/\s*Plan:\s*(.*?)\n/);
      if (planMatch) {
        console.error(`[LLMService] MIDI Generation Plan: ${planMatch[1]}`);
      }

      cleanJson = cleanJson.replace(/\/\/.*?\n/g, '').trim();
      cleanJson = cleanJson.replace(/\/\*[\s\S]*?\*\//g, '').trim();

      const parsed: unknown = JSON.parse(cleanJson);

      getLLMRequestLogger().logGeneration({
        generationId: request.generationId || 'unknown',
        attemptNumber: request.attemptNumber || 1,
        maxAttempts: request.maxAttempts || 1,
        timestamp: new Date().toISOString(),
        trackName: request.trackName || 'unknown',
        description: request.description,
        bars: request.bars,
        key: request.key,
        mode: request.mode,
        timeSignature: request.timeSignature,
        chordProgression: request.chordProgressionForLog,
        concurrentTracks: request.concurrentTracks,
        systemPrompt: systemPrompt,
        userPrompt: userPrompt,
        llmResponse: jsonResponse,
        success: true,
        noteCount: (parsed && typeof parsed === 'object' && 'notes' in (parsed as Record<string, unknown>) && Array.isArray((parsed as Record<string, unknown>).notes))
          ? ((parsed as Record<string, unknown>).notes as unknown[]).length : 0,
        duration: duration
      });

      return parsed as Record<string, unknown>;
    } catch (error) {
      console.error('[LLMService] Failed to parse MIDI JSON response:', jsonResponse);

      getLLMRequestLogger().logGeneration({
        generationId: request.generationId || 'unknown',
        attemptNumber: request.attemptNumber || 1,
        maxAttempts: request.maxAttempts || 1,
        timestamp: new Date().toISOString(),
        trackName: request.trackName || 'unknown',
        description: request.description,
        bars: request.bars,
        key: request.key,
        mode: request.mode,
        timeSignature: request.timeSignature,
        chordProgression: request.chordProgressionForLog,
        concurrentTracks: request.concurrentTracks,
        systemPrompt: systemPrompt,
        userPrompt: userPrompt,
        llmResponse: jsonResponse,
        success: false,
        errors: ['Failed to parse JSON response'],
        duration: duration
      });

      throw new Error('LLM generated invalid JSON for MIDI data');
    }
  }
}

export function getLLMService(): LLMService {
  return LLMService.getInstance();
}

/** Per-call options for `LLMService.generate` (chat-completion path). */
export interface LLMGenerateOptions {
  /** SDK vocabulary (`'LOW' | 'HIGH'`) or Google's (`minimal|low|medium|high`). */
  thinkingLevel?: 'LOW' | 'HIGH' | GeminiThinkingLevel;
  /** Output ceiling; shared with thinking tokens on Gemini 3.x. */
  maxTokens?: number;
}

const THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['minimal', 'low', 'medium', 'high'];

/**
 * Operator env `SAS_GEMINI_THINKING_LEVEL` wins (a level, or `off` = omit and
 * take Google's default); then the caller's explicit level; then the registry
 * policy default. Exported for tests.
 */
export function resolveThinkingLevel(
  requested?: 'LOW' | 'HIGH' | GeminiThinkingLevel,
  env: NodeJS.ProcessEnv = process.env,
): GeminiThinkingLevel | undefined {
  const forced = env[GEMINI_THINKING.ENV_OVERRIDE]?.trim().toLowerCase();
  if (forced === 'off') return undefined;
  if (forced && (THINKING_LEVELS as readonly string[]).includes(forced)) {
    return forced as GeminiThinkingLevel;
  }
  if (requested) {
    const level = requested.toLowerCase();
    if ((THINKING_LEVELS as readonly string[]).includes(level)) return level as GeminiThinkingLevel;
  }
  return GEMINI_THINKING.GENERATION_DEFAULT;
}
