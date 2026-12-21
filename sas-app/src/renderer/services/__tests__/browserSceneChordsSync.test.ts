import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserAudioEngine } from '../browserAudioEngine';
import {
  extractSceneChordSymbols,
  syncActiveSceneChords,
  syncGeneratedContractChords,
} from '../browserSceneChordsSync';

describe('browserSceneChordsSync', () => {
  it('syncs active scene chordProgression into BrowserAudioEngine', () => {
    const engine = new BrowserAudioEngine(() => null);
    const scenes = [
      { id: 'scene-1', chordProgression: { chords: ['C:maj', 'A:min', 'F:maj', 'G:maj'] } },
      { id: 'scene-2', chordProgression: { chords: ['D:min', 'G:maj', 'C:maj', 'C:maj'] } },
    ];

    expect(extractSceneChordSymbols(scenes[0])).toEqual(['C:maj', 'A:min', 'F:maj', 'G:maj']);

    const synced = syncActiveSceneChords({
      audioEngine: engine,
      scenes,
      activeSceneId: 'scene-2',
    });
    expect(synced).toEqual(['D:min', 'G:maj', 'C:maj', 'C:maj']);
    expect(engine.setChordProgression(synced)).toEqual({ success: true, count: 4 });

    // Unknown activeSceneId falls back to first scene
    const fallback = syncActiveSceneChords({
      audioEngine: engine,
      scenes,
      activeSceneId: 'missing-scene',
    });
    expect(fallback).toEqual(['C:maj', 'A:min', 'F:maj', 'G:maj']);
  });

  it('syncs contractPrompt.generate chords on success and skips failures', () => {
    const engine = new BrowserAudioEngine(() => null);

    expect(
      syncGeneratedContractChords({
        audioEngine: engine,
        result: { success: false, chords: ['A:min'] },
      }),
    ).toBeNull();

    expect(
      syncGeneratedContractChords({
        audioEngine: engine,
        result: { success: true, chords: ['F:maj', 'G:maj', 'E:min', 'A:min'] },
      }),
    ).toEqual(['F:maj', 'G:maj', 'E:min', 'A:min']);
  });

  it('wires syncActiveSceneChords and syncGeneratedContractChords into browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain('syncActiveSceneChords(');
    expect(src).toContain('syncGeneratedContractChords({ audioEngine, result })');
  });
});
