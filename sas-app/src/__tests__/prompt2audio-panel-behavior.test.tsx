import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginHost } from '@signalsandsorcery/plugin-sdk';
import { Prompt2AudioPanel } from '../../../sas-prompt2audio-plugin/Prompt2AudioPanel';

function makeMockHost() {
  const tracks: Array<{ id: string; dbId: string; name: string; contentType: string }> = [];
  const data = new Map<string, unknown>();
  const host = {
    adoptSceneTracks: jest.fn(async () => undefined),
    getPluginTracks: jest.fn(async () => tracks),
    getAllSceneData: jest.fn(async () => Object.fromEntries(data)),
    getTrackInfo: jest.fn(async (id: string) => {
      const t = tracks.find((row) => row.id === id) ?? { id, dbId: 'db1', name: 't', contentType: 'audio' };
      return { ...t, muted: false, soloed: false, volume: 0.85, pan: 0, plugins: [], hasMidi: false };
    }),
    setSceneData: jest.fn(async (_sceneId: string, k: string, v: unknown) => { data.set(k, v); }),
    deleteSceneData: jest.fn(async (_sceneId: string, k: string) => { data.delete(k); }),
    generateAudioTexture: jest.fn(async (req: { generation?: string }) => ({
      filePath: 'browser-audio://opfs/' + 'a'.repeat(64),
      durationSeconds: req.generation === 'clip' ? 30 : 92,
      cuePoints: null,
      generation: req.generation ?? 'song',
      model: req.generation === 'clip' ? 'lyria-3' : 'lyria-4',
      songPlan: req.generation === 'clip' ? null : '[0:00 - 0:20] Intro\n[0:20 - 1:32] Main',
    })),
    createTrack: jest.fn(async (opts: { name: string; contentType: string }) => {
      const h = { id: 't1', dbId: 'db1', name: opts.name, contentType: opts.contentType };
      tracks.push(h);
      return h;
    }),
    writeAudioClip: jest.fn(async () => undefined),
    deleteTrack: jest.fn(async () => undefined),
    setTrackMute: jest.fn(async () => undefined),
    setTrackSolo: jest.fn(async () => undefined),
    setTrackVolume: jest.fn(async () => undefined),
    setTrackPan: jest.fn(async () => undefined),
    onAnySoloChange: jest.fn(() => () => undefined),
    onTrackStateChange: jest.fn(() => () => undefined),
    isAnySoloActive: jest.fn(async () => false),
    getTrackExternalFx: jest.fn(async () => []),
  } as unknown as PluginHost;
  return host;
}

describe('Prompt2AudioPanel', () => {
  it('generates a Lyria 4 song by default, leaves track unmuted, and shows song plan', async () => {
    const host = makeMockHost();
    render(
      <Prompt2AudioPanel
        host={host}
        activeSceneId="scene-1"
        isAuthenticated
        isConnected
        isExpanded
        sceneContext={{
          hasContract: false,
          contractPrompt: null,
          genre: null,
          key: { tonic: 'A', mode: 'minor' },
          chords: [],
          bpm: 128,
          bars: 8,
          hasTracks: false,
          isBulkGenerating: false,
        }}
      />,
    );

    fireEvent.change(screen.getByTestId('prompt2audio-prompt'), { target: { value: 'dark analog house groove' } });
    fireEvent.click(screen.getByTestId('prompt2audio-generate'));

    await waitFor(() => {
      expect(host.generateAudioTexture).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'dark analog house groove', generation: 'song', instrumental: true }),
        expect.any(Object),
      );
      expect(host.createTrack).toHaveBeenCalledWith(expect.objectContaining({ name: expect.any(String) }));
      expect(host.writeAudioClip).toHaveBeenCalledWith('t1', expect.stringContaining('browser-audio://'));
      expect(screen.getByTestId('prompt2audio-plan-db1').textContent).toContain('Intro');
    });
    expect(host.setTrackMute).not.toHaveBeenCalledWith('t1', true);
  });

  it('switches to Quick Clip (30s) mode and sends generation: clip', async () => {
    const host = makeMockHost();
    render(
      <Prompt2AudioPanel
        host={host}
        activeSceneId="scene-1"
        isAuthenticated
        isConnected
        isExpanded
      />,
    );

    fireEvent.click(screen.getByTestId('prompt2audio-mode-clip'));
    fireEvent.change(screen.getByTestId('prompt2audio-prompt'), { target: { value: 'warm rain texture' } });
    fireEvent.click(screen.getByTestId('prompt2audio-generate'));

    await waitFor(() => {
      expect(host.generateAudioTexture).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'warm rain texture', generation: 'clip' }),
        expect.any(Object),
      );
    });
  });

  it('keeps BOTH prompt2audio and instrument-generator registered in Desktop Electron plugins/index.ts', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../plugins/index.ts'), 'utf8');
    expect(src).toContain('Prompt2AudioPlugin');
    expect(src).toContain('InstrumentGeneratorPlugin');
  });
});
