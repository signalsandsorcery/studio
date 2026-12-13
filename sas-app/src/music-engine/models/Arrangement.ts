/**
 * Arrangement Model
 * Represents the sequence of sections that form the song structure
 */

import { Section } from './Section';
import { Loop } from './Loop';
import { Key } from '../song-schema';
import { MusicEngineError, ErrorCode } from '../errors';

export interface ArrangementItemData {
  sectionId: string;
  transpose?: number;
  metadata?: Record<string, any>;
}

export class ArrangementItem {
  private _sectionId: string;
  private _transpose: number;
  private _metadata: Record<string, any>;

  constructor(data: ArrangementItemData) {
    this._sectionId = data.sectionId;
    this._transpose = data.transpose || 0;
    this._metadata = data.metadata || {};
  }

  get sectionId(): string { return this._sectionId; }
  get transpose(): number { return this._transpose; }
  get metadata(): Record<string, any> { return { ...this._metadata }; }

  setSectionId(sectionId: string): this {
    this._sectionId = sectionId;
    return this;
  }

  setTranspose(semitones: number): this {
    this._transpose = semitones;
    return this;
  }

  setMetadata(key: string, value: any): this {
    this._metadata[key] = value;
    return this;
  }

  clone(): ArrangementItem {
    return new ArrangementItem({
      sectionId: this._sectionId,
      transpose: this._transpose,
      metadata: { ...this._metadata },
    });
  }

  toJSON(): ArrangementItemData {
    return {
      sectionId: this._sectionId,
      transpose: this._transpose,
      metadata: { ...this._metadata },
    };
  }
}

export class Arrangement {
  private _items: ArrangementItem[];
  private _metadata: Record<string, any>;

  constructor(items: ArrangementItemData[] = []) {
    this._items = items.map(item => new ArrangementItem(item));
    this._metadata = {};
  }

  // Get the arrangement sequence
  get items(): ArrangementItem[] {
    return this._items.map(item => item.clone());
  }

  get length(): number {
    return this._items.length;
  }

  /**
   * Set the entire arrangement
   */
  setArrangement(items: ArrangementItemData[]): this {
    this._items = items.map(item => new ArrangementItem(item));
    return this;
  }

  /**
   * Add a section to the arrangement
   */
  addSection(sectionId: string, position?: number, transpose: number = 0): this {
    const item = new ArrangementItem({ sectionId, transpose });

    if (position === undefined) {
      this._items.push(item);
    } else {
      if (position < 0 || position > this._items.length) {
        throw new MusicEngineError(
          ErrorCode.INVALID_INPUT,
          `Invalid position ${position}`,
          400
        );
      }
      this._items.splice(position, 0, item);
    }
    return this;
  }

  /**
   * Add multiple sections
   */
  addSections(...sectionIds: string[]): this {
    for (const sectionId of sectionIds) {
      this.addSection(sectionId);
    }
    return this;
  }

  /**
   * Remove a section from the arrangement
   */
  removeSection(position: number): this {
    if (position < 0 || position >= this._items.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }
    this._items.splice(position, 1);
    return this;
  }

  /**
   * Remove all occurrences of a section ID
   */
  removeSectionById(sectionId: string): this {
    this._items = this._items.filter(item => item.sectionId !== sectionId);
    return this;
  }

  /**
   * Replace a section in the arrangement
   */
  replaceSection(position: number, sectionId: string, transpose: number = 0): this {
    if (position < 0 || position >= this._items.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }
    this._items[position] = new ArrangementItem({ sectionId, transpose });
    return this;
  }

  /**
   * Move a section from one position to another
   */
  moveSection(fromPosition: number, toPosition: number): this {
    if (fromPosition < 0 || fromPosition >= this._items.length ||
        toPosition < 0 || toPosition >= this._items.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        'Invalid position',
        400
      );
    }

