/** Tempo labels on a loop's path (folder + Splice-style filename tokens). */
import { describe, it, expect } from '@jest/globals';
import { parseFolderBpm, parseFilenameBpm, parseLabeledBpm } from '../loop-bpm-label';

describe('parseFolderBpm', () => {
  it('reads a bare integer parent folder (the distributed library)', () => {
    expect(parseFolderBpm('/Volumes/SAS Sample Library/124/loop.wav')).toBe(124);
  });
  it('reads a Splice-style "110bpm" parent folder', () => {
    expect(parseFolderBpm('/Users/x/Splice/sounds/packs/P/Loops/110bpm/DSC_UTI_110_drum_loop.wav')).toBe(110);
    expect(parseFolderBpm('/x/140 BPM/y.wav')).toBe(140);
  });
  it('ignores non-tempo parents', () => {
    expect(parseFolderBpm('/x/2024/take.wav')).toBeNull();
    expect(parseFolderBpm('/x/drums/kick.wav')).toBeNull();
    expect(parseFolderBpm('/x/30/kick.wav')).toBeNull();
    expect(parseFolderBpm(null)).toBeNull();
  });
});

describe('parseFilenameBpm', () => {
  it('reads the single bare tempo token in real Splice names', () => {
    expect(parseFilenameBpm('JRICK_150_drum_loop_lean_and_bop_percussion.wav')).toBe(150);
    expect(parseFilenameBpm('PE_140_Loop_11_Snare_2.wav')).toBe(140);
    expect(parseFilenameBpm('xpfp_drum_100_entrol_perc.wav')).toBe(100);
    expect(parseFilenameBpm('fgdk_drum_loop_pots_percussion_120.wav')).toBe(120);
    expect(parseFilenameBpm('FL_AS_KIT01_150_Snap.wav')).toBe(150);
    expect(parseFilenameBpm('BB3_90_drum_break_chewtoy.wav')).toBe(90);
    expect(parseFilenameBpm('Drum Loop 128 Am.wav')).toBe(128);
  });
  it('prefers an explicit NNNbpm token', () => {
    expect(parseFilenameBpm('FL_AS_KIT01_150BPM_F#_loop.wav')).toBe(150);
    expect(parseFilenameBpm('loop_120_at_90bpm.wav')).toBe(90);
  });
  it('rejects ambiguous, out-of-range, or missing tokens', () => {
    expect(parseFilenameBpm('loop_90_120.wav')).toBeNull(); // two candidates
    expect(parseFilenameBpm('808_kick.wav')).toBeNull(); // 808 out of range
    expect(parseFilenameBpm('kick_heavy.wav')).toBeNull();
    expect(parseFilenameBpm('take_2024_01.wav')).toBeNull();
    expect(parseFilenameBpm('SKU#366_-_SM101_-_loop.wav')).toBeNull();
  });
  it('is not fooled by the extension', () => {
    expect(parseFilenameBpm('loop_128.aiff')).toBe(128);
  });
});

describe('parseLabeledBpm', () => {
  it('folder label wins over a filename token', () => {
    expect(parseLabeledBpm('/lib/124/loop_120.wav')).toBe(124);
  });
  it('falls through to the filename, then null', () => {
    expect(parseLabeledBpm('/lib/drums/loop_120.wav')).toBe(120);
    expect(parseLabeledBpm('/lib/drums/loop.wav')).toBeNull();
  });
});
