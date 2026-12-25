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
    generateAudioTexture: jest.fn(async (req: { generation?: string; fitToScene?: boolean }) => ({
      filePath: 'browser-audio://opfs/' + 'a'.repeat(64),
      durationSeconds: req.generation === 'clip' ? 8 : 92,
      cuePoints: null,
      generation: req.generation ?? 'song',
      model: req.generation === 'clip' ? 'lyria-3' : 'lyria-4',
      songPlan: req.generation === 'clip' ? null : '[0:00 - 0:20] Intro\n[0:20 - 1:32] Main',
      fittedToScene: Boolean(req.generation === 'clip' && req.fitToScene),
      fitWarning: null,
      audioUsageInfo: {
        dailyUsed: 3,
        dailyLimit: 20,
        dailyRemaining: 17,
        monthlyUsed: 10,
        monthlyLimit: 100,
        monthlyRemaining: 90,
        dailySongsUsed: 2,
        dailySongLimit: 10,
      },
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

  it('shows scene context pill, passes fitToScene in Quick Clip mode, and displays quota + fitted badge', async () => {
    const host = makeMockHost();
    render(
      <Prompt2AudioPanel
        host={host}
        activeSceneId="scene-1"
        isAuthenticated
        isConnected
        isExpanded
        sceneContext={{
          hasContract: true,
          contractPrompt: 'night drive',
          genre: 'synthwave',
          key: { tonic: 'F', mode: 'minor' },
          chords: ['Fm', 'Db', 'Ab', 'Eb'],
          bpm: 112,
          bars: 4,
          hasTracks: false,
          isBulkGenerating: false,
        }}
      />,
    );

    expect(screen.getByTestId('prompt2audio-scene-context').textContent).toBe('F minor · 112 BPM · 4/4 · 4 bars · 4 chords');

    fireEvent.click(screen.getByTestId('prompt2audio-mode-clip'));
    const fitCheckbox = screen.getByTestId('prompt2audio-fit-to-scene') as HTMLInputElement;
    expect(fitCheckbox.checked).toBe(true);
    expect(fitCheckbox.disabled).toBe(false);

    fireEvent.change(screen.getByTestId('prompt2audio-prompt'), { target: { value: 'analog arp loop' } });
    fireEvent.click(screen.getByTestId('prompt2audio-generate'));

    await waitFor(() => {
      expect(host.generateAudioTexture).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'analog arp loop', generation: 'clip', fitToScene: true }),
        expect.any(Object),
      );
      expect(screen.getByTestId('prompt2audio-usage').textContent).toContain('17/20 audio left today');
      expect(screen.getByTestId('prompt2audio-usage').textContent).toContain('8/10 Lyria 4 songs left');
      expect(screen.getByTestId('prompt2audio-fitted-db1').textContent).toBe('Fitted');
    });
  });

  it('renders fitWarning when host reports tempo could not be confirmed', async () => {
    const host = makeMockHost();
    (host.generateAudioTexture as jest.Mock).mockResolvedValueOnce({
      filePath: 'browser-audio://opfs/' + 'b'.repeat(64),
      durationSeconds: 30,
      cuePoints: null,
      generation: 'clip',
      model: 'lyria-3',
      fittedToScene: false,
      fitWarning: 'Could not confirm tempo; placed unfitted.',
    });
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
          key: { tonic: 'C', mode: 'major' },
          chords: [],
          bpm: 120,
          bars: 4,
          hasTracks: false,
          isBulkGenerating: false,
        }}
      />,
    );

    fireEvent.click(screen.getByTestId('prompt2audio-mode-clip'));
    fireEvent.change(screen.getByTestId('prompt2audio-prompt'), { target: { value: 'soft rain' } });
    fireEvent.click(screen.getByTestId('prompt2audio-generate'));

    await waitFor(() => {
      expect(screen.getByTestId('prompt2audio-fit-warning-db1').textContent).toContain('Could not confirm tempo');
    });
  });

  it('keeps BOTH prompt2audio and instrument-generator registered in Desktop Electron plugins/index.ts', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../plugins/index.ts'), 'utf8');
    expect(src).toContain('Prompt2AudioPlugin');
    expect(src).toContain('InstrumentGeneratorPlugin');
  });
});
