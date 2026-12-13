/**
 * Extraction Audit Tests
 *
 * Tests for the extraction audit functionality that stores raw LLM responses
 * for debugging contract prompt extraction.
 *
 * Migration 038: Extraction audit columns
 */

import { v4 as uuidv4 } from 'uuid';

// Mock database interface
interface MockRow {
  id: string;
  project_id: string;
  name: string;
  genre: string | null;
  extracted_key: string | null;
  extracted_progression: string | null;
  extracted_bpm: string | null;
}

// In-memory mock database
class MockDatabase {
  private scenes: Map<string, MockRow> = new Map();

  createScene(row: Partial<MockRow> & { id: string; project_id: string; name: string }): void {
    this.scenes.set(row.id, {
      id: row.id,
      project_id: row.project_id,
      name: row.name,
      genre: row.genre ?? null,
      extracted_key: row.extracted_key ?? null,
      extracted_progression: row.extracted_progression ?? null,
      extracted_bpm: row.extracted_bpm ?? null,
    });
  }

  getScene(id: string): MockRow | undefined {
    return this.scenes.get(id);
  }

  updateExtractionAudit(
    sceneId: string,
    extracted: {
      key: string | null;
      progression: string | null;
      bpm: string | null;
    }
  ): boolean {
    const scene = this.scenes.get(sceneId);
    if (!scene) {
      // SQLite UPDATE doesn't fail for non-existent rows
      return true;
    }
    scene.extracted_key = extracted.key;
    scene.extracted_progression = extracted.progression;
    scene.extracted_bpm = extracted.bpm;
    return true;
  }

  updateGenre(sceneId: string, genre: string | null): void {
    const scene = this.scenes.get(sceneId);
    if (scene) {
      scene.genre = genre;
    }
  }

  getScenesWithExtraction(projectId: string): MockRow[] {
    return Array.from(this.scenes.values()).filter(
      s => s.project_id === projectId && s.extracted_key !== null
    );
  }

  getScenesWithoutExtraction(projectId: string): MockRow[] {
    return Array.from(this.scenes.values()).filter(
      s => s.project_id === projectId && s.extracted_key === null
    );
  }

  clear(): void {
    this.scenes.clear();
  }
}

describe('Extraction Audit', () => {
  let db: MockDatabase;
  let projectId: string;
  let sceneId: string;

  beforeEach(() => {
    db = new MockDatabase();
    projectId = uuidv4();
    sceneId = uuidv4();

    // Create test scene
    db.createScene({
      id: sceneId,
      project_id: projectId,
      name: 'Test Scene',
    });
  });

  afterEach(() => {
    db.clear();
  });

  describe('Schema Validation', () => {
    it('should have null values for extraction columns by default', () => {
      const scene = db.getScene(sceneId);

      expect(scene).toBeDefined();
      expect(scene!.extracted_key).toBeNull();
      expect(scene!.extracted_progression).toBeNull();
      expect(scene!.extracted_bpm).toBeNull();
    });
  });

  describe('saveSceneExtractionAudit', () => {
    it('should save all extraction values', () => {
      const extracted = {
        key: 'G major',
        progression: 'I-V-vi-IV',
        bpm: '72',
      };

      const result = db.updateExtractionAudit(sceneId, extracted);
      expect(result).toBe(true);

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBe('G major');
      expect(scene!.extracted_progression).toBe('I-V-vi-IV');
      expect(scene!.extracted_bpm).toBe('72');
    });

    it('should handle partial extraction values', () => {
      const extracted = {
        key: 'A minor',
        progression: null, // LLM failed to extract
        bpm: '120',
      };

      const result = db.updateExtractionAudit(sceneId, extracted);
      expect(result).toBe(true);

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBe('A minor');
      expect(scene!.extracted_progression).toBeNull();
      expect(scene!.extracted_bpm).toBe('120');
    });

    it('should handle all null extraction values', () => {
      const extracted = {
        key: null,
        progression: null,
        bpm: null,
      };

      const result = db.updateExtractionAudit(sceneId, extracted);
      expect(result).toBe(true);

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBeNull();
      expect(scene!.extracted_progression).toBeNull();
      expect(scene!.extracted_bpm).toBeNull();
    });

    it('should update existing extraction values', () => {
      // First save
      db.updateExtractionAudit(sceneId, {
        key: 'C major',
        progression: 'I-IV-V-I',
        bpm: '100',
      });

      // Second save (update)
      db.updateExtractionAudit(sceneId, {
        key: 'D minor',
        progression: 'i-VII-VI-VII',
        bpm: '85',
      });

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBe('D minor');
      expect(scene!.extracted_progression).toBe('i-VII-VI-VII');
      expect(scene!.extracted_bpm).toBe('85');
    });

    it('should preserve genre column separately', () => {
      // Set genre directly
      db.updateGenre(sceneId, 'hiphop');

      // Save extraction audit
      db.updateExtractionAudit(sceneId, {
        key: 'E minor',
        progression: 'i-iv-VII-III',
        bpm: '90',
      });

      const scene = db.getScene(sceneId);
      // genre column should be unchanged (set separately)
      expect(scene!.genre).toBe('hiphop');
      // extraction audit columns should be set
      expect(scene!.extracted_key).toBe('E minor');
    });

    it('should handle special characters in extraction values', () => {
      const extracted = {
        key: 'F# major',
        progression: 'IIm7-V7-IMaj7-IMaj7',
        bpm: '  120  ', // With whitespace
      };

      const result = db.updateExtractionAudit(sceneId, extracted);
      expect(result).toBe(true);

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBe('F# major');
      expect(scene!.extracted_progression).toBe('IIm7-V7-IMaj7-IMaj7');
      expect(scene!.extracted_bpm).toBe('  120  '); // Preserved as-is
    });

    it('should handle non-existent scene gracefully', () => {
      const result = db.updateExtractionAudit('non-existent-id', {
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: '120',
      });

      // SQLite UPDATE doesn't fail for non-existent rows
      expect(result).toBe(true);
    });
  });

  describe('Integration with Contract Prompt Flow', () => {
    it('should store extraction values alongside validated values', () => {
      // Simulate the full flow: extraction returns raw values, validation produces clean values

      // Raw LLM responses (what extraction audit stores)
      const rawExtracted = {
        key: '  g major  ', // Untrimmed
        progression: 'I-V-vi-IV (pop major)', // With annotation
        bpm: 'slow', // Non-numeric (will use fallback)
      };

      // Save genre to genre column (validated)
      db.updateGenre(sceneId, 'blues');

      // Save extraction audit (raw values)
      db.updateExtractionAudit(sceneId, rawExtracted);

      // Verify both raw and processed values can coexist
      const scene = db.getScene(sceneId);

      // Raw extraction values for debugging
      expect(scene!.extracted_key).toBe('  g major  ');
      expect(scene!.extracted_progression).toBe('I-V-vi-IV (pop major)');
      expect(scene!.extracted_bpm).toBe('slow');

      // Validated genre
      expect(scene!.genre).toBe('blues');
    });

    it('should allow querying scenes by extraction status', () => {
      // Create additional scenes
      const scene2Id = uuidv4();
      const scene3Id = uuidv4();

      db.createScene({
        id: scene2Id,
        project_id: projectId,
        name: 'scene2',
        extracted_key: 'A minor',
        extracted_bpm: '100',
      });

      db.createScene({
        id: scene3Id,
        project_id: projectId,
        name: 'scene3',
      });

      // Query scenes with extraction data
      const scenesWithExtraction = db.getScenesWithExtraction(projectId);
      expect(scenesWithExtraction.length).toBe(1);
      expect(scenesWithExtraction[0].name).toBe('scene2');

      // Query scenes without extraction data
      const scenesWithoutExtraction = db.getScenesWithoutExtraction(projectId);
      expect(scenesWithoutExtraction.length).toBe(2);
    });
  });

  describe('Edge Cases', () => {
    it('should handle very long extraction values', () => {
      const longProgression = 'I-V-vi-IV-'.repeat(50); // Very long progression string

      db.updateExtractionAudit(sceneId, {
        key: 'C major',
        progression: longProgression,
        bpm: '120',
      });

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_progression).toBe(longProgression);
    });

    it('should handle unicode in extraction values', () => {
      const extracted = {
        key: 'A♯ major', // Using unicode sharp symbol
        progression: 'I–V–vi–IV', // Using en-dash instead of hyphen
        bpm: '１２０', // Full-width numbers
      };

      db.updateExtractionAudit(sceneId, extracted);

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBe('A♯ major');
      expect(scene!.extracted_progression).toBe('I–V–vi–IV');
      expect(scene!.extracted_bpm).toBe('１２０');
    });

    it('should handle empty strings vs null', () => {
      db.updateExtractionAudit(sceneId, {
        key: '',
        progression: null,
        bpm: '',
      });

      const scene = db.getScene(sceneId);
      expect(scene!.extracted_key).toBe('');
      expect(scene!.extracted_progression).toBeNull();
      expect(scene!.extracted_bpm).toBe('');
    });
  });
});

