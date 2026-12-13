/**
 * S-550 slice A5 (note §3): the dry-run sheet's verdict and words.
 */
import { copyVerdict, COPY_MENU_LABEL, dataPartsNotCarriedLine, dataPartsNotCarriedOf, lanesDerivedLine, lanesDerivedOf, MAKE_THE_COPY, OPEN_THE_COPY, unrestorableLine, unrestorableOf } from '../copy-report';

const src = { nameShown: 'Song' };

describe('copyVerdict', () => {
  it('"Complete copy" when every list is empty', () => {
    expect(copyVerdict({ source: src, notCarried: [], different: [] })).toMatchObject({ complete: true, label: 'Complete copy', header: 'Copy of Song (new engine)' });
    expect(copyVerdict({ source: src, notCarried: [{ what: 'x', count: 0 }], different: [] }).complete).toBe(true);
  });
  it('"Partial copy: N things will not come across", N counted', () => {
    expect(copyVerdict({ source: src, notCarried: [{ what: 'a', count: 2 }, { what: 'b', count: 1 }], different: [] }).label).toBe('Partial copy: 3 things will not come across');
    expect(copyVerdict({ source: src, notCarried: [{ what: 'a', count: 1 }], different: [] }).label).toBe('Partial copy: 1 thing will not come across');
  });
  it('nothing lost but something different is complete, and says so (a difference is not a loss)', () => {
    expect(copyVerdict({ source: src, notCarried: [], different: [{ what: 'd', count: 1 }] })).toMatchObject({ complete: true, label: 'Complete copy: some things will be different' });
    expect(copyVerdict({ source: src, notCarried: [{ what: 'x', count: 0 }], different: [{ what: 'd', count: 0 }] }).label).toBe('Complete copy');
  });
  it('a loss makes it partial whatever the differences', () => {
    expect(copyVerdict({ source: src, notCarried: [{ what: 'a', count: 1 }], different: [{ what: 'd', count: 4 }] })).toMatchObject({ complete: false, label: 'Partial copy: 1 thing will not come across' });
  });
  it('the words never say convert, upgrade, migrate or replace', () => {
    for (const w of [MAKE_THE_COPY, OPEN_THE_COPY, COPY_MENU_LABEL, copyVerdict({ source: src, notCarried: [{ what: 'a', count: 1 }], different: [] }).label]) {
      expect(w).not.toMatch(/convert|upgrade|migrat|replac/i);
    }
  });
});

describe('S-627: stageB.lanesDerived', () => {
  it('reads convert-report/1 stageB.lanesDerived (fresh track ids); anything else is "stage B did not say"', () => {
    expect(lanesDerivedOf({ schema: 'convert-report/1', stageB: { lanesDerived: ['a', 'b'] } })).toEqual(['a', 'b']);
    expect(lanesDerivedOf({ schema: 'convert-report/1', stageB: { lanesDerived: [] } })).toEqual([]);
    expect(lanesDerivedOf({ schema: 'convert-report/1', stageB: 'not run (stage A only)' })).toBeNull();
    expect(lanesDerivedOf({ schema: 'convert-report/1', stageB: {} })).toBeNull(); // a stage B before S-628
    expect(lanesDerivedOf({ stageB: { lanesDerived: [1] } })).toBeNull();
    expect(lanesDerivedOf(null)).toBeNull();
  });
  it('the sheet line: only when stage B marked some; never the words convert, upgrade, migrate or replace', () => {
    expect(lanesDerivedLine(null)).toBeNull();
    expect(lanesDerivedLine(0)).toBeNull();
    expect(lanesDerivedLine(1)).toBe('1 volume lane comes from Animate fades: Animate keeps it up to date in the copy');
    expect(lanesDerivedLine(3)).toBe('3 volume lanes come from Animate fades: Animate keeps them up to date in the copy');
    expect(lanesDerivedLine(3)).not.toMatch(/convert|upgrade|migrat|replac/i);
  });
});

describe('S-677 / D-527: frozen tracks that cannot be fully unfrozen, in plain words', () => {
  const T = '00000000-0000-4000-8000-000000000001';
  const S = '00000000-0000-4000-8000-0000000000aa';
  const names = [{ trackId: T, name: 'Lead', slots: { [S]: 'RC-20 Retro Color' } }];

  it("names the song, the track and the plugin from stage B's freezes[i].unrestorable (by slot, or by its own name)", () => {
    const stageB = { stageB: { freezes: [{ index: 9, trackId: T, unrestorable: [{ slotId: S, why: 'its state is not carried' }, { plugin: 'Serum', why: 'it does not load on the new engine' }] }, { index: 10, trackId: 'x', unrestorable: [] }] } };
    const items = unrestorableOf(stageB, 'Second Rain', names);
    expect(items).toEqual([
      { song: 'Second Rain', track: 'Lead', plugin: 'RC-20 Retro Color', why: 'its state is not carried' },
      { song: 'Second Rain', track: 'Lead', plugin: 'Serum', why: 'it does not load on the new engine' },
    ]);
    expect(unrestorableLine(items[0] as (typeof items)[number])).toBe("Second Rain, Lead: RC-20 Retro Color can't be fully unfrozen (its state is not carried). The track stays frozen on its v1 sound.");
  });

  it('nothing to say when stage B said nothing (stage A only, or an older stage B)', () => {
    expect(unrestorableOf(null, 'S', names)).toEqual([]);
    expect(unrestorableOf({ stageB: { freezes: [{ trackId: T }] } }, 'S', names)).toEqual([]);
    expect(unrestorableOf({ freezes: [{ trackId: 'unknown', unrestorable: ['why'] }] }, 'S', [])).toEqual([{ song: 'S', track: 'a frozen track', plugin: 'a plugin', why: 'why' }]);
  });
});

describe('S-685: stored parts of large panel values stage B could not carry', () => {
  it("reads stage B's dataNotCarried entries for convert.putData only, and says them in plain words", () => {
    const stageB = { stageB: { dataNotCarried: [
      { index: 7, command: 'convert.putData', value: 'a'.repeat(64), why: 'over the 268435456 distinct data bytes a project holds (D27)' },
      { index: 9, target: { kind: 'track', id: 'x' }, key: 'p/soundHistory', why: 'its value names data/x.json, which the copy does not hold' },
    ] } };
    const whys = dataPartsNotCarriedOf(stageB);
    expect(whys).toEqual(['over the 268435456 distinct data bytes a project holds (D27)']);
    expect(dataPartsNotCarriedLine(whys)).toBe('1 stored part of large panel values (sound histories) could not be carried, so its value is left out: over the 268435456 distinct data bytes a project holds (D27)');
    expect(dataPartsNotCarriedOf(null)).toEqual([]);
    expect(dataPartsNotCarriedLine([])).toBeNull();
    expect(dataPartsNotCarriedLine(['x'])).not.toMatch(/convert|upgrade|migrat|replac/i);
  });
});