    const [item] = this._items.splice(fromPosition, 1);
    this._items.splice(toPosition, 0, item);
    return this;
  }

  /**
   * Duplicate a section at position
   */
  duplicateSection(position: number): this {
    if (position < 0 || position >= this._items.length) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        `Invalid position ${position}`,
        400
      );
    }
    const item = this._items[position].clone();
    this._items.splice(position + 1, 0, item);
    return this;
  }

  /**
   * Repeat a section multiple times
   */
  repeatSection(sectionId: string, times: number, transpose: number = 0): this {
    if (times <= 0) {
      throw new MusicEngineError(
        ErrorCode.INVALID_INPUT,
        'Repeat count must be positive',
        400
      );
    }
    for (let i = 0; i < times; i++) {
      this.addSection(sectionId, undefined, transpose);
    }
    return this;
  }

  /**
   * Clear the arrangement
   */
  clear(): this {
    this._items = [];
    return this;
  }

  /**
   * Get all unique section IDs used
   */
  getUniqueSectionIds(): string[] {
    return [...new Set(this._items.map(item => item.sectionId))];
  }

  /**
   * Check if arrangement uses a specific section
   */
  usesSection(sectionId: string): boolean {
    return this._items.some(item => item.sectionId === sectionId);
  }

  /**
   * Count occurrences of a section
   */
  countSection(sectionId: string): number {
    return this._items.filter(item => item.sectionId === sectionId).length;
  }

  /**
   * Set metadata
   */
  setMetadata(key: string, value: any): this {
    this._metadata[key] = value;
    return this;
  }

  /**
   * Get all chords from all sections in sequence
   */
  getChords(sections: Map<string, Section>, loops: Map<string, Loop>): string[] {
    const chords: string[] = [];
    for (const item of this._items) {
      const section = sections.get(item.sectionId);
      if (section) {
        chords.push(...section.getChords(loops));
      }
    }
    return chords;
  }

  /**
   * Get total bar count
   */
  getBars(sections: Map<string, Section>, loops: Map<string, Loop>): number {
    let totalBars = 0;
    for (const item of this._items) {
      const section = sections.get(item.sectionId);
      if (section) {
        totalBars += section.getBars(loops);
      }
    }
    return totalBars;
  }

  /**
   * Get total beat count
   */
  getBeats(sections: Map<string, Section>, loops: Map<string, Loop>, beatsPerBar: number = 4): number {
    let totalBeats = 0;
    for (const item of this._items) {
      const section = sections.get(item.sectionId);
      if (section) {
        totalBeats += section.getBeats(loops, beatsPerBar);
      }
    }
    return totalBeats;
  }

  /**
   * Get duration in seconds at a given tempo
   */
  getDuration(sections: Map<string, Section>, loops: Map<string, Loop>, bpm: number, beatsPerBar: number = 4): number {
    const totalBeats = this.getBeats(sections, loops, beatsPerBar);
    const beatsPerSecond = bpm / 60;
    return totalBeats / beatsPerSecond;
  }

  /**
   * Get all unique chords used in the arrangement
   */
  getUniqueChords(sections: Map<string, Section>, loops: Map<string, Loop>): string[] {
    const chordSet = new Set<string>();
    for (const item of this._items) {
      const section = sections.get(item.sectionId);
      if (section) {
        section.getUniqueChords(loops).forEach(chord => chordSet.add(chord));
      }
    }
    return [...chordSet];
  }

  /**
   * Get a summary of section usage
   */
  getSectionUsage(): Map<string, number> {
    const usage = new Map<string, number>();
    for (const item of this._items) {
      usage.set(item.sectionId, (usage.get(item.sectionId) || 0) + 1);
    }
    return usage;
  }

  /**
   * Check if arrangement contains a specific chord
   */
  hasChord(sections: Map<string, Section>, loops: Map<string, Loop>, chord: string): boolean {
    for (const item of this._items) {
      const section = sections.get(item.sectionId);
      if (section && section.hasChord(loops, chord)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get all keys used in the arrangement (from sections)
   */
  getKeys(sections: Map<string, Section>, songKey: Key): Key[] {
    const keys: Key[] = [];
    const keyStrings = new Set<string>();

    for (const item of this._items) {
      const section = sections.get(item.sectionId);
      if (section) {
        const effectiveKey = section.getEffectiveKey(songKey);
        const keyString = `${effectiveKey.tonic}:${effectiveKey.mode}`;
        if (!keyStrings.has(keyString)) {
          keyStrings.add(keyString);
          keys.push(effectiveKey);
        }
      }
    }
    return keys;
  }

  /**
   * Validate the arrangement
   */
  validate(availableSections: Map<string, Section>): void {
    for (const item of this._items) {
      if (!availableSections.has(item.sectionId)) {
        throw new MusicEngineError(
          ErrorCode.SECTION_NOT_FOUND,
          `Section '${item.sectionId}' not found`,
          404
        );
      }
    }
  }

  /**
   * Clone the arrangement
   */
  clone(): Arrangement {
    const arrangement = new Arrangement(this._items.map(item => item.toJSON()));
    arrangement._metadata = { ...this._metadata };
    return arrangement;
  }

  /**
   * Export to plain JSON
   */
  toJSON(): ArrangementItemData[] {
    return this._items.map(item => item.toJSON());
  }

  /**
   * Create from JSON
   */
  static fromJSON(data: ArrangementItemData[]): Arrangement {
    return new Arrangement(data);
  }
}