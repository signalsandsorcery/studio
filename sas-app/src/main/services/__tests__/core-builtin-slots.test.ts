/**
 * @jest-environment node
 *
 * An effect of an old project that the engine only carries along. The engine calls it `builtin`; an older one used
 * another word, which its projects may still hold. Studio knows it by either.
 */
jest.mock('electron', () => ({ ipcMain: { handle: () => undefined, on: () => undefined } }));

import { snapshot, songProject } from './fixtures/core-s3-transcripts';
import { parseCoreSnapshot, type CoreProjectModel } from '../core-document';
import { coreNoticeNames } from '../core-notice-names';
import { defaultSlotName } from '../../tools/lib/resolver-source';

type Json = Record<string, any>;
const ID = 'dddddddd-dddd-4ddd-8ddd-0000000000f1';

function read(type: string): CoreProjectModel {
  const project = songProject() as Json;
  const track = project.decks[0].scenes[0].tracks[0] as Json;
  track.chain = [...(track.chain ?? []), { type, id: ID, enabled: true, builtin: 'reverb' }];
  const parsed = parseCoreSnapshot(snapshot({ project, seq: 4, generation: 3 }), 0);
  if (!parsed.ok) throw new Error(`${parsed.path}: ${parsed.why}`);
  return parsed.value.project;
}

it.each(['builtin', 'tracktion'])('is known by its name when the project says "%s"', (type) => {
  const model = read(type);
  const slot = model.decks[0].scenes[0].tracks[0].chain.at(-1)!;
  expect([slot.type, defaultSlotName(slot)]).toEqual(['builtin', 'Reverb']);
  expect(coreNoticeNames(model).slot(ID)).toMatchObject({ plugin: 'Reverb' });
});

it('the names of a document are read once, and again for the document after a change', () => {
  const [model, changed] = [read('builtin'), read('builtin')];
  changed.decks[0].scenes[0].tracks[0].name = 'Renamed';
  const { id } = model.decks[0].scenes[0].tracks[0];
  expect(coreNoticeNames(model)).toBe(coreNoticeNames(model));
  expect(coreNoticeNames(changed).track(id)).toBe('Renamed');
  expect(coreNoticeNames(model).track(id)).not.toBe('Renamed');
});
