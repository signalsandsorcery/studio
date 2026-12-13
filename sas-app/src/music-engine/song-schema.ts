/**
 * Song Schema
 * TypeScript types and Zod validation for song structures
 */

import { z } from 'zod';

// Schema version for migrations
export const SCHEMA_VERSION = 1;

// Key schema - tonic and mode
export const KeySchema = z.object({
  tonic: z.string(),
  mode: z.enum(['major', 'minor', 'dorian', 'phrygian', 'lydian', 'mixolydian', 'aeolian', 'locrian',
                'blues', 'chromatic', 'none']), // Added blues, chromatic, and none for flexible progressions
});

export type Key = z.infer<typeof KeySchema>;

// Musical style/genre that affects validation
export const MusicalStyleSchema = z.enum([
  'classical',
  'pop',
  'rock',
  'jazz',
  'blues',
  'chromatic',
  'atonal',
  'modal',
  'free',
]).optional();

export type MusicalStyle = z.infer<typeof MusicalStyleSchema>;

// Loop schema - reusable chord progressions
export const LoopSchema = z.object({
  id: z.string(),
  name: z.string(),
  bars: z.number().int().positive(),
  key: KeySchema.optional(), // Optional - can be undefined for blues/chromatic progressions
  style: MusicalStyleSchema, // Optional style hint for validation
  chordsPerBeat: z.array(z.string()), // Format: "C:maj", "A:min", etc.
  metadata: z.record(z.any()).optional(),
});

export type Loop = z.infer<typeof LoopSchema>;

// Section schema - references loops
export const SectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: KeySchema.optional(), // Optional - inherits from parent or can be undefined
  style: MusicalStyleSchema, // Optional style hint
  loopSequence: z.array(z.string()), // Array of loop IDs
  metadata: z.record(z.any()).optional(),
});

export type Section = z.infer<typeof SectionSchema>;

// Arrangement item schema
export const ArrangementItemSchema = z.object({
  sectionId: z.string(),
  transpose: z.number().int().default(0).optional(),
  repeat: z.number().int().positive().default(1).optional(),
  mute: z.boolean().default(false).optional(),
});

export type ArrangementItem = z.infer<typeof ArrangementItemSchema>;

// Tempo map entry
export const TempoMapEntrySchema = z.object({
  atBar: z.number().int().min(0),
  bpm: z.number().positive(),
});

export type TempoMapEntry = z.infer<typeof TempoMapEntrySchema>;

// Meter map entry
export const MeterMapEntrySchema = z.object({
  atBar: z.number().int().min(0),
  num: z.number().int().min(1),
  den: z.number().int().min(1),
});

export type MeterMapEntry = z.infer<typeof MeterMapEntrySchema>;

