import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

const RECORDER = '@signalsandsorcery/recorder';

/**
 * A microphone in front of the speakers: it hears all the page plays, and one loud click on every whole second of the
 * audio context. The click tells how late the microphone hears, the music tells where in the loop a take begins.
 */
async function simulateMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const contexts: AudioContext[] = [];
    const Native = window.AudioContext;
    window.AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) { super(options); contexts.push(this); }
    };
    const speakers = new Map<BaseAudioContext, Set<AudioNode>>();
    let hearing: MediaStreamAudioDestinationNode | undefined;
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...to: unknown[]) => unknown;
    AudioNode.prototype.connect = function (this: AudioNode, ...to: unknown[]) {
      if (to[0] === this.context.destination) {
        speakers.set(this.context, (speakers.get(this.context) ?? new Set()).add(this));
        // The page may join its output anew while the microphone is open: it goes on hearing the speakers.
        if (hearing?.context === this.context) connect.call(this, hearing);
      }
      return connect.apply(this, to);
    } as typeof AudioNode.prototype.connect;
    const track = { opened: 0, open: 0, click: 0.5 };
    Object.assign(window, { simulatedMicrophone: track });
    const devices = new EventTarget() as unknown as MediaDevices;
    Object.assign(devices, {
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'desk', label: 'Desk microphone', groupId: '' },
        { kind: 'audiooutput', deviceId: 'out', label: 'Speakers', groupId: '' },
      ],
      getUserMedia: async (wanted: MediaStreamConstraints) => {
        const audio = wanted.audio as MediaTrackConstraints;
        Object.assign(track, { wanted: audio });
        if ((audio.deviceId as ConstrainDOMStringParameters | undefined)?.exact !== 'desk') throw new DOMException('no such device', 'NotFoundError');
        const ctx = contexts[contexts.length - 1];
        const second = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        second.getChannelData(0)[0] = track.click;
        const clicks = new AudioBufferSourceNode(ctx, { buffer: second, loop: true });
        const out = ctx.createMediaStreamDestination();
        clicks.connect(out);
        for (const node of speakers.get(ctx) ?? []) connect.call(node, out);
        hearing = out;
        clicks.start(Math.ceil(ctx.currentTime + 0.05));
        const [live] = out.stream.getAudioTracks();
        const stop = live.stop.bind(live);
        track.opened += 1;
        track.open += 1;
        live.stop = () => { if (live.readyState === 'live') { track.open -= 1; clicks.stop(); } stop(); };
        return out.stream;
      },
    });
    Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true });
  });
}

