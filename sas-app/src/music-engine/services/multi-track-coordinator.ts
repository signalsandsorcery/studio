/**
 * Multi-Track Coordinator for Loop Workstation
 * Ensures all tracks work together harmoniously
 */

import type { LoopTrack, ChordSymbol } from '../models/LoopProject';
import { generateMidiLoop, type MidiNote } from './midi-loop-generator';

export interface TrackRole {
  name: string;
  priority: number;  // Lower number = higher priority
  frequency: 'bass' | 'mid' | 'high' | 'full';
  rhythmicDensity: 'sparse' | 'medium' | 'dense';
  dynamicRange: 'soft' | 'medium' | 'loud';
}

// Predefined track roles for different music styles.
// `name` values are canonical InstrumentType tokens — see
// src/music-engine/constants/instrument-classification.ts (single source of truth).
const TRACK_ROLES: Record<string, TrackRole[]> = {
  'electronic': [
    { name: 'drums', priority: 1, frequency: 'full', rhythmicDensity: 'medium', dynamicRange: 'loud' },
    { name: 'bass', priority: 2, frequency: 'bass', rhythmicDensity: 'sparse', dynamicRange: 'loud' },
    { name: 'pads', priority: 3, frequency: 'mid', rhythmicDensity: 'sparse', dynamicRange: 'soft' },
    { name: 'lead', priority: 4, frequency: 'high', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    { name: 'arp', priority: 5, frequency: 'high', rhythmicDensity: 'dense', dynamicRange: 'soft' },
  ],
  'pop': [
    { name: 'drums', priority: 1, frequency: 'full', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    { name: 'bass', priority: 2, frequency: 'bass', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    { name: 'chords', priority: 3, frequency: 'mid', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    { name: 'lead', priority: 4, frequency: 'high', rhythmicDensity: 'sparse', dynamicRange: 'loud' },
  ],
  'jazz': [
    { name: 'drums', priority: 1, frequency: 'full', rhythmicDensity: 'dense', dynamicRange: 'soft' },
    { name: 'bass', priority: 2, frequency: 'bass', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    { name: 'chords', priority: 3, frequency: 'mid', rhythmicDensity: 'sparse', dynamicRange: 'soft' },
    { name: 'lead', priority: 4, frequency: 'high', rhythmicDensity: 'medium', dynamicRange: 'medium' },
  ],
  'ambient': [
    { name: 'pads', priority: 1, frequency: 'full', rhythmicDensity: 'sparse', dynamicRange: 'soft' },
    { name: 'bass', priority: 2, frequency: 'bass', rhythmicDensity: 'sparse', dynamicRange: 'soft' },
    { name: 'atmospheres', priority: 3, frequency: 'high', rhythmicDensity: 'sparse', dynamicRange: 'soft' },
  ]
};

/**
 * Assign a role to a track based on existing tracks and prompt
 */
export function assignTrackRole(
  prompt: string,
  existingTracks: LoopTrack[],
  style: string = 'pop'
): TrackRole {
  const availableRoles = TRACK_ROLES[style] || TRACK_ROLES['pop'];
  const usedRoles = existingTracks.map(t => detectRoleFromPrompt(t.prompt));

  // Find the next available role
  for (const role of availableRoles) {
    const isUsed = usedRoles.some(used =>
      used && used.name === role.name
    );
    if (!isUsed) {
      return role;
    }
  }

  // If all roles are used, suggest based on prompt
  return detectRoleFromPrompt(prompt) || availableRoles[0];
}

/**
 * Detect role from prompt text
 */
function detectRoleFromPrompt(prompt: string): TrackRole | null {
  const lower = prompt.toLowerCase();

  // Check for specific role keywords. `name` values are canonical InstrumentType
  // tokens — keywords (map keys) are user-prompt substrings.
  const roleMap: Record<string, TrackRole> = {
    'drum': { name: 'drums', priority: 1, frequency: 'full', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    'bass': { name: 'bass', priority: 2, frequency: 'bass', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    'chord': { name: 'chords', priority: 3, frequency: 'mid', rhythmicDensity: 'medium', dynamicRange: 'medium' },
    'pad': { name: 'pads', priority: 3, frequency: 'mid', rhythmicDensity: 'sparse', dynamicRange: 'soft' },
    'lead': { name: 'lead', priority: 4, frequency: 'high', rhythmicDensity: 'medium', dynamicRange: 'loud' },
    'melody': { name: 'lead', priority: 4, frequency: 'high', rhythmicDensity: 'sparse', dynamicRange: 'medium' },
    'arp': { name: 'arp', priority: 5, frequency: 'high', rhythmicDensity: 'dense', dynamicRange: 'soft' },
  };

  for (const [keyword, role] of Object.entries(roleMap)) {
    if (lower.includes(keyword)) {
      return role;
    }
  }

  return null;
}

/**
 * Adjust MIDI velocities based on track role and mix
 */
export function adjustVelocitiesForMix(
  notes: MidiNote[],
  role: TrackRole,
  trackCount: number
): MidiNote[] {
  // Base velocity adjustment based on dynamic range
  const baseVelocity = {
    'soft': 60,
    'medium': 80,
    'loud': 100
  }[role.dynamicRange];

  // Adjust for number of tracks (more tracks = lower individual volumes)
  const mixAdjustment = Math.max(0.5, 1 - (trackCount - 1) * 0.1);

  return notes.map(note => ({
    ...note,
    velocity: Math.floor(note.velocity * mixAdjustment * (baseVelocity / 100))
  }));
}

/**
 * Ensure tracks don't clash in frequency ranges
 */
export function adjustPitchForFrequencyRange(
  notes: MidiNote[],
  role: TrackRole
): MidiNote[] {
  const octaveShift = {
    'bass': -12,   // Down one octave
    'mid': 0,      // No shift
    'high': 12,    // Up one octave
    'full': 0      // No shift
  }[role.frequency];

  if (octaveShift === 0) return notes;

  return notes.map(note => ({
    ...note,
    pitch: note.pitch + octaveShift
  }));
}

/**
 * Coordinate rhythmic patterns to avoid clashes
 */
export function coordinateRhythms(
  tracks: Array<{ notes: MidiNote[]; role: TrackRole }>
): Array<{ notes: MidiNote[]; role: TrackRole }> {
  // Sort by priority (drums first, etc.)
  tracks.sort((a, b) => a.role.priority - b.role.priority);

  // Adjust timing slightly to create groove
  return tracks.map((track, index) => {
    if (index === 0) return track; // Don't adjust the first track (usually drums)

    // Add slight timing variations for humanization
    const timingOffset = index * 0.01; // Slight delay for each track

    return {
      ...track,
      notes: track.notes.map(note => ({
        ...note,
        startTime: note.startTime + timingOffset
      }))
    };
  });
}

/**
 * Main coordination function
 */
export function coordinateTracks(
  tracks: LoopTrack[],
  chordProgression: ChordSymbol[],
  style: string,
  bars: number,
  tempo: number
): Map<string, MidiNote[]> {
  const coordinatedNotes = new Map<string, MidiNote[]>();

  // Process each track with awareness of others
  tracks.forEach((track, index) => {
    // Assign or detect role
    const role = assignTrackRole(
      track.prompt,
      tracks.slice(0, index), // Only consider previous tracks
      style
    );

    // Generate MIDI with role awareness
    // chordProgression is already in the right format (array of strings like 'C:maj')
    let notes = generateMidiLoop({
      prompt: track.prompt,
      chords: chordProgression,
      bars,
      beatsPerBar: 4,
      tempo,
      trackRole: role.name as any,
      seed: track.index
    });

    // Adjust for frequency range
    notes = adjustPitchForFrequencyRange(notes, role);

    // Adjust velocities for mix
    notes = adjustVelocitiesForMix(notes, role, tracks.length);

    coordinatedNotes.set(track.id, notes);
  });

  return coordinatedNotes;
}

/**
 * Suggest the next track type based on existing tracks
 */
export function suggestNextTrack(
  existingTracks: LoopTrack[],
  style: string = 'pop'
): string {
  const roles = TRACK_ROLES[style] || TRACK_ROLES['pop'];
  const usedRoles = existingTracks.map(t => detectRoleFromPrompt(t.prompt));

  // Find the highest priority unused role
  for (const role of roles) {
    const isUsed = usedRoles.some(used => used && used.name === role.name);
    if (!isUsed) {
      return `Add ${role.name} track`;
    }
  }

  return 'Add another layer';
}

/**
 * Check if the track arrangement is balanced
 */
export function isArrangementBalanced(tracks: LoopTrack[]): {
  balanced: boolean;
  suggestions: string[];
} {
  const roles = tracks.map(t => detectRoleFromPrompt(t.prompt));
  const suggestions: string[] = [];

  // Check for essential elements
  const hasDrums = roles.some(r => r && r.name === 'drums');
  const hasBass = roles.some(r => r && r.name === 'bass');
  const hasHarmony = roles.some(r => r && (r.name === 'chords' || r.name === 'pads'));
  const hasMelody = roles.some(r => r && r.name === 'lead');

  if (!hasDrums && tracks.length > 2) {
    suggestions.push('Consider adding drums for rhythm');
  }
  if (!hasBass) {
    suggestions.push('Consider adding bass for foundation');
  }
  if (!hasHarmony && tracks.length > 1) {
    suggestions.push('Consider adding chords or pad for harmony');
  }
  if (!hasMelody && tracks.length > 2) {
    suggestions.push('Consider adding a melody or lead');
  }

  return {
    balanced: suggestions.length === 0,
    suggestions
  };
}