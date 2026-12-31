import { GEMINI_MODELS } from '../../shared/config/llm-models';
import { CHROMATIC_FLAT, CHROMATIC_SHARP, tryNotePc } from '../../music-engine/music-theory-constants';
import { expandChordsToBeats, parseContractJsonObject } from '../../music-engine/services/contract-prompt-pure';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { toCanonicalChordSymbol, type GatewayJsonCaller } from './browserContractPrompt';

export interface TransitionKeyPair {
  tonic: string;
  mode: string;
}

const FLAT_TONICS = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb']);

function triadSymbol(key: TransitionKeyPair): string {
  return `${key.tonic}:${key.mode === 'minor' ? 'min' : 'maj'}`;
}

/**
 * Deterministic fallback transition chords matching Desktop's `buildFallbackTransitionPerBar`:
 * start on the source tonic, set up the target's dominant 7th in the penultimate bar, and land
 * on the target tonic.
 */
export function buildBrowserTransitionFallbackChords(
  fromKey: TransitionKeyPair,
  toKey: TransitionKeyPair,
  bars: number,
  timeSignature: string,
): string[] {
  const fromTonic = triadSymbol(fromKey);
  const toTonic = triadSymbol(toKey);
  let domChord = toTonic;
  const toPc = tryNotePc(toKey.tonic);
  if (toPc !== undefined) {
    const domPc = (toPc + 7) % 12;
    const domRoot = FLAT_TONICS.has(toKey.tonic) ? CHROMATIC_FLAT[domPc] : CHROMATIC_SHARP[domPc];
    domChord = `${domRoot}:7`;
  }

  let perBar: string[];
  if (bars <= 1) {
    perBar = [toTonic];
  } else if (bars === 2) {
    perBar = [domChord, toTonic];
  } else {
    perBar = [];
    for (let i = 0; i < bars; i++) {
      if (i === bars - 1) perBar.push(toTonic);
      else if (i === bars - 2) perBar.push(domChord);
      else perBar.push(fromTonic);
    }
  }

  const slotsPerBar = tryParseTimeSignature(timeSignature)?.slotsPerBar ?? 4;
  return expandChordsToBeats(perBar, bars, slotsPerBar);
}

export async function generateBrowserTransitionChords(
  params: {
    fromKey: TransitionKeyPair;
    toKey: TransitionKeyPair;
    bars: number;
    timeSignature: string;
    genre?: string | null;
    bpm?: number;
  },
  callGatewayJson: GatewayJsonCaller,
  hasAuth: boolean,
): Promise<{ chords: string[]; partial: boolean }> {
  const fallback = () => ({
    chords: buildBrowserTransitionFallbackChords(
      params.fromKey,
      params.toKey,
      params.bars,
      params.timeSignature,
    ),
    partial: true,
  });

  if (!hasAuth) return fallback();

  const fromLabel = `${params.fromKey.tonic} ${params.fromKey.mode}`;
  const toLabel = `${params.toKey.tonic} ${params.toKey.mode}`;
  const toTonic = triadSymbol(params.toKey);

  try {
    const res = await callGatewayJson(
      '/v1/gemini/chat/completions',
      {
        model: GEMINI_MODELS.LIGHTWEIGHT,
        temperature: 0.4,
        messages: [
          {
            role: 'system',
            content:
              'You compose concise chord progressions for musical transition scenes. ' +
              'Return JSON only: { "chords": ["C:maj", ...] } with exactly one chord per bar ' +
              'in root:quality format, modulating smoothly and ending on the target tonic.',
          },
          {
            role: 'user',
            content:
              `Write a ${params.bars}-bar transition in ${params.timeSignature} from ${fromLabel} to ${toLabel}` +
              `${params.genre ? ` (${params.genre})` : ''}` +
              `${params.bpm ? ` at ${params.bpm} BPM` : ''}. Land on ${toTonic} in the final bar.`,
          },
        ],
      },
      'POST',
    );
    if (!res.success) return fallback();

    const rawData = res.data as {
      choices?: Array<{ message?: { content?: string } }>;
      text?: string;
    } | null;
    const rawText = rawData?.choices?.[0]?.message?.content ?? rawData?.text ?? '';
    const parsed = parseContractJsonObject(typeof rawText === 'string' ? rawText : '');
    const rawChords = Array.isArray(parsed?.chords)
      ? parsed.chords
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          .map((c) => toCanonicalChordSymbol(c))
      : [];
    if (rawChords.length === 0) return fallback();

    const perBar = rawChords.slice(0, params.bars);
    while (perBar.length < params.bars) perBar.push(toTonic);
    perBar[perBar.length - 1] = toTonic;

    const slotsPerBar = tryParseTimeSignature(params.timeSignature)?.slotsPerBar ?? 4;
    return {
      chords: expandChordsToBeats(perBar, params.bars, slotsPerBar),
      partial: false,
    };
  } catch {
    return fallback();
  }
}
