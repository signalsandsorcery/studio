import { expect, type Page } from '@playwright/test';
import { launchStudio } from './studio-harness';

type Track = { id: string; name: string; sceneId: string; pluginId: string; meta?: { presetId?: string } };
type Counts = { frozen: number; freezable: number };
type Batch = { success: boolean; error?: string; done?: string[]; skipped?: string[]; failed?: string[] };
type FreezeState = { frozen: boolean; stale: boolean; freezeId?: string; wavPath?: string };
type Studio = typeof window & {
  electronAPI: {
    binding: { newProject(opts: { name: string }): Promise<{ success: boolean; projectId: string }> };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string; tempo: number } }>;
      getSceneFreezeStates(): Promise<{ success: boolean; states: Record<string, boolean | Counts> }>;
      getTracks(): Promise<{ tracks: Track[] }>;
      freezeScene(id: string, unfreeze?: boolean): Promise<Batch>;
    };
    pluginHost: { invoke<T>(pluginId: string, method: string, args: unknown[], sceneId: string): Promise<T> };
  };
  __SAS_BROWSER_AUDIO__: {
    stop(): void;
    play(): Promise<{ success: boolean }>;
    setMuted(v: boolean): void;
    setMetronomeEnabled(v: boolean): void;
    getLevels(): { left: number; right: number };
  };
};

export async function openFreezeProject(page: Page) {
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await page.waitForFunction(() => !!(window as Studio).electronAPI?.binding);
  const source = await page.evaluate(async () => {
    const { binding, projectBinding, pluginHost } = (window as Studio).electronAPI;
    const created = await binding.newProject({ name: 'Stem isolation' });
    const { project } = await projectBinding.getCurrentProject();
    if (!created.success || !created.projectId || project.id !== created.projectId) throw Error('New project failed');
    const sceneId = project.activeSceneId;
    const pluginId = '@signalsandsorcery/synth-generator';
    const tracks = [];
    // Different entry times make a swapped stem or two copies of the master audible.
    for (const [name, pitch, startBeat] of [['Downbeat', 60, 0], ['Answer', 74, 4]] as const) {
      const meta = { presetId: 'lead-bright-square' };
      const { id } = await pluginHost.invoke<Track>(pluginId, 'createTrack', [{ name, role: 'lead', meta }], sceneId);
      const notes = [{ pitch, startBeat, durationBeats: 1, velocity: 108 }];
      const written = await pluginHost.invoke<{ success: boolean }>(pluginId, 'writeMidiClip', [id, { notes }], sceneId);
      if (!id || !written.success) throw Error('MIDI setup failed for ' + name);
      tracks.push({ id, sceneId, name, pluginId, preset: meta.presetId, notes });
    }
    return { projectId: project.id, sceneId, tempo: project.tempo, tracks };
  });
  expect(new Set(source.tracks.map(t => t.id)).size).toBe(2);
  expect(source.tempo).toBeGreaterThan(0);
  return { source, errors };
}

export async function reopenProject(page: Page, projectId: string) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as Studio).electronAPI?.projectBinding);
  await expect.poll(() => freezeSnapshot(page).then(s => s.projectId)).toBe(projectId);
}

export function freezeScene(page: Page, id: string, unfreeze = false) {
  return page.evaluate(({ id, unfreeze }) =>
    (window as Studio).electronAPI.projectBinding.freezeScene(id, unfreeze), { id, unfreeze });
}

export async function freezeSnapshot(page: Page) {
  return page.evaluate(async () => {
    const { projectBinding, pluginHost } = (window as Studio).electronAPI;
    const { project } = await projectBinding.getCurrentProject();
    const { success, states } = await projectBinding.getSceneFreezeStates();
    if (!success) throw Error('Scene state read failed');
    const { tracks } = await projectBinding.getTracks();
    const sources = await Promise.all(tracks.map(async ({ id, sceneId, name, pluginId, meta }) => {
      const { notes } = await pluginHost.invoke<{ notes: unknown[] }>(pluginId, 'readMidiNotes', [id], sceneId);
      return { id, sceneId, name, pluginId, preset: meta?.presetId, notes };
    }));
    return { projectId: project.id, sceneId: project.activeSceneId, tempo: project.tempo, tracks: sources, states };
  });
}

export async function expectPlayback(page: Page) {
  const level = await page.evaluate(async () => {
    const audio = (window as Studio).__SAS_BROWSER_AUDIO__;
    audio.stop();
    audio.setMetronomeEnabled(false);
    audio.setMuted(false);
    try {
      if (!(await audio.play()).success) throw Error('Play rejected');
      const deadline = performance.now() + 4000;
      while (performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const { left, right } = audio.getLevels();
        const peak = Math.max(left, right);
        if (!Number.isFinite(peak)) throw Error('Non-finite output');
        if (peak > 0.0001) return peak;
      }
      return 0;
    } finally {
      audio.stop();
    }
  });
  expect(level, 'A synth note should reach the master with the metronome off').toBeGreaterThan(0.0001);
}

export function trackFreezeState(page: Page, track: Track, method: 'getTrackFreezeState' | 'freezeTrack' | 'unfreezeTrack' = 'getTrackFreezeState') {
  return page.evaluate(({ pluginId, sceneId, id, method }) =>
    (window as Studio).electronAPI.pluginHost.invoke<FreezeState | null>(
      pluginId, method, [id], sceneId,
    ), { ...track, method });
}

// Read only the artifact linked by this track's SDK state. Never search for
// arbitrary WAVs in storage or fetch a server/file path supplied by the app.
export async function inspectStem(page: Page, track: Track) {
  const state = await trackFreezeState(page, track);
  expect(state, track.name + ' needs a fresh track freeze').toMatchObject({ frozen: true, stale: false });
  expect(state?.freezeId).toBeTruthy();
  const path = state?.wavPath;
  if (!path) throw Error(track.name + ' has no readable TrackFreezeState.wavPath');
  const result = await page.evaluate(async path => {
    let bytes: ArrayBuffer;
    if (path.startsWith('opfs://')) {
      let dir = await navigator.storage.getDirectory();
      const parts = path.slice('opfs://'.length).split('/').filter(Boolean).map(decodeURIComponent);
      const file = parts.pop();
      if (!file) throw Error('Missing stem file name');
      for (const part of parts) dir = await dir.getDirectoryHandle(part);
      bytes = await (await (await dir.getFileHandle(file)).getFile()).arrayBuffer();
    } else if (path.startsWith('blob:') && new URL(path).origin === location.origin) {
      bytes = await (await fetch(path)).arrayBuffer();
    } else {
      throw Error('Expected an origin-local WAV');
    }
    const header = new TextDecoder().decode(bytes.slice(0, 12));
    if (!header.startsWith('RIFF') || !header.endsWith('WAVE')) throw Error('Invalid WAV signature');
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const audio = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes);
    let onset = Infinity;
    let peak = 0;
    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
      const pcm = audio.getChannelData(channel);
      for (let i = 0; i < pcm.length; i++) {
        const amplitude = Math.abs(pcm[i]);
        if (!Number.isFinite(amplitude)) throw Error('Non-finite stem sample');
        if (amplitude > 0.0001) onset = Math.min(onset, i / audio.sampleRate);
        peak = Math.max(peak, amplitude);
      }
    }
    return { digest, onset, peak, duration: audio.duration };
  }, path);
  expect(result.peak, track.name + ' must contain audible PCM').toBeGreaterThan(0.0001);
  return { ...result, freezeId: state?.freezeId };
}
