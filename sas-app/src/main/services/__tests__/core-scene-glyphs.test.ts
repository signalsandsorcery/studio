/**
 * @jest-environment node
 *
 * The Glyphs of a project in the engine: every scene by its own tracks, notes and sounds, on the cards and in a published song.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { activeCoreDocument } from '../core-document-runtime';
import { coreScenes, type CoreScene, type CoreTrack } from '../core-document';
import { registerCorePanelDataPort } from '../core-panel-data-port';
import { coreSceneGlyphs, publishedCoreSceneGlyphs } from '../core-scene-glyphs';
import { FakePanelDataPort } from './fixtures/core-clip-edit-fake';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';

const SYNTH = '@signalsandsorcery/synth-generator';
let fake: FakeCore;
let port: FakePanelDataPort;
const scene = (name: string): CoreScene => coreScenes(activeCoreDocument()!.doc.project).find((place) => place.scene.name === name)!.scene;
const track = (at: string, name: string): CoreTrack => scene(at).tracks.find((one) => one.name === name)!;
const glyph = async (name: string) => (await coreSceneGlyphs())[scene(name).id];
const density = async (role: string): Promise<number> => (await glyph('Verse')).parts.find((part) => part.role === role)!.density;

beforeEach(() => {
  fake = installFakeCore(new FakeCore());
  port = new FakePanelDataPort();
  registerCorePanelDataPort(port);
});
afterEach(() => {
  registerCorePanelDataPort(null);
  uninstallFakeCore();
});

/** The panel gives the track a sound; `entry` is what the document has for it. */
function sound(on: CoreTrack, name: string, entry: string): void {
  on.meta['app.owner'] = SYNTH;
  on.data[`${SYNTH}/presetName`] = { ref: entry };
  port.values.set(`${SYNTH}|${scene('Verse').id}|track:${on.id}:presetName`, name);
}

describe('the Glyphs of the open project', () => {
  it('every scene has its own key, meter, chords and tracks, not only the open one', async () => {
    const [verse, chorus, bridge] = [await glyph('Verse'), await glyph('Chorus'), await glyph('Verse to Chorus')];
    expect(verse).toMatchObject({ kind: 'scene', label: 'Verse', camelotCode: '8B', timeSignature: '4/4', bars: 4 });
    expect(verse.chords.map(({ symbol }) => symbol)).toEqual(['C:maj', 'F:maj', 'G:maj']);
    expect(verse.parts.map(({ role }) => role)).toEqual(expect.arrayContaining(['kick_core', 'bass_coil', 'lead_crown']));
    expect(chorus).toMatchObject({ camelotCode: '8A', timeSignature: '3/4', meterPillars: 3 });
    expect(chorus.parts).toMatchObject([{ role: 'pad_halo', trackCount: 1 }]);
    // From the one scene's hue to the other's.
    expect(bridge).toMatchObject({ kind: 'transition', hueDeg: verse.hueDeg, secondaryHueDeg: chorus.hueDeg });
  });

  it('more notes make a part fuller', async () => {
    const before = await density('bass_coil');
    const { clipId } = track('Verse', 'Bass');
    fake.clips.set(clipId, Array.from({ length: 24 }, (_, i) => ({ start: i * 24_000, dur: 12_000, pitch: 36, vel: 100 })));
    uninstallFakeCore();
    installFakeCore(fake);
    expect(await density('bass_coil')).toBeGreaterThan(before + 0.2);
  });

  it('the preset of a synth track decides its wave and its teeth, also after it is changed', async () => {
    const lead = track('Verse', 'Bass');
    sound(lead, 'Glass Bell', 'data/one.json');
    const first = (await glyph('Verse')).parts.find(({ role }) => role === 'bass_coil')!;
    expect(first.patchWave).toBe('fm');
    sound(lead, 'Acid Saw', 'data/two.json');
    const second = (await glyph('Verse')).parts.find(({ role }) => role === 'bass_coil')!;
    expect(second.patchWave).toBe('saw');
    expect(second.patchHash).not.toBe(first.patchHash);
  });

  it('sound from a file counts by its name, and is not taken for an empty track', async () => {
    const pad = track('Chorus', 'Pad');
    pad.audioClips.push({ id: 'a', source: 's', rate: 1, startFrames: 0, offsetFrames: 0, lengthFrames: 1, gainDb: 0, meta: { 'app.description': 'warm choir' } });
    fake.clips.set(pad.clipId, []);
    expect((await glyph('Chorus')).parts).toMatchObject([{ role: 'pad_halo', patchWave: 'sine', density: 0.58 }]);
  });

  it('without a project there are none', async () => {
    uninstallFakeCore();
    expect(await coreSceneGlyphs()).toEqual({});
  });
});

describe('the Glyphs of a published song', () => {
  it('each scene that is played, once, by the name of its first section, as its card shows it', async () => {
    const [verse, chorus] = [scene('Verse').id, scene('Chorus').id];
    const { doc } = activeCoreDocument()!;
    const sections = [
      { sceneId: chorus, label: 'Hook', lengthBars: 8 }, { sceneId: verse, label: 'Verse', lengthBars: 4 },
      { sceneId: chorus, label: 'Hook 2', lengthBars: 8 }, { sceneId: scene('Verse to Chorus').id, label: 'x', lengthBars: 0 }, { sceneId: null, label: 'gap', lengthBars: 1 },
    ];
    const recipes = await publishedCoreSceneGlyphs(doc, sections);
    expect(recipes.map(({ id, name }) => [id, name])).toEqual([[chorus, 'Hook'], [verse, 'Verse']]);
    const card = await glyph('Verse');
    expect(recipes[1]).toMatchObject({ camelotKey: card.camelotCode, timeSig: '4/4', energy: Number(card.energy.toFixed(3)) });
    expect(recipes[1].tracks).toEqual(card.parts.map(({ role, patchWave, patchHash, density: full }) => ({ role, patchWave, patchHashNum: patchHash & 0xffff, density: Number(full.toFixed(3)) })));
    expect(recipes[0]).toMatchObject({ timeSig: '3/4', collar: 'trilobe_compound' });
  });
});