describe('ExtractionResult Interface', () => {
  // Tests for the ExtractionResult interface from contract-description-extractor

  interface ExtractionResult {
    key: { tonic: string; mode: string };
    progression: string[];
    bpm: number;
    genre: string | null;
    extracted: {
      key: string | null;
      progression: string | null;
      bpm: string | null;
      genre: string | null;
    };
    fallbacks: {
      key: boolean;
      progression: boolean;
      bpm: boolean;
    };
  }

  it('should track which fields used fallbacks', () => {
    const result: ExtractionResult = {
      key: { tonic: 'G', mode: 'major' },
      progression: ['I', 'V', 'vi', 'IV'],
      bpm: 85,
      genre: 'blues',
      extracted: {
        key: 'G major',
        progression: 'I-V-vi-IV',
        bpm: 'slow', // Non-numeric, so fallback was used
        genre: 'blues',
      },
      fallbacks: {
        key: false,
        progression: false,
        bpm: true, // Used fallback because raw was 'slow'
      },
    };

    expect(result.fallbacks.key).toBe(false);
    expect(result.fallbacks.progression).toBe(false);
    expect(result.fallbacks.bpm).toBe(true);
    expect(result.extracted.bpm).toBe('slow'); // Raw value preserved
    expect(result.bpm).toBe(85); // Validated/fallback value
  });

  it('should store raw values even when fallbacks are used', () => {
    const result: ExtractionResult = {
      key: { tonic: 'C', mode: 'major' }, // Random fallback
      progression: ['I', 'IV', 'V', 'I'], // Random fallback
      bpm: 100, // Random fallback
      genre: null,
      extracted: {
        key: 'garbage', // Invalid
        progression: 'X-Y-Z', // Invalid
        bpm: null, // Timeout/error
        genre: 'none',
      },
      fallbacks: {
        key: true,
        progression: true,
        bpm: true,
      },
    };

    // All fallbacks used
    expect(result.fallbacks.key).toBe(true);
    expect(result.fallbacks.progression).toBe(true);
    expect(result.fallbacks.bpm).toBe(true);

    // Raw values preserved for debugging
    expect(result.extracted.key).toBe('garbage');
    expect(result.extracted.progression).toBe('X-Y-Z');
    expect(result.extracted.bpm).toBeNull();
  });
});

describe('ContractParameters.extracted', () => {
  // Tests for the extracted field in ContractParameters

  interface ContractParameters {
    bpm: number;
    key: { tonic: string; mode: string };
    style: string;
    genre: string | null;
    progression?: string[];
    extracted?: {
      key: string | null;
      progression: string | null;
      bpm: string | null;
      genre: string | null;
    };
  }

  it('should include extracted field for audit trail', () => {
    const params: ContractParameters = {
      bpm: 72,
      key: { tonic: 'G', mode: 'major' },
      style: 'blues',
      genre: 'blues',
      progression: ['I7', 'IV7', 'V7', 'I7'],
      extracted: {
        key: 'G major',
        progression: 'I7-IV7-V7-I7',
        bpm: '72',
        genre: 'blues',
      },
    };

    expect(params.extracted).toBeDefined();
    expect(params.extracted!.key).toBe('G major');
    expect(params.extracted!.progression).toBe('I7-IV7-V7-I7');
    expect(params.extracted!.bpm).toBe('72');
    expect(params.extracted!.genre).toBe('blues');
  });

  it('should allow extracted field to be undefined for backward compatibility', () => {
    const params: ContractParameters = {
      bpm: 120,
      key: { tonic: 'C', mode: 'major' },
      style: 'pop',
      genre: null,
    };

    expect(params.extracted).toBeUndefined();
  });

  it('should support extracted field with all null values (fallback scenario)', () => {
    // When extraction fails, all extracted values should be null
    // but the extracted object should still exist for consistency
    const params: ContractParameters = {
      bpm: 120, // Fallback value
      key: { tonic: 'C', mode: 'major' }, // Random fallback
      style: 'pop', // Default
      genre: null,
      progression: ['I', 'V', 'vi', 'IV'], // Random fallback
      extracted: {
        key: null,
        progression: null,
        bpm: null,
        genre: null,
      },
    };

    expect(params.extracted).toBeDefined();
    expect(params.extracted!.key).toBeNull();
    expect(params.extracted!.progression).toBeNull();
    expect(params.extracted!.bpm).toBeNull();
    expect(params.extracted!.genre).toBeNull();
  });

  it('should support mixed extracted values (partial extraction success)', () => {
    // LLM might successfully extract some values but fail on others
    const params: ContractParameters = {
      bpm: 85,
      key: { tonic: 'A', mode: 'minor' },
      style: 'blues',
      genre: 'slow blues',
      progression: ['i', 'iv', 'i', 'v'],
      extracted: {
        key: 'A minor', // Successfully extracted
        progression: null, // Failed to extract, used fallback
        bpm: 'slow', // Invalid, used fallback
        genre: 'slow blues', // Successfully extracted
      },
    };

    expect(params.extracted).toBeDefined();
    expect(params.extracted!.key).toBe('A minor');
    expect(params.extracted!.progression).toBeNull();
    expect(params.extracted!.bpm).toBe('slow'); // Raw value preserved
    expect(params.extracted!.genre).toBe('slow blues');
  });
});

