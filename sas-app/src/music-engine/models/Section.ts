/**
 * Section Model
 * Represents a structural unit that contains a sequence of loops
 */

import { v4 as uuidv4 } from 'uuid';
import { Key } from '../song-schema';
import { Loop } from './Loop';
import { MusicEngineError, ErrorCode, notFoundError } from '../errors';
import { getEffectiveKey } from '../validation';

export interface SectionData {
  id: string;
  name: string;
  key?: Key;
  loopSequence: string[];
  metadata?: Record<string, any>;
}

export class Section {
  private _id: string;
  private _name: string;
  private _key?: Key;
  private _loopSequence: string[];
  private _metadata: Record<string, any>;

  constructor(data: Partial<SectionData> = {}) {
    this._id = data.id || uuidv4();
    this._name = data.name || 'New Section';
    this._key = data.key;
    this._loopSequence = data.loopSequence || [];
    this._metadata = data.metadata || {};
  }

  // Getters
  get id(): string { return this._id; }
  get name(): string { return this._name; }
  get key(): Key | undefined { return this._key; }
  get loopSequence(): string[] { return [...this._loopSequence]; }
  get metadata(): Record<string, any> { return { ...this._metadata }; }

  // Setters
  setName(name: string): this {
    if (!name || name.trim() === '') {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        'Section name cannot be empty',
        400
      );
    }
    this._name = name;
    return this;
  }

  setKey(key: Key | undefined): this {
    this._key = key;
    return this;
  }

  /**
   * Set the entire loop sequence
   */
  setLoopSequence(loopIds: string[]): this {
    this._loopSequence = [...loopIds];
    return this;
  }

  /**
   * Add a loop to the sequence
   */
  addLoop(loopId: string, position?: number): this {
    if (position === undefined) {
      this._loopSequence.push(loopId);
    } else {
      if (position < 0 || position > this._loopSequence.length) {
        throw new MusicEngineError(
          ErrorCode.INVALID_INPUT,
          `Invalid position ${position}`,
          400
        );
      }
      this._loopSequence.splice(position, 0, loopId);
    }
    return this;
  }

  /**
   * Add multiple loops to the sequence
   */
  addLoops(...loopIds: string[]): this {
    this._loopSequence.push(...loopIds);
    return this;
  }

  /**
   * Remove a loop from the sequence
   */
  removeLoop(position: number): this {
    if (position < 0 || position >= this._loopSequence.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }
    this._loopSequence.splice(position, 1);
    return this;
  }

  /**
   * Remove all occurrences of a loop ID
   */
  removeLoopById(loopId: string): this {
    this._loopSequence = this._loopSequence.filter(id => id !== loopId);
    return this;
  }

  /**
   * Replace a loop in the sequence
   */
  replaceLoop(position: number, newLoopId: string): this {
    if (position < 0 || position >= this._loopSequence.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }
    this._loopSequence[position] = newLoopId;
    return this;
  }

  /**
   * Clear the loop sequence
   */
  clearLoops(): this {
    this._loopSequence = [];
    return this;
  }

  /**
   * Repeat a loop multiple times in sequence
   */
  repeatLoop(loopId: string, times: number): this {
    if (times <= 0) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        'Repeat count must be positive',
        400
      );
    }
    for (let i = 0; i < times; i++) {
      this._loopSequence.push(loopId);
    }
    return this;
  }

  /**
   * Set metadata
   */
  setMetadata(key: string, value: any): this {
    this._metadata[key] = value;
    return this;
  }

  /**
   * Get the effective key (own key or inherited)
   */
  getEffectiveKey(parentKey?: Key): Key {
    return getEffectiveKey(this, undefined, parentKey ? { key: parentKey } : undefined);
  }

  /**
   * Get all chords from all loops in sequence
   */
  getChords(loops: Map<string, Loop>): string[] {
    const chords: string[] = [];
    for (const loopId of this._loopSequence) {
      const loop = loops.get(loopId);
      if (loop) {
        chords.push(...loop.getChords());
      }
    }
    return chords;
  }

  /**
   * Get total bar count
   */
  getBars(loops: Map<string, Loop>): number {
    let totalBars = 0;
    for (const loopId of this._loopSequence) {
      const loop = loops.get(loopId);
      if (loop) {
        totalBars += loop.getBars();
      }
    }
    return totalBars;
  }

  /**
   * Get total beat count
   */
  getBeats(loops: Map<string, Loop>, beatsPerBar: number = 4): number {
    let totalBeats = 0;
    for (const loopId of this._loopSequence) {
      const loop = loops.get(loopId);
      if (loop) {
        totalBeats += loop.getBeats(beatsPerBar);
      }
    }
    return totalBeats;
  }

  /**
   * Alias for getBeats for backward compatibility
   */
  getTotalBeats(loops: Map<string, Loop>, beatsPerBar: number = 4): number {
    return this.getBeats(loops, beatsPerBar);
  }

  /**
   * Get duration in seconds at a given tempo
   */
  getDuration(loops: Map<string, Loop>, bpm: number, beatsPerBar: number = 4): number {
    const totalBeats = this.getBeats(loops, beatsPerBar);
    const beatsPerSecond = bpm / 60;
    return totalBeats / beatsPerSecond;
  }

  /**
   * Get all unique chords used in the section
   */
  getUniqueChords(loops: Map<string, Loop>): string[] {
    const chordSet = new Set<string>();
    for (const loopId of this._loopSequence) {
      const loop = loops.get(loopId);
      if (loop) {
        loop.getUniqueChords().forEach(chord => chordSet.add(chord));
      }
    }
    return [...chordSet];
  }

  /**
   * Get a summary of loop usage
   */
  getLoopUsage(): Map<string, number> {
    const usage = new Map<string, number>();
    for (const loopId of this._loopSequence) {
      usage.set(loopId, (usage.get(loopId) || 0) + 1);
    }
    return usage;
  }

  /**
   * Check if section contains a specific chord
   */
  hasChord(loops: Map<string, Loop>, chord: string): boolean {
    for (const loopId of this._loopSequence) {
      const loop = loops.get(loopId);
      if (loop && loop.hasChord(chord)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get all unique loop IDs used
   */
  getUniqueLoopIds(): string[] {
    return [...new Set(this._loopSequence)];
  }

  /**
   * Check if section uses a specific loop
   */
  usesLoop(loopId: string): boolean {
    return this._loopSequence.includes(loopId);
  }

  /**
   * Validate the section
   */
  validate(availableLoops: Map<string, Loop>, _parentKey?: Key): void {
    // Check all loop references exist
    for (const loopId of this._loopSequence) {
      if (!availableLoops.has(loopId)) {
        throw notFoundError('Loop', loopId);
      }
    }

    // Additional validation would go here
  }

  /**
   * Clone the section with a new ID
   */
  clone(newName?: string): Section {
    return new Section({
      name: newName || `${this._name} (Copy)`,
      key: this._key ? { ...this._key } : undefined,
      loopSequence: [...this._loopSequence],
      metadata: { ...this._metadata },
    });
  }

  /**
   * Export to plain JSON
   */
  toJSON(): SectionData {
    return {
      id: this._id,
      name: this._name,
      key: this._key,
      loopSequence: [...this._loopSequence],
      metadata: { ...this._metadata },
    };
  }

  /**
   * Create from JSON
   */
  static fromJSON(data: SectionData): Section {
    return new Section(data);
  }
}