/**
 * S-483 (doc 12 §2.5, §1.1): the project list with the flag on: both kinds, newest first, with kind, the Legacy
 * engine chip (core mode) and openable (a legacy project is refused under core-only). Pure over its inputs.
 */
import { describe, expect, it } from '@jest/globals';
import {
  LEGACY_ENGINE_LABEL,
  listedCoreName,
  listTimestampMs,
  mergeProjectLists,
  REFUSE_LEGACY_IN_CORE_ONLY,
  type LegacyListEntry,
} from '../core-project-session';
import type { LibraryProjectRow } from '../../library/library-index';

const legacy: LegacyListEntry[] = [
  { id: 'legacy-1', name: 'Old Song', boundProjectPath: '/u/projects/1.sasproj', updatedAt: '2026-11-03 10:00:00', fileExists: true },
  { id: 'legacy-2', name: 'Older', boundProjectPath: '/u/projects/2.sasproj', updatedAt: '2026-10-01 10:00:00', fileExists: false },
];

function row(p: string, uuid: string, updatedAt: string | null, lastOpened: string | null): LibraryProjectRow {
  return { path: p, uuid, name: p.split('/').pop()!.replace('.sasproject', ''), tempo: 120, updatedAt, lastOpened, thumbnail: null };
}

const core: LibraryProjectRow[] = [
  row('/m/New.sasproject', 'u-new', '2026-11-04T08:00:00Z', null),
  row('/m/Mid.sasproject', 'u-mid', '2026-10-15T00:00:00Z', '2026-11-03T11:00:00.000Z'),
];

describe('mergeProjectLists', () => {
  it('both kinds newest first; legacy rows carry the chip and are refused (D-672: the core is the only engine)', () => {
    const merged = mergeProjectLists(legacy, core, (p) => p !== '/m/Mid.sasproject');
    expect(merged.map((e) => e.id)).toEqual(['core:/m/New.sasproject', 'core:/m/Mid.sasproject', 'legacy-1', 'legacy-2']);
    expect(merged[0]).toMatchObject({ kind: 'core', openable: true, fileExists: true, uuid: 'u-new', boundProjectPath: '/m/New.sasproject' });
    // The later of the commit and the last open orders a core row.
    expect(merged[1]).toMatchObject({ updatedAt: '2026-11-03T11:00:00.000Z', fileExists: false });
    expect(merged[2]).toMatchObject({ kind: 'legacy', openable: false, refusal: REFUSE_LEGACY_IN_CORE_ONLY, engineLabel: LEGACY_ENGINE_LABEL, fileExists: true });
    // Legacy fields are passed through unchanged.
    expect(merged[3]).toMatchObject({ ...legacy[1] });
  });

  it('legacy rows are listed but not openable, with the doc 12 message', () => {
    const merged = mergeProjectLists(legacy, [], () => true);
    expect(merged.every((e) => e.kind === 'legacy' && e.openable === false && e.refusal === REFUSE_LEGACY_IN_CORE_ONLY)).toBe(true);
  });

  it('re-read N6: of packages sharing a uuid, only the later copies get the chip (the earliest is the original)', () => {
    const dup = [
      row('/m/A.sasproject', 'same', '2026-11-01T00:00:00Z', null),
      row('/m/A copy.sasproject', 'same', '2026-11-03T00:00:00Z', null),
      row('/m/B.sasproject', 'b', '2026-11-02T00:00:00Z', null),
    ];
    const merged = mergeProjectLists([], dup, () => true);
    expect(merged.filter((e) => e.duplicateUuid).map((e) => e.boundProjectPath)).toEqual(['/m/A copy.sasproject']);
  });

  it('reads SQLite datetime() as UTC and ISO strings as given', () => {
    expect(listTimestampMs('2026-11-03 10:00:00')).toBe(Date.parse('2026-11-03T10:00:00Z'));
    expect(listTimestampMs('2026-11-03T10:00:00.000Z')).toBe(Date.parse('2026-11-03T10:00:00Z'));
    expect(listTimestampMs(null)).toBe(0);
    expect(listTimestampMs('garbage')).toBe(0);
  });
});

describe('#584: an exported copy keeps its source name in project.json; the list tells the rows apart', () => {
  const named = (p: string, uuid: string, name: string, updatedAt: string): LibraryProjectRow => ({ ...row(p, uuid, updatedAt, null), name });

  it('the original keeps its name; the copy shows its folder name beside it', () => {
    const merged = mergeProjectLists(
      [],
      [named('/m/Song.sasproject', 'u-a', 'Song', '2026-11-04T08:00:00Z'), named('/b/Song export.sasproject', 'u-b', 'Song', '2026-11-05T08:00:00Z')],
      () => true
    );
    expect(merged.map((e) => e.name)).toEqual(['Song (Song export)', 'Song']);
    expect(new Set(merged.map((e) => e.name)).size).toBe(2);
  });

  it('a name only one package carries is left as it is, whatever its folder is called', () => {
    const merged = mergeProjectLists([], [named('/m/Folder X.sasproject', 'u-a', 'Song', '2026-11-04T08:00:00Z'), ...core], () => true);
    expect(merged.find((e) => e.uuid === 'u-a')?.name).toBe('Song');
  });

  it('both copies elsewhere: each shows its own folder (a same-named folder in another place stays plain)', () => {
    const shared = new Set(['Song']);
    expect(listedCoreName({ name: 'Song', path: '/x/Song.sasproject' }, shared)).toBe('Song');
    expect(listedCoreName({ name: 'Song', path: '/y/Song 2.sasproject' }, shared)).toBe('Song (Song 2)');
    expect(listedCoreName({ name: 'Other', path: '/y/Song 2.sasproject' }, shared)).toBe('Other');
    // The folder's name is read without its extension in whatever case that is written.
    expect(listedCoreName({ name: 'Song', path: '/x/Song.SASPROJECT' }, shared)).toBe('Song');
    expect(listedCoreName({ name: 'Song', path: '/y/Song 2.SasProject' }, shared)).toBe('Song (Song 2)');
  });

  it('distinguishes repeated exports that keep the source filename in different directories', () => {
    const source = named('/m/source/Song.sasproject', 'u-a', 'Song', '2026-11-04T08:00:00Z');
    const first = named('/m/backups/Song.sasproject', 'u-b', 'Song', '2026-11-05T08:00:00Z');
    const second = named('/m/again/Song.sasproject', 'u-c', 'Song', '2026-11-06T08:00:00Z');
    const renamed = named('/m/backups/Song export.sasproject', 'u-d', 'Song', '2026-11-07T08:00:00Z');
    const merged = mergeProjectLists([], [source, first, second, renamed], () => true);

    expect(merged.map(({ name, uuid, boundProjectPath }) => [name, uuid, boundProjectPath])).toEqual([
      ['Song (Song export)', 'u-d', renamed.path],
      ['Song (/m/again)', 'u-c', second.path],
      ['Song (/m/backups)', 'u-b', first.path],
      ['Song (/m/source)', 'u-a', source.path],
    ]);
    expect(source.name).toBe('Song');
  });
});