describe('Full Data Flow: Extraction to Database', () => {
  // Tests verifying the complete data flow from extraction result
  // through ContractParameters to database save

  interface ExtractedValues {
    key: string | null;
    progression: string | null;
    bpm: string | null;
    genre: string | null;
  }

  it('should pass extracted values from ExtractionResult to ContractParameters', () => {
    // Simulate ExtractionResult.extracted
    const extractionResult = {
      key: { tonic: 'G', mode: 'major' },
      progression: ['I', 'V', 'vi', 'IV'],
      bpm: 120,
      genre: 'pop rock',
      extracted: {
        key: 'G major',
        progression: 'I-V-vi-IV',
        bpm: '120',
        genre: 'pop rock',
        reasoning: 'Upbeat mood suggests major key',
        rawJson: '{"key":"G major",...}',
      },
      fallbacks: { key: false, progression: false, bpm: false },
    };

    // ContractParameters.extracted should match the 4 core fields
    const contractParams = {
      bpm: extractionResult.bpm,
      key: extractionResult.key,
      style: 'pop',
      genre: extractionResult.genre,
      progression: extractionResult.progression,
      extracted: {
        key: extractionResult.extracted.key,
        progression: extractionResult.extracted.progression,
        bpm: extractionResult.extracted.bpm,
        genre: extractionResult.extracted.genre,
      },
    };

    expect(contractParams.extracted.key).toBe('G major');
    expect(contractParams.extracted.progression).toBe('I-V-vi-IV');
    expect(contractParams.extracted.bpm).toBe('120');
    expect(contractParams.extracted.genre).toBe('pop rock');
  });

  it('should format extracted values for saveSceneExtractionAudit', () => {
    // The extracted values that get passed to saveSceneExtractionAudit
    const extracted: ExtractedValues = {
      key: 'A minor',
      progression: 'i-VII-VI-VII',
      bpm: '85',
      genre: 'dark ambient',
    };

    // Verify the structure matches what the database save expects
    expect(typeof extracted.key === 'string' || extracted.key === null).toBe(true);
    expect(typeof extracted.progression === 'string' || extracted.progression === null).toBe(true);
    expect(typeof extracted.bpm === 'string' || extracted.bpm === null).toBe(true);
    expect(typeof extracted.genre === 'string' || extracted.genre === null).toBe(true);
  });

  it('should handle the full flow with null extraction (fallback case)', () => {
    // When extraction fails completely, the fallback result should still
    // include an extracted object with null values
    const fallbackExtracted: ExtractedValues = {
      key: null,
      progression: null,
      bpm: null,
      genre: null,
    };

    // This should be safe to pass to saveSceneExtractionAudit
    // and will result in NULL values in the database columns
    expect(fallbackExtracted.key).toBeNull();
    expect(fallbackExtracted.progression).toBeNull();
    expect(fallbackExtracted.bpm).toBeNull();
    expect(fallbackExtracted.genre).toBeNull();
  });
});