/** Reads the files from the browser's own storage, and finds the clicks and the first note in each. */
const hearKept = (page: Page, paths: string[]): Promise<{ frames: number; clicks: number[]; note: number }[]> => page.evaluate(async ({ paths, folder }) => {
  const read = async (path: string): Promise<ArrayBuffer> => {
    const [, storage, name] = /^browser-audio:\/\/(opfs|idb)\/([a-f0-9]{64})$/.exec(path) ?? [];
    if (storage === 'opfs') {
      const root = await navigator.storage.getDirectory();
      return (await (await (await root.getDirectoryHandle(folder)).getFileHandle(`${name}.wav`)).getFile()).arrayBuffer();
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(folder);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    return new Promise((resolve, reject) => {
      const got = db.transaction('wav').objectStore('wav').get(name);
      got.onsuccess = () => resolve(got.result as ArrayBuffer);
      got.onerror = () => reject(got.error);
    });
  };
  return Promise.all(paths.map(async (path) => {
    const view = new DataView(await read(path));
    const at = (i: number): number => Math.abs(view.getInt16(44 + i * 2, true));
    const frames = (view.byteLength - 44) / 2;
    // The click is one frame far louder than its neighbours.
    const clicks: number[] = [];
    for (let i = 1; i < frames - 1; i++) if (at(i) > 9000 && at(i) - Math.max(at(i - 1), at(i + 1)) > 7000) clicks.push(i);
    let note = -1;
    for (let i = 0; i < frames && note < 0; i++) if (at(i) > 60) note = i;
    return { frames, clicks, note };
  }));
}, { paths, folder: 'sas-samples-v1' });

test('a take begins on the frame the loop began, and the microphone closes afterwards @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const result = await page.evaluate(async (plugin) => {
    const api = window.electronAPI;
    const call = <T>(method: string, ...args: unknown[]): Promise<T> => api.pluginHost.invoke(plugin, method, args) as Promise<T>;
    const mic = (window as unknown as { simulatedMicrophone: { opened: number; open: number; wanted: MediaTrackConstraints } }).simulatedMicrophone;
    const takes: { filePath: string; recorderSampleStart: number; recorderSampleEnd: number; sampleRate: number; boundaryHostTimeNs: number; deckPositionFrames?: number }[] = [];
    api.pluginHost.subscribe(plugin, 'recordingChunkFinalized', (take) => void takes.push(take as never));
    api.pluginHost.subscribe(plugin, 'deckBoundary', (event) => void call('markRecordingChunkBoundary', (event as { boundaryHostTimeNs: number }).boundaryHostTimeNs));
    const scene = (await api.projectBinding.getCurrentProject()).project!.activeSceneId!;
    const synth = '@signalsandsorcery/synth-generator';
    const { id } = await api.pluginHost.invoke(synth, 'createTrack', [{ name: 'Lead', role: 'lead', meta: { presetId: 'lead-analog-saw' } }], scene) as { id: string };
    await api.pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ pitch: 69, startBeat: 0, durationBeats: 1, velocity: 127 }] }], scene);
    const openedByTheLoad = mic.opened;
    const chosen = await api.audioDevice.setInput('desk');
    await api.deck.play('loop-a', scene, 'scene');
    await call('startTrackRecording');
    const target = await call<{ bpm: number; bars: number; engineSampleRate: number }>('getRecordingTargetInfo');
    const loopSeconds = (target.bars * 4 * 60) / target.bpm;
    await new Promise((resolve) => setTimeout(resolve, (2 * loopSeconds + 1.5) * 1000));
    const stopped = await call<{ finalChunkPath: string; durationMs: number }>('stopTrackRecording');
    await api.deck.stop('loop-a');
    return { takes, stopped, chosen, loopFrames: loopSeconds * target.engineSampleRate, rate: target.engineSampleRate, openedByTheLoad, stillOpen: mic.open, wanted: mic.wanted };
  }, RECORDER);
  const { takes, rate } = result;
  // The page that recorded is gone: what is heard here was kept.
  await page.reload();
  const sounds = await hearKept(page, takes.map(({ filePath }) => filePath));
  expect(result.chosen).toEqual({ success: true });
  // Nobody asked for the level or for a recording yet: a page that loads leaves the microphone alone.
  expect(result.openedByTheLoad).toBe(0);
  expect(result.stillOpen).toBe(0);
  expect(result.wanted).toMatchObject({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });

  expect(takes).toHaveLength(3);
  expect(sounds.map(({ frames }) => frames)).toEqual(takes.map((take) => take.recorderSampleEnd - take.recorderSampleStart));
  expect(takes[1].recorderSampleEnd - takes[1].recorderSampleStart).toBe(result.loopFrames);
  expect(takes[1].recorderSampleStart).toBe(takes[0].recorderSampleEnd);
  expect(takes[2].recorderSampleStart).toBe(takes[1].recorderSampleEnd);
  expect(takes[2].boundaryHostTimeNs).toBe(-1);
  // Each begins where the scene does.
  expect(takes.map(({ deckPositionFrames }) => deckPositionFrames)).toEqual([0, 0, 0]);
  expect(result.stopped.finalChunkPath).toBe(takes[2].filePath);

  for (const i of [1, 2]) {
    // A click left on a whole second of the context and came `late` frames after it. Any click will do: the note can
    // hide one, and the next is exactly a second later.
    const wrap = Math.round((takes[i - 1].boundaryHostTimeNs / 1e9) * rate);
    expect(sounds[i].clicks.length).toBeGreaterThan(0);
    const late = (wrap + sounds[i].clicks[0]) % rate;
    expect(late).toBeLessThan(rate / 10);
    // The note on the first beat is heard just as late: the take begins where the loop does, within three milliseconds.
    expect(Math.abs(sounds[i].note - late)).toBeLessThan(rate * 0.003);
  }
  await errors.assertClean();
});

test('a take that Stop ends lies where it was heard, though the microphone opened after the loop began @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const result = await page.evaluate(async (plugin) => {
    const api = window.electronAPI;
    const call = <T>(method: string, ...args: unknown[]): Promise<T> => api.pluginHost.invoke(plugin, method, args) as Promise<T>;
    const scene = (await api.projectBinding.getCurrentProject()).project!.activeSceneId!;
    await api.scene.setBars(scene, 2);
    await api.audioDevice.setInput('desk');
    const { bpm, bars, engineSampleRate: rate } = await call<{ bpm: number; bars: number; engineSampleRate: number }>('getRecordingTargetInfo');
    const seconds = (bars * 4 * 60) / bpm;
    // A microphone that takes its time.
    const { mediaDevices } = navigator;
    const open = mediaDevices.getUserMedia;
    Object.assign(mediaDevices, { getUserMedia: async (wanted: MediaStreamConstraints) => { await new Promise((r) => setTimeout(r, 370)); return open(wanted); } });
    await (api.audioDevice as unknown as { stopInputMonitoring(): Promise<unknown> }).stopInputMonitoring();
    const out = [];
    // Stopped in the first pass, and after a wrap.
    for (const passes of [0.6, 1.3]) {
      let take: { filePath: string; boundaryHostTimeNs: number } | undefined;
      let wrap = 0;
      const off = [
        api.pluginHost.subscribe(plugin, 'recordingChunkFinalized', (event) => { take = event as never; }),
        api.pluginHost.subscribe(plugin, 'deckBoundary', (event) => { wrap ||= (event as { boundaryHostTimeNs: number }).boundaryHostTimeNs / 1e9; }),
      ];
      await api.deck.play('loop-a', scene, 'scene');
      await call('startTrackRecording');
      await new Promise((resolve) => setTimeout(resolve, passes * seconds * 1000));
      await call('stopTrackRecording');
      // The first wrap tells when the loop began.
      while (!wrap) await new Promise((resolve) => setTimeout(resolve, 50));
      await api.deck.stop('loop-a');
      for (const end of off) (end as unknown as () => void)();
      out.push({ path: take!.filePath, ended: take!.boundaryHostTimeNs, began: Math.round((wrap - seconds) * rate) });
    }
    return { out, rate };
  }, RECORDER);
  const sounds = await hearKept(page, result.out.map(({ path }) => path));
  result.out.forEach(({ ended, began }, i) => {
    expect(ended).toBe(-1);
    expect(sounds[i].clicks.length).toBeGreaterThan(0);
    // The panel puts this take on the loop's start. A click left on a whole second, and is heard a little later.
    const late = (began + sounds[i].clicks[0]) % result.rate;
    expect(late).toBeLessThan(result.rate / 10);
  });
});

test('the input meter opens the microphone, shows a clip until it is cleared, and lets go; the latency is kept @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const seen = await page.evaluate(async (plugin) => {
    const { audioDevice, pluginHost } = window.electronAPI;
    const mic = (window as unknown as { simulatedMicrophone: { open: number; click: number } }).simulatedMicrophone;
    // As loud as a microphone can be.
    mic.click = 1;
    const clips = async (): Promise<boolean> => {
      for (let i = 0; i < 100; i++) {
        if ((await audioDevice.getInputLevel()).clipped) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };
    await audioDevice.setInput('desk');
    const first = await clips();
    await audioDevice.clearInputClipIndicator();
    const afterSettings = (await audioDevice.getInputLevel()).clipped;
    const second = await clips();
    await pluginHost.invoke(plugin, 'clearRecordingInputClipIndicator', []);
    const afterPanel = (await audioDevice.getInputLevel()).clipped;
    const whileShown = mic.open;
    await audioDevice.stopInputMonitoring();
    const latency = await audioDevice.setRecordingLatencyOffset(480);
    return { first, afterSettings, second, afterPanel, whileShown, afterwards: mic.open, latency };
  }, RECORDER);
  expect(seen).toEqual({
    first: true, afterSettings: false, second: true, afterPanel: false, whileShown: 1, afterwards: 0, latency: { success: true },
  });
  await page.reload();
  await page.waitForFunction(() => !!window.electronAPI?.audioDevice);
  await expect.poll(() => page.evaluate(async (plugin) => [
    (await window.electronAPI.audioDevice.getRecordingLatencyOffset()).samples,
    await window.electronAPI.pluginHost.invoke(plugin, 'getRecordingLatencyOffsetSamples', []),
  ], RECORDER)).toEqual([480, 480]);
  await errors.assertClean();
});

test('the browser asks before a reload while a recording runs, and not before or after @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const asks = await page.evaluate(async (plugin) => {
    const { audioDevice, deck, pluginHost } = window.electronAPI;
    const ask = (): boolean => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    await audioDevice.setInput('desk');
    await deck.play();
    const before = ask();
    await pluginHost.invoke(plugin, 'startTrackRecording', []);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const during = ask();
    await pluginHost.invoke(plugin, 'stopTrackRecording', []);
    return { before, during, after: ask() };
  }, RECORDER);
  expect(asks).toEqual({ before: false, during: true, after: false });
  await errors.assertClean();
});

test('a recording that ends after another tab changed the project is offered as a file @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await page.evaluate(async (plugin) => {
    const { audioDevice, deck, pluginHost } = window.electronAPI;
    await audioDevice.setInput('desk');
    await deck.play();
    await pluginHost.invoke(plugin, 'startTrackRecording', []);
  }, RECORDER);
  const other = await webContext.newPage();
  await launchStudio(other, { url: webLabUrl, e2eTestMode: true });
  await other.evaluate(() => window.electronAPI.pluginHost.invoke('@signalsandsorcery/synth-generator', 'createTrack', [{ name: 'New' }]));

  const notice = page.getByTestId('other-tab-notice');
  await expect(notice).toBeVisible();
  const save = notice.getByRole('button', { name: 'Download the recording' });
  await expect(save).toHaveCount(0);
  await page.evaluate(async (plugin) => {
    const { pluginHost } = window.electronAPI;
    await pluginHost.invoke(plugin, 'stopTrackRecording', []);
  }, RECORDER);
  await expect(save).toBeVisible();
  const again = await page.evaluate((plugin) => window.electronAPI.pluginHost.invoke(plugin, 'startTrackRecording', [])
    .then(() => 'started', (error: Error) => error.message), RECORDER);
  expect(again).toContain('Load the latest version, then record');

  const given = await page.evaluate(async () => {
    const link = new Promise<HTMLAnchorElement>((resolve) => {
      HTMLAnchorElement.prototype.click = function () { resolve(this); };
    });
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Download the recording')!;
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const { href, download } = await link;
    return { download, bytes: (await (await fetch(href)).arrayBuffer()).byteLength };
  });
  expect(given.download).toBe('recording.wav');
  // More than a tenth of a second of sound.
  expect(given.bytes).toBeGreaterThan(9600);
});

test('a recording the browser has no room for ends, and what was not saved is offered as a file @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const told = await page.evaluate(async (plugin) => {
    const { audioDevice, deck, pluginHost } = window.electronAPI;
    const told: unknown[] = [];
    pluginHost.subscribe(plugin, 'recordingEnded', (event) => void told.push(event));
    await audioDevice.setInput('desk');
    await deck.play();
    await pluginHost.invoke(plugin, 'startTrackRecording', []);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const full = () => { throw new DOMException('full', 'QuotaExceededError'); };
    Object.assign(FileSystemFileHandle.prototype, { createWritable: full });
    Object.assign(IDBObjectStore.prototype, { put: full, add: full });
    // The cut makes the page save the first take.
    await pluginHost.invoke(plugin, 'markRecordingChunkBoundary', []);
    for (let i = 0; i < 50 && told.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    return told;
  }, RECORDER);
  expect(told).toEqual([{ reason: 'noSpace', empty: true }]);
  await expect(page.getByText('Recording stopped')).toBeVisible();
  const notice = page.getByTestId('unsaved-recording-notice');
  await expect(notice).toBeVisible();
  // Closing the page now would lose the sound, so the browser asks, until it is downloaded and let go.
  const asks = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await asks()).toBe(true);
  const [file] = await Promise.all([page.waitForEvent('download'), notice.getByRole('button', { name: 'Download the recording' }).click()]);
  expect(file.suggestedFilename()).toBe('recording.wav');
  const chunks: Buffer[] = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk as Buffer);
  // At least half a second of 16-bit sound at 44.1 kHz or more.
  expect(Buffer.concat(chunks).length).toBeGreaterThan(44_100);
  await notice.getByRole('button', { name: 'Done' }).click();
  await expect(notice).toHaveCount(0);
  expect(await asks()).toBe(false);
});
