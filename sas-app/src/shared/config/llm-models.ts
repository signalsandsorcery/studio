/**
 * LLM MODEL REGISTRY — the ONLY place in sas-app that names a Gemini model.
 *
 * Every call site imports a role from here (`GEMINI_MODELS.BEST`,
 * `GEMINI_MODELS.LIGHTWEIGHT`); no file outside this one may carry a
 * `gemini-…` literal (guarded by `__tests__/llm-models.test.ts`). The two
 * historical import paths — `src/config/llm-models` (renderer/music-engine)
 * and `src/main/config/llm-models` (main process) — re-export this file.
 *
 * The gateway keeps the mirror registry for the models IT chooses
 * (arranger matrix/edit, Lyria): `sas-gateway/app/llm_models.py`. The
 * gateway does not allow-list model ids, so the ids below are sent to
 * Google verbatim — if Google retires one, generation fails at the proxy.
 *
 * ── Ledger (last audited 2026-09-16 against ai.google.dev/gemini-api/docs) ──
 *
 *  role         model id                status    $/1M in / out   shutdown
 *  BEST         gemini-3.1-pro-preview  preview   2.00 / 12.00    none announced
 *  LIGHTWEIGHT  gemini-3.5-flash-lite   GA 07-21  0.30 /  2.50    none announced
 *
 *  Not adopted (2026-09-16): gemini-3.8-flash (GA 09-02, 0.75/3.75 intro
 *  pricing through 2026-12-31, doubles 2027-01-01; thinking low/med/high,
 *  no `minimal`). It is the strongest Flash and ~3x cheaper than Pro on
 *  output, but MIDI/contract quality on it is unmeasured — an A/B against
 *  BEST is the gate before switching, not a version bump. No 3.5 Pro
 *  exists yet; 3.1 Pro preview is still Google's only Pro-class model.
 *
 *  Retired ids you may still meet in old logs/tests: gemini-2.0-flash
 *  (shut down 2026-06-01), gemini-3-pro-preview (shut down 2026-06-25).
 *  gemini-2.5-flash / -pro remain live at Google but are no longer used.
 *
 * Thinking: both current models think by default (Pro = high, Flash-Lite
 * = minimal). The gateway proxy forwards `thinking_level` and
 * `include_thoughts` into Google's ThinkingConfig, and the chat-completion
 * path sends `GEMINI_THINKING.GENERATION_DEFAULT` (`low`) unless the call or
 * `SAS_GEMINI_THINKING_LEVEL` says otherwise (below). See the MIDI-latency
 * note in the gateway registry before changing BEST.
 */

import type { LLMProvider } from '../types/llm-types';

export const GEMINI_MODELS = {
  /** Cheap/fast tier: classification, selection, soundspec extraction. */
  LIGHTWEIGHT: 'gemini-3.5-flash-lite',
  /** Best tier: MIDI generation, contracts, planning, agent tool-use. */
  BEST: 'gemini-3.1-pro-preview',
} as const;

export type GeminiModelId = (typeof GEMINI_MODELS)[keyof typeof GEMINI_MODELS];

/**
 * Role aliases plugins send instead of ids (SDK 3.17.0 `LLM_MODEL`). Resolved
 * ONCE, in `LLMService` (main process), for both the chat-completion and the
 * tool-use paths. Unknown strings pass through as raw ids, so a user setting
 * that stored a real Gemini id keeps working.
 */
export const LLM_MODEL_ROLE_IDS: Readonly<Record<string, GeminiModelId>> = {
  best: GEMINI_MODELS.BEST,
  default: GEMINI_MODELS.BEST,
  lightweight: GEMINI_MODELS.LIGHTWEIGHT,
  fast: GEMINI_MODELS.LIGHTWEIGHT,
};

export function resolveModelId(model?: string | null): string {
  const key = (model ?? '').trim();
  if (key === '') return GEMINI_MODELS.BEST;
  return LLM_MODEL_ROLE_IDS[key.toLowerCase()] ?? key;
}

/** Google's `thinkingLevel` vocabulary (3.x models; `minimal` is Flash-only). */
export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

/**
 * Thinking policy for the chat-completion path (`host.generateWithLLM`:
 * single-part MIDI from the drum / bass / instrument / loops panels).
 *
 * Google's default for Pro is dynamic ("high") thinking. Measured on
 * 2026-09-04 that meant 23 s – 168 s per successful MIDI part and 6 of 10
 * attempts dying at the gateway's 240 s timeout. `low` keeps the reasoning
 * the part needs (chord tones are enforced downstream anyway) and returns
 * in seconds. A plugin can ask for `HIGH` per call; an operator can force a
 * level or Google's default for every call via `SAS_GEMINI_THINKING_LEVEL`
 * (minimal|low|medium|high|off) — read in `LLMService`, not here.
 *
 * The tool-use path (`host.generateWithLLMTools`) is unchanged: it already
 * carries `generationConfig.thinkingLevel` per call (ensemble = omitted =
 * dynamic, arp = LOW).
 */
export const GEMINI_THINKING = {
  GENERATION_DEFAULT: 'low' as GeminiThinkingLevel,
  ENV_OVERRIDE: 'SAS_GEMINI_THINKING_LEVEL',
} as const;

/**
 * Approximate input context-window of the BEST generation model
 * (Gemini Pro class), in tokens. Encoded here so prompt-size budgets
 * elsewhere (e.g. the per-track / cross-track MIDI note caps in
 * plugin-host-impl.ts) can be reasoned about as a deliberate FRACTION of
 * the window rather than as bare magic numbers.
 *
 * NOTE: this is a ceiling for sizing only — it is NOT the practical limit.
 * Two tighter limits bind first: (1) more context isn't automatically
 * better for musical coherence, and (2) the per-user DAILY token quota
 * (100K free / 150K paid — see sas-gateway/app/constants.py) is exhausted
 * long before a single prompt approaches this window. Verify against the
 * current model's published spec before relying on the exact figure.
 */
export const GEMINI_PRO_CONTEXT_TOKENS = 1_000_000;

/**
 * Get the appropriate models for the given provider (always Gemini —
 * single-provider since 2026-05-26).
 */
export function getModelsForProvider(_provider: LLMProvider): { LIGHTWEIGHT: string; BEST: string } {
  return GEMINI_MODELS;
}

/**
 * Legacy export for backwards compatibility
 * @deprecated Use getModelsForProvider() instead
 */
export const LLM_MODELS = GEMINI_MODELS;

export type LLMModelType = string;
