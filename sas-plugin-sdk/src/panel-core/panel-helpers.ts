/**
 * Small pure helpers shared by every generator panel — moved verbatim out of
 * the three panel monoliths (synth/drum/instrument each carried a copy of
 * an LLM note-response parser).
 *
 * @since SDK 2.35.0
 */

import type { KeyboardEvent } from 'react';
import type { PluginMidiNote } from '../types/plugin-sdk.types';

/**
 * Whether a key belongs to an input method that is putting a word together (Japanese, Chinese, Korean): its Enter takes the
 * word and its Escape drops it; neither is meant for the field. Safari says so by the key code alone. Android's keyboard
 * counts every word as one until a space follows, and its Enter is the key itself (13), meant for the field.
 */
export function isComposingKey({ nativeEvent }: KeyboardEvent): boolean {
  if (nativeEvent?.keyCode === 229) return true;
  return nativeEvent?.isComposing === true && !(nativeEvent.keyCode === 13 && /Android/.test(navigator.userAgent));
}

/**
 * Default prompt-field keyboard behavior: Enter (without Shift) fires the
 * Generate action, exactly like clicking the Generate button. The SDK
 * TrackRow's own prompt input uses this; group headers that render their OWN
 * prompt input (bass / ensemble / arp / pad stacks) must attach it too so
 * Enter is never a dead key while the button sits right next to the field.
 *
 * @since SDK 2.36.0
 */
export function promptEnterToGenerate(
  generate: () => void,
  disabled = false,
): (e: KeyboardEvent<HTMLInputElement>) => void {
  return (e) => {
    if (isComposingKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !disabled) {
      e.preventDefault();
      generate();
    }
  };
}

/**
 * Build a scene plugin_data key for a track-scoped value. Scene-data keys are
 * ALWAYS constructed from the stable DB UUID (`handle.dbId`) — never the
 * engine id, which changes on project reload. This is the ONLY key builder
 * panels and generation strategies should use.
 */
export function trackDataKey(dbId: string, suffix: string): string {
  return `track:${dbId}:${suffix}`;
}

/** Shape of the parsed flat LLM JSON note response. */
export interface LLMNoteResponse {
  notes: PluginMidiNote[];
  role?: string;
}

/**
 * Parse the LLM JSON response and extract valid MIDI notes (flat
 * `{notes:[...], role?}` schema). Handles markdown code fences; silently
 * filters invalid notes; returns null when nothing parses.
 */
export function parseLLMNoteResponse(content: string): LLMNoteResponse | null {
  try {
    // Try to extract JSON from the response (handle markdown code fences)
    let jsonStr = content.trim();
    const fenceMatch = jsonStr.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
    if (fenceMatch) {
      jsonStr = fenceMatch[1].trim();
    }

    const parsed: unknown = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null || !('notes' in parsed)) {
      return null;
    }

    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.notes)) {
      return null;
    }

    const validNotes: PluginMidiNote[] = [];
    for (const raw of obj.notes) {
      if (typeof raw !== 'object' || raw === null) continue;
      const note = raw as Record<string, unknown>;

      const pitch = typeof note.pitch === 'number' ? note.pitch : NaN;
      const startBeat = typeof note.startBeat === 'number' ? note.startBeat : NaN;
      const durationBeats = typeof note.durationBeats === 'number' ? note.durationBeats : NaN;
      const velocity = typeof note.velocity === 'number' ? note.velocity : NaN;

      if (
        !isNaN(pitch) && pitch >= 0 && pitch <= 127 &&
        !isNaN(startBeat) && startBeat >= 0 &&
        !isNaN(durationBeats) && durationBeats > 0 &&
        !isNaN(velocity) && velocity >= 1 && velocity <= 127
      ) {
        validNotes.push({
          pitch: Math.round(pitch),
          startBeat,
          durationBeats,
          velocity: Math.round(velocity),
        });
      }
    }

    const role = typeof obj.role === 'string' ? obj.role : undefined;

    return { notes: validNotes, role };
  } catch {
    return null;
  }
}


/**
 * Why a generate click is refused, if it is.
 *
 * Two INDEPENDENT gates, kept apart because conflating them caused a real
 * failure: a family that derives its prompt from track state was treated as
 * needing no network either, so an unauthenticated user got an unexplained
 * fallback instead of "please sign in".
 */
export type GenerationBlock = 'prompt' | 'auth' | null;

export function generationBlockedBy(
  features: { promptlessGeneration?: boolean; localGeneration?: boolean },
  prompt: string,
  isAuthenticated: boolean,
): GenerationBlock {
  if (!features.promptlessGeneration && !prompt.trim()) return 'prompt';
  if (!features.localGeneration && !isAuthenticated) return 'auth';
  return null;
}
