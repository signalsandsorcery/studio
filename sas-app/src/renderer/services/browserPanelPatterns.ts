import { expandStoredChordsToTiming, collapseChordTiming } from '../../main/services/chord-timing';
import { piOptionsFromToolUseRequest } from '../../main/services/gemini-3-shim';
import type { LLMToolUseRequest } from '../../shared/types/plugin-sdk.types';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { parseTimeSignature, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { chordSymbolToMidi } from './chord-to-pitches';
import type { BrowserSceneRecord } from './browserProjectPersistence';

// Web-only deterministic accompaniment. Use the scene's beat grid rather
// than parsing musical timing out of the plug-in's natural-language prompt.
export function browserHarmony(scene?: BrowserSceneRecord) {
  const meter = tryParseTimeSignature(scene?.timeSignature) ?? parseTimeSignature('4/4');
  const bars = clampSceneBars(scene?.bars);
  const grid = scene?.chords ?? [];
  const fallback = (scene?.key?.tonic || 'C') + (scene?.key?.mode === 'minor' ? ':min' : ':maj');
  const chords: Array<{symbol: string; startQn: number; endQn: number}> = [];
  for (let i = 0; i < bars * meter.slotsPerBar; i++) {
    const index = grid.length === bars ? Math.floor(i / meter.slotsPerBar) : i;
    const symbol = grid.length ? grid[index % grid.length] || fallback : fallback;
    const previous = chords[chords.length - 1];
    if (previous?.symbol === symbol && i % meter.slotsPerBar !== 0) {
      previous.endQn = (i + 1) * meter.qnPerSlot;
    } else {
      chords.push({ symbol, startQn: i * meter.qnPerSlot, endQn: (i + 1) * meter.qnPerSlot });
    }
  }
  // Electron's pure conversion maps stored qualities to SDK chord symbols.
  const timing = chords.map(({symbol, startQn, endQn}) => {
    const [root, quality] = symbol.split(':');
    const [entry] = expandStoredChordsToTiming([{root, quality: quality ?? '', position: 0}]);
    return {symbol: entry.symbol, startQn, endQn};
  });
  return { chords, bars, meter, timing: collapseChordTiming(timing) };
}

function note(pitch: number, startBeat: number, durationBeats: number, velocity: number) {
  return { pitch, startBeat, durationBeats, velocity };
}

export function browserPattern(pluginId: string, prompt: string, scene?: BrowserSceneRecord) {
  const { chords, bars, meter } = browserHarmony(scene);
  const notes: ReturnType<typeof note>[] = [];
  if (pluginId.includes('drum')) {
    const request = prompt.match(/user request:\s*"([^"]*)"/i)?.[1] ?? prompt;
    const role = /\b(snare|clap)\b/i.test(request) ? 'snare'
      : /\b(hats?|cymbals?)\b/i.test(request) ? 'hat' : 'kick';
    const pitch = { kick: 36, snare: 38, hat: 42 }[role];
    for (let bar = 0; bar < bars; bar++) {
      for (let i = 0; i < meter.slotsPerBar * 2; i++) {
        if (role === 'kick' && i % 4 !== 0) continue;
        if (role === 'snare' && i % 4 !== (meter.slotsPerBar > 1 ? 2 : 0)) continue;
        notes.push(note(pitch, bar * meter.quarterNotesPerBar + i * meter.qnPerSlot / 2,
          meter.qnPerSlot / 4, role === 'hat' ? (i % 2 ? 62 : 82) : 106));
      }
    }
    return { role, notes };
  }
  const userReq = prompt.match(/user request:\s*"([^"]*)"/i)?.[1] ?? prompt;
  const bass = pluginId.includes('bass') || /\b(bass|303|acid|reese|sub)\b/i.test(userReq);
  const highBellOrMallet = /\b(marimba|vibraphone|xylophone|kalimba|mallet|bell|chime|glock)\b/i.test(userReq);
  const flute = pluginId.includes('instrument') && /\bflute\b/i.test(prompt);
  for (const {symbol, startQn, endQn} of chords) {
    const pitches = chordSymbolToMidi(symbol, bass ? 2 : highBellOrMallet ? 5 : 4);
    const contour = bass ? [0, 0, 2, 1] : flute ? [2, 1, 0, 1] : [0, 1, 2, 1];
    const step = meter.qnPerSlot * (bass || flute ? 1 : 0.5);
    for (let i = 0; startQn + i * step < endQn; i++) {
      const at = startQn + i * step;
      const pitch = pitches[contour[i % contour.length] % pitches.length];
      notes.push(note(pitch, at, Math.min(endQn - at, step * (flute ? 0.92 : 0.73)), i % 2 ? 75 : 94));
    }
  }
  return { role: bass ? 'bass' : 'lead', category: flute ? 'flute' : 'keys', notes };
}

