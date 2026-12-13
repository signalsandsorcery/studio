/**
 * Loop Model
 * Represents a reusable chord progression unit
 */

import { v4 as uuidv4 } from 'uuid';
import { Key } from '../song-schema';
import {
  validateLoop,
  validateChordFormat,
  validateChordCount,
  validateChordsInKey,
} from '../validation';
import { MusicEngineError, ErrorCode } from '../errors';

export interface LoopData {
  id: string;
  name: string;
  bars: number;
  key?: Key;
  chordsPerBeat: string[];
  metadata?: Record<string, any>;
}

export class Loop {
  private _id: string;
  private _name: string;
  private _bars: number;
  private _key?: Key;
  private _chordsPerBeat: string[];
  private _metadata: Record<string, any>;

  constructor(data: Partial<LoopData> = {}) {
    this._id = data.id || uuidv4();
    this._name = data.name || 'New Loop';
    this._bars = data.bars || 1;
    this._key = data.key;
    this._chordsPerBeat = data.chordsPerBeat || [];
    this._metadata = data.metadata || {};
  }

  // Getters
  get id(): string { return this._id; }
  get name(): string { return this._name; }
  get bars(): number { return this._bars; }
  get key(): Key | undefined { return this._key; }
  get chordsPerBeat(): string[] { return [...this._chordsPerBeat]; }
  get metadata(): Record<string, any> { return { ...this._metadata }; }

  // Setters with validation
  setName(name: string): this {
    if (!name || name.trim() === '') {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        'Loop name cannot be empty',
        400
      );
    }
    this._name = name;
    return this;
  }

  setBars(bars: number): this {
    if (bars <= 0 || !Number.isInteger(bars)) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        'Bars must be a positive integer',
        400
      );
    }
    this._bars = bars;
    this.validateChordCount();
    return this;
  }

  setKey(key: Key | undefined): this {
    this._key = key;
    if (key && this._chordsPerBeat.length > 0) {
      this.validateChordsInKey();
    }
    return this;
  }

  /**
   * Set all chords at once
   */
  setChords(chords: string[]): this {
    // Validate format
    for (const chord of chords) {
      validateChordFormat(chord);
    }

    this._chordsPerBeat = [...chords];
    this.validateChordCount();

    if (this._key) {
      this.validateChordsInKey();
    }

    return this;
  }

  /**
   * Add a single chord at a specific position
   */
  addChord(chord: string, position?: number): this {
    validateChordFormat(chord);

    if (position === undefined) {
      this._chordsPerBeat.push(chord);
    } else {
      if (position < 0 || position > this._chordsPerBeat.length) {
        throw new MusicEngineError(
          ErrorCode.INVALID_INPUT,
          `Invalid position ${position}`,
          400
        );
      }
      this._chordsPerBeat.splice(position, 0, chord);
    }

    this.validateChordCount();
    if (this._key) {
      this.validateChordsInKey();
    }

    return this;
  }

  /**
   * Remove a chord at a specific position
   */
  removeChord(position: number): this {
    if (position < 0 || position >= this._chordsPerBeat.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }

    this._chordsPerBeat.splice(position, 1);
    this.validateChordCount();

    return this;
  }

  /**
   * Update a chord at a specific position
   */
  updateChord(position: number, chord: string): this {
    if (position < 0 || position >= this._chordsPerBeat.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }

    validateChordFormat(chord);
    this._chordsPerBeat[position] = chord;

    if (this._key) {
      this.validateChordsInKey();
    }

    return this;
  }

  /**
   * Clear all chords
   */
  clearChords(): this {
    this._chordsPerBeat = [];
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
   * Get all chords (same as chordsPerBeat for a loop)
   */
  getChords(): string[] {
    return [...this._chordsPerBeat];
  }

  /**
   * Get bar count
   */
  getBars(): number {
    return this._bars;
  }

  /**
   * Get total beat count
   */
  getBeats(beatsPerBar: number = 4): number {
    return this._bars * beatsPerBar;
  }

  /**
   * Alias for getBeats for backward compatibility
   */
  getTotalBeats(beatsPerBar: number = 4): number {
    return this.getBeats(beatsPerBar);
  }

  /**
   * Get duration in seconds at a given tempo
   */
  getDuration(bpm: number, beatsPerBar: number = 4): number {
    const totalBeats = this.getBeats(beatsPerBar);
    const beatsPerSecond = bpm / 60;
    return totalBeats / beatsPerSecond;
  }

  /**
   * Get the number of unique chords used
   */
  getUniqueChords(): string[] {
    return [...new Set(this._chordsPerBeat)];
  }

  /**
   * Check if loop contains a specific chord
   */
  hasChord(chord: string): boolean {
    return this._chordsPerBeat.includes(chord);
  }

  /**
   * Validate the loop against a parent key
   */
  validate(parentKey?: Key, beatsPerBar: number = 4): void {
    validateLoop(this.toJSON(), parentKey, beatsPerBar);
  }

  /**
   * Private validation helpers
   */
  private validateChordCount(beatsPerBar: number = 4): void {
    if (this._chordsPerBeat.length > 0) {
      validateChordCount(this._chordsPerBeat, this._bars, beatsPerBar);
    }
  }

  private validateChordsInKey(): void {
    if (this._key && this._chordsPerBeat.length > 0) {
      validateChordsInKey(this._chordsPerBeat, this._key, undefined, `loop '${this._name}'`);
    }
  }

  /**
   * Clone the loop with a new ID
   */
  clone(newName?: string): Loop {
    return new Loop({
      name: newName || `${this._name} (Copy)`,
      bars: this._bars,
      key: this._key ? { ...this._key } : undefined,
      chordsPerBeat: [...this._chordsPerBeat],
      metadata: { ...this._metadata },
    });
  }

  /**
   * Export to plain JSON
   */
  toJSON(): LoopData {
    return {
      id: this._id,
      name: this._name,
      bars: this._bars,
      key: this._key,
      chordsPerBeat: [...this._chordsPerBeat],
      metadata: { ...this._metadata },
    };
  }

  /**
   * Create from JSON
   */
  static fromJSON(data: LoopData): Loop {
    return new Loop(data);
  }
}