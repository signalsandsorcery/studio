/** @jest-environment node */
import type { CoreProjectModel } from '../core-document';
import { coreStepLabel, forgetCoreStepNames, knobsLanded, nameCoreEdit, nameCoreEvent, nameCoreGroup, nameCorePanelEdit, nameCoreStep, nameOfIntents, noteCoreGroupWrite, noteKnob } from '../core-step-labels';

const project = { decks: [{ id: 'loop-a', scenes: [{ id: 'scene', tracks: [{ id: 'track', meta: { 'app.plugins': { four: { pluginId: 'VST3-Kept', name: 'Kept', kind: 'fx', classId: 'cd' } } }, chain: [{ id: 'three', type: 'external', enabled: true, fields: { format: 'vst3', identifier: 'AB' } }, { id: 'four', type: 'external', enabled: true, fields: { format: 'vst3', identifier: 'CD' } }] }] }] }] } as unknown as CoreProjectModel;
const mockDocument = { project };
jest.mock('../../../audio-engine/engine-client', () => ({}));
jest.mock('../plugin-scan-cache', () => ({ pluginScanCache: { peekByClassId: (id: string) => id === 'AB' ? { descriptor: { name: 'Synth' }, instrument: true } : undefined } }));
jest.mock('../core-document-runtime', () => ({
  peekCoreDocumentStore: () => ({ basePoint: () => ({ seq: 1, openEpoch: 'e' }), getDocument: () => mockDocument }),
}));
const write = (command: string, params: Record<string, unknown> = {}) => ({ command, params });

describe('what an Undo step is called', () => {
  beforeEach(forgetCoreStepNames);

  it.each([
    ['mix.setLevel', 'track', 'Change track volume'], ['mix.setPan', 'track', 'Change track pan'], ['mix.setMute', 'track', 'Mute track'],
    ['mix.setSolo', 'track', 'Solo track'], ['mix.setLevel', 'scene', 'Change scene level'], ['mix.setMute', 'scene', 'Mute scene'], ['mix.setLevel', 'a-bus', null],
  ])('%s of %s is %s', (command, strip, name) => {
    expect(nameOfIntents([write(command, { strip })], project)).toBe(name);
  });

  it('an edit with its bookkeeping keeps its name, and different edits together have none', () => {
    expect(nameOfIntents([write('track.insert'), write('meta.patch')], project)).toBe('Add track');
    expect(nameOfIntents([write('track.insert'), write('track.remove')], project)).toBeNull();
    expect(nameOfIntents([write('meta.patch')], project)).toBeNull();
  });

  it('a new thing with what belongs to it is called by it, in one write or in several, but never hides a deletion', () => {
    expect(nameOfIntents([write('track.insert'), write('clip.editNotes'), write('mix.setLevel', { strip: 'track' })], project)).toBe('Add track');
    expect(nameOfIntents([write('scene.insert'), write('track.insert'), write('arrangement.unheardOf')], project)).toBe('Add scene');
    expect(nameOfIntents([write('scene.insert'), write('track.remove')], project)).toBeNull();
    expect(nameOfIntents([write('audioClip.remove'), write('slot.setEnabled'), write('track.setDormant'), write('audioClip.insert')], project)).toBe('Unfreeze track');
    nameCorePanelEdit(4, 'track.copyToScene');
    nameCoreEdit(5, [write('track.move')]);
    nameCorePanelEdit(6, 'plugin.load');
    expect([coreStepLabel({ steps: [4, 5] }), coreStepLabel({ steps: [5, 6] }), coreStepLabel({ steps: [6] })]).toEqual(['Copy track', '2 changes', 'Add plug-in']);
  });

  it('one press of a slider is one name, a mixed step the count, and a given name wins', () => {
    const volume = [write('mix.setLevel', { strip: 'track' })];
    for (const seq of [4, 5, 6]) nameCoreEdit(seq, volume);
    expect(coreStepLabel({ steps: [4, 5, 6] })).toBe('Change track volume');
    nameCoreEdit(7, [write('mix.setMute', { strip: 'track' })]);
    expect(coreStepLabel({ steps: [6, 7] })).toBe('2 changes');
    expect(coreStepLabel({ steps: [7, 8] })).toBe('2 changes');
    expect(coreStepLabel({ steps: [9] })).toBe('1 change');
    nameCoreStep(8, 'Describe scene');
    nameCoreEdit(8, volume);
    expect(coreStepLabel({ steps: [6, 7, 8] })).toBe('Describe scene');
  });

  it('a step can get its name once its writes are done, by its group, and no other step gets it', () => {
    nameCoreEdit(4, [write('track.insert')]);
    noteCoreGroupWrite('plan:page-one', 4);
    nameCoreEdit(5, [write('mix.setMute', { strip: 'track' })]);
    noteCoreGroupWrite('plan:page-one', 5);
    nameCoreEdit(6, [write('track.insert')]);
    noteCoreGroupWrite('plan:page-two', 6);
    nameCoreGroup('plan:page-one', 'Record takes');
    nameCoreGroup('plan:page-unknown', 'Another');
    expect([coreStepLabel({ steps: [4, 5, 7] }), coreStepLabel({ steps: [6] })]).toEqual(['Record takes', 'Add track']);
  });

  it('the panel strip has names too, and making the strip or its bookkeeping changes none', () => {
    nameCorePanelEdit(4, 'panelBus.create');
    nameCoreEdit(5, [write('meta.patch')]);
    nameCorePanelEdit(6, 'panelBus.setVolume');
    expect(coreStepLabel({ steps: [4, 5, 6] })).toBe('Change panel volume');
    expect(coreStepLabel({ steps: [4] })).toBe('1 change');
  });

  it('up to three changes of a step are all named, and a mark is named only when it is alone', () => {
    const context = [write('project.setTempo'), write('scene.setKey'), write('scene.setChords'), write('meta.patch', { set: { 'app.genre': 'techno' } })];
    nameCoreEdit(4, context);
    nameCoreEdit(5, [write('meta.patch', { set: { 'app.role': 'lead' } })]);
    nameCoreEdit(6, [write('track.rename')]);
    expect([4, 5, 6].map((seq) => coreStepLabel({ steps: [seq] }))).toEqual(['Change tempo, key and chords', 'Change role', 'Rename track']);
    expect(coreStepLabel({ steps: [5, 6] })).toBe('Rename track');
    nameCorePanelEdit(7, 'panelBus.setMotion');
    expect(coreStepLabel({ steps: [7] })).toBe('Change panel movement');
  });

  it('turned knobs give the step the engine makes for them their name, once; another sound is "Change sound"', () => {
    const names = ['Cutoff', 'Resonance'];
    const words = { plugin: 'Synth', on: 'Lead', nameOf: (index: number) => names[index] };
    const step = (seq: number) => { nameCoreEvent(seq, 'plugin.setStateRef', ['slot:one:stateRef']); return coreStepLabel({ steps: [seq] }); };
    noteKnob('one', 0, words);
    noteKnob('one', 0, words);
    expect(step(4)).toBe('Cutoff on Lead');
    expect(step(5)).toBe('Change sound');
    noteKnob('one', 0, words);
    noteKnob('one', 1, words);
    expect(step(6)).toBe('Synth on Lead');
    noteKnob('two', 0, words);
    expect(step(7)).toBe('Change sound');
    noteKnob('one', 7, words);
    expect(step(8)).toBe('Synth on Lead');
  });

  it('an edit that also lifts a freeze is called by the edit, and lifting it alone by itself', () => {
    nameCorePanelEdit(3, 'track.unfreezeSwap');
    expect(coreStepLabel({ steps: [3] })).toBe('Unfreeze track');
    noteKnob('one', 0, { plugin: 'Synth', on: 'Lead', nameOf: () => 'Cutoff' });
    nameCoreEvent(4, 'plugin.setStateRef', ['slot:one:stateRef']);
    expect(coreStepLabel({ steps: [3, 4] })).toBe('Cutoff on Lead');
  });

  it('the line the engine makes for a plan\'s knob is one of the plan\'s writes, and the plan can wait for it', async () => {
    const seqs = [1];
    noteKnob('one', 0, { plugin: 'Synth', on: 'Lead', nameOf: () => 'Cutoff', partOf: { group: 'plan:a', seqs } });
    let landed = false;
    const wait = knobsLanded('plan:a').then(() => { landed = true; });
    await knobsLanded('plan:b');
    expect(landed).toBe(false);
    nameCoreEvent(7, 'plugin.setStateRef', ['slot:one:stateRef']);
    await wait;
    expect(seqs).toEqual([1, 7]);
  });

  it('a knob turned in the window of a plug-in is called by the plug-in; one turned by a tool keeps its own words', () => {
    const step = (seq: number) => { nameCoreEvent(seq, 'plugin.setStateRef', ['slot:three:stateRef']); return coreStepLabel({ steps: [seq] }); };
    expect(step(4)).toBe('Change sound in Synth');
    nameCoreEvent(8, 'plugin.setStateRef', ['slot:four:stateRef']);
    expect(coreStepLabel({ steps: [8] })).toBe('Change sound in Kept');
    noteKnob('three', 0, { plugin: 'Synth', on: 'Lead', nameOf: () => 'Cutoff' });
    expect(step(5)).toBe('Cutoff on Lead');
    expect(coreStepLabel({ steps: [4, 6] })).toBe('2 changes');
  });

  it('an edit without a name does not borrow one left on its number', () => {
    nameCorePanelEdit(4, 'panelBus.setMute');
    nameCoreEdit(4, [write('slot.insert')]);
    expect(coreStepLabel({ steps: [4] })).toBe('1 change');
  });
});