/** Without an account: a fill over the last bar with a sound of the groove, or null when `system` asks for no fill. */
export function browserFill(system: string, user: string, scene?: BrowserSceneRecord) {
  const roles = system.match(/role MUST be one of: ([^.\n]+)\./)?.[1].split(', ').filter((role) => role !== '(none)') ?? [];
  if (roles.length === 0) return null;
  const { bars, meter } = browserHarmony(scene);
  // Each further fill takes another sound, and another rhythm once every sound has had a turn.
  const before = user.split('Fills already generated')[1]?.match(/^- /gm)?.length ?? 0;
  const [name, steps] = ([['Run', [0, 4, 6, 8, 10, 12, 13, 14]], ['Push', [6, 9, 12, 14]], ['Roll', [8, 9, 10, 11, 12, 13, 14]]] as const)[before % 3];
  const step = meter.quarterNotesPerBar / 16;
  const start = (bars - 1) * meter.quarterNotesPerBar;
  return { name, lengthBars: 1, parts: [{
    role: roles[before % roles.length], notes: steps.map((at) => note(60, start + at * step, Math.min(0.2, step), 58 + at * 4)),
  }] };
}

// Electron consumes the SDK-only thinkingLevel extension through pi-ai.
// The browser talks to the same gateway using the native Gemini wire format.
export function browserToolBody(request: LLMToolUseRequest) {
  const { model, generationConfig, ...rest } = request;
  const { thinking, temperature, maxTokens } = piOptionsFromToolUseRequest(request);
  const body = {
    ...rest,
    ...(generationConfig ? { generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
      ...(thinking?.level ? { thinkingConfig: { thinkingLevel: thinking.level } } : {}),
    } } : {}),
  };
  return { model, body };
}

interface ToolRequest {
  tools?: Array<{functionDeclarations?: Array<{name: string; description?: string}>}>;
}

// Preserve the SDK tool shapes so its own meter, voice allocation, validation
// and MIDI writers run in Web Studio just as they do for model replies.
export function browserToolPattern(request: ToolRequest, scene?: BrowserSceneRecord) {
  const declaration = request?.tools?.[0]?.functionDeclarations?.[0];
  const name = declaration?.name;
  const { chords } = browserHarmony(scene);
  const count = Number(declaration?.description?.match(/\d+/)?.[0]);
  let args: unknown;
  if (name === 'submit_arp') {
    args = { steps: [0, 1, 2, 1, 0, 2, 1, 2].map((tone, i) => ({
      tone, octave: i === 4 ? 1 : 0, rest: false, velocity: i % 2 ? 70 : 88,
    })) };
  } else if (name === 'submit_pads') {
    const size = Math.min(2048, count || chords.length);
    args = { slots: Array.from({length: size}, (_, slotIndex) => ({
      slotIndex, pitches: chordSymbolToMidi(chords[Math.floor(slotIndex * chords.length / size)].symbol),
    })) };
  } else if (name === 'submit_ensemble') {
    args = { voices: Array.from({length: Math.min(12, count || 4)}, (_, voiceIndex) => ({
      voiceIndex,
      notes: chords.map(({symbol, startQn, endQn}) => {
        const chord = chordSymbolToMidi(symbol, 4 - Math.floor(voiceIndex / 3));
        const pitch = chord[(2 - voiceIndex % 3) % chord.length];
        return note(pitch, startQn, (endQn - startQn) * 0.94, 78 - voiceIndex * 2);
      }),
    })) };
  }
  return {
    candidates: args ? [{ content: { role: 'model', parts: [{ functionCall: { name, args } }] } }] : [],
    usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
  };
}
