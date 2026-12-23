/** @jest-environment node */
import type { CoreProjectModel } from '../core-document';
import { coreStepLabel, forgetCoreStepNames, nameCoreEdit, nameCoreGroup, nameCorePanelEdit, nameCoreStep, nameOfIntents, noteCoreGroupWrite } from '../core-step-labels';

const project = { decks: [{ id: 'loop-a', scenes: [{ id: 'scene', tracks: [{ id: 'track' }] }] }] } as unknown as CoreProjectModel;
const mockDocument = { project };
jest.mock('../core-document-runtime', () => ({
  peekCoreDocumentStore: () => ({ basePoint: () => ({ seq: 1, openEpoch: 'e' }), getDocument: () => mockDocument }),
}));
const write = (command: string, params: Record<string, unknown> = {}) => ({ command, params });

describe('what an Undo step is called', () => {
  beforeEach(forgetCoreStepNames);

  it.each([
    ['mix.setLevel', 'track', 'Change track volume'], ['mix.setPan', 'track', 'Change track pan'], ['mix.setMute', 'track', 'Mute track'],
    ['mix.setSolo', 'track', 'Solo track'], ['mix.setLevel', 'scene', 'Change scene level'], ['mix.setMute', 'scene', null], ['mix.setLevel', 'a-bus', null],
  ])('%s of %s is %s', (command, strip, name) => {
    expect(nameOfIntents([write(command, { strip })], project)).toBe(name);
  });

  it('an edit with its bookkeeping keeps its name, and different edits together have none', () => {
    expect(nameOfIntents([write('track.insert'), write('meta.patch')], project)).toBe('Add track');
    expect(nameOfIntents([write('track.insert'), write('track.remove')], project)).toBeNull();
    expect(nameOfIntents([write('meta.patch')], project)).toBeNull();
  });

  it('one press of a slider is one name, a mixed step the count, and a given name wins', () => {
    const volume = [write('mix.setLevel', { strip: 'track' })];
    for (const seq of [4, 5, 6]) nameCoreEdit(seq, volume);
    expect(coreStepLabel({ steps: [4, 5, 6], target: 3 })).toBe('Change track volume');
    nameCoreEdit(7, [write('mix.setMute', { strip: 'track' })]);
    expect(coreStepLabel({ steps: [6, 7], target: 5 })).toBe('2 changes');
    expect(coreStepLabel({ steps: [7, 8], target: 6 })).toBe('2 changes');
    expect(coreStepLabel({ steps: [9], target: 8 })).toBe('change 8');
    nameCoreStep(8, 'Describe scene');
    nameCoreEdit(8, volume);
    expect(coreStepLabel({ steps: [6, 7, 8], target: 5 })).toBe('Describe scene');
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
    expect([coreStepLabel({ steps: [4, 5, 7], target: 3 }), coreStepLabel({ steps: [6], target: 5 })]).toEqual(['Record takes', 'Add track']);
  });

  it('the panel strip has names too, and making the strip or its bookkeeping changes none', () => {
    nameCorePanelEdit(4, 'panelBus.create');
    nameCoreEdit(5, [write('meta.patch')]);
    nameCorePanelEdit(6, 'panelBus.setVolume');
    expect(coreStepLabel({ steps: [4, 5, 6], target: 3 })).toBe('Change panel volume');
    expect(coreStepLabel({ steps: [4], target: 3 })).toBe('change 3');
  });

  it('an edit without a name does not borrow one left on its number', () => {
    nameCorePanelEdit(4, 'panelBus.setMute');
    nameCoreEdit(4, [write('slot.insert')]);
    expect(coreStepLabel({ steps: [4], target: 3 })).toBe('change 3');
  });
});