// Main Song schema
export const SongSchema = z.object({
  schemaVersion: z.number().int().default(SCHEMA_VERSION),
  id: z.string(),
  name: z.string(),
  key: KeySchema,
  timebase: z.enum(['beat', 'bars_beats', 'seconds']).default('beat'),
  tempoMap: z.array(TempoMapEntrySchema).default([{ atBar: 0, bpm: 120 }]),
  meterMap: z.array(MeterMapEntrySchema).default([{ atBar: 0, num: 4, den: 4 }]),
  loops: z.record(z.string(), LoopSchema).default({}),
  sections: z.record(z.string(), SectionSchema),
  arrangement: z.array(ArrangementItemSchema),
  metadata: z.object({
    artist: z.string().optional(),
    album: z.string().optional(),
    year: z.number().optional(),
    genre: z.string().optional(),
    tags: z.array(z.string()).default([]),
    notes: z.string().optional(),
    // Loop Workstation project metadata
    loopWorkstationProject: z.preprocess(
      // Older song files call the engine project id `reaperProjectGuid`: read it onto `engineProjectGuid` (never a silent
      // drop — zod strips unknown keys), unless the new key is already set.
      (raw) => {
        if (!raw || typeof raw !== 'object') return raw;
        const { reaperProjectGuid, ...rest } = raw as Record<string, unknown>;
        return rest.engineProjectGuid === undefined && reaperProjectGuid !== undefined
          ? { ...rest, engineProjectGuid: reaperProjectGuid }
          : rest;
      },
      z.object({
        projectId: z.string(),
        createdAt: z.string(),
        updatedAt: z.string(),
        engineProjectGuid: z.string().optional(),
      }),
    ).optional(),
  }).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Song = z.infer<typeof SongSchema>;

// Song event schema for event sourcing
export const SongEventSchema = z.object({
  id: z.number().optional(),
  songId: z.string(),
  version: z.number(),
  eventType: z.enum([
    'SONG_CREATED',
    'SONG_RENAMED',
    'SONG_RESET',
    'KEY_CHANGED',
    'TEMPO_CHANGED',
    'LOOP_ADDED',
    'LOOP_UPDATED',
    'LOOP_REMOVED',
    'LOOPS_CLEARED',
    'SECTION_ADDED',
    'SECTION_UPDATED',
    'SECTION_REMOVED',
    'SECTIONS_CLEARED',
    'ARRANGEMENT_UPDATED',
    'ARRANGEMENT_CLEARED',
    'METADATA_UPDATED',
    'UNUSED_LOOPS_REMOVED',
    'UNUSED_SECTIONS_REMOVED',
  ]),
  eventData: z.any(),
  createdAt: z.string(),
});

export type SongEvent = z.infer<typeof SongEventSchema>;
export type SongEventType = SongEvent['eventType'];

// Validation helpers
export function validateSong(data: unknown): Song {
  return SongSchema.parse(data);
}

export function validateSection(data: unknown): Section {
  return SectionSchema.parse(data);
}

export function validateLoop(data: unknown): Loop {
  return LoopSchema.parse(data);
}

/**
 * Parse a chord string into root and type
 * Format: "C:maj", "A:min", "D:7", etc.
 */
export function parseChordString(chordString: string): { root: string; type: string } {
  const parts = chordString.split(':');
  if (parts.length !== 2) {
    throw new Error(`Invalid chord format: ${chordString}. Expected format: "root:type" (e.g., "C:maj")`);
  }
  return { root: parts[0], type: parts[1] };
}

/**
 * Build a chord string from root and type
 */
export function buildChordString(root: string, type: string): string {
  return `${root}:${type}`;
}

/**
 * Calculate total bars for a section
 */
export function calculateSectionBars(section: Section, loops: Record<string, Loop>): number {
  let totalBars = 0;
  for (const loopId of section.loopSequence) {
    const loop = loops[loopId];
    if (!loop) {
      throw new Error(`Loop not found: ${loopId}`);
    }
    totalBars += loop.bars;
  }
  return totalBars;
}

/**
 * Get all chords for a section (expanded from loops)
 */
export function getSectionChords(section: Section, loops: Record<string, Loop>): string[] {
  const chords: string[] = [];
  for (const loopId of section.loopSequence) {
    const loop = loops[loopId];
    if (!loop) {
      throw new Error(`Loop not found: ${loopId}`);
    }
    chords.push(...loop.chordsPerBeat);
  }
  return chords;
}

// Helper to create a new song
export function createNewSong(params: {
  id?: string;
  name: string;
  key?: Key;
  tempo?: number;
  timeSignature?: { num: number; den: number };
}): Song {
  const now = new Date().toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    id: params.id || `song_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
    name: params.name,
    key: params.key || { tonic: 'C', mode: 'major' },
    timebase: 'beat',
    tempoMap: [{ atBar: 0, bpm: params.tempo || 120 }],
    meterMap: [{ atBar: 0, num: params.timeSignature?.num || 4, den: params.timeSignature?.den || 4 }],
    loops: {},
    sections: {},
    arrangement: [],
    metadata: {
      tags: [],
    },
    createdAt: now,
    updatedAt: now,
  };
}

// Helper to create a new loop
export function createNewLoop(params: {
  id?: string;
  name: string;
  bars?: number;
  key?: Key;
  style?: MusicalStyle;
  chordsPerBeat?: string[];
}): Loop {
  const bars = params.bars || 1;
  const beatsPerBar = 4; // Default to 4/4
  const defaultChord = 'C:maj';

  return {
    id: params.id || `loop_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
    name: params.name,
    bars,
    key: params.key,
    style: params.style,
    chordsPerBeat: params.chordsPerBeat || Array(bars * beatsPerBar).fill(defaultChord),
  };
}

// Helper to create a new section
export function createNewSection(params: {
  id?: string;
  name: string;
  key?: Key;
  style?: MusicalStyle;
  loopSequence?: string[];
}): Section {
  return {
    id: params.id || `section_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
    name: params.name,
    key: params.key,
    style: params.style,
    loopSequence: params.loopSequence || [],
  };
}

// Helper to create arrangement item
export function createArrangementItem(
  sectionId: string,
  options?: Partial<ArrangementItem>
): ArrangementItem {
  return {
    sectionId,
    transpose: options?.transpose,
    repeat: options?.repeat,
    mute: options?.mute,
  };
}