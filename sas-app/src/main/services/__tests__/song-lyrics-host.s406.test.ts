/**
 * @jest-environment node
 *
 * S-406 (D-206): the song lyrics' field ownership (S-391 table) and the absent built-in song writer (S-603).
 *
 * S-591C (D-879): the legacy lyrics_* handlers' music-DB bodies are gone (no legacy project is ever bound once the DB
 * is retired, D-672; on a core project the core handlers run: core-arrangement.s502.test.ts), so the cases that drove
 * them on a seeded DB with a stubbed bound project went with them. Their answer is pinned in
 * tools/__tests__/tools-no-legacy-db.s591c.test.ts.
 */
import { conceptFieldsFor, instanceKey, intentFieldKeys } from '../command-fields';
import { getSkillRegistration } from '../plugin-skill-handlers';

describe('the field-ownership entries (S-391 table, grown by S-406)', () => {
  it('section words, the description and the take pin are one-owner concepts; lyrics_pin_takes writes the pin via its owner', () => {
    expect(conceptFieldsFor('lyrics_set_section')).toEqual(['lyrics.section']);
    expect(conceptFieldsFor('lyrics_set_description')).toEqual(['lyrics.description']);
    expect(conceptFieldsFor('arrangement_assign_takes')).toEqual(['section.takePick']);
    expect(conceptFieldsFor('lyrics_pin_takes')).toEqual(['section.takePick']);
    expect(instanceKey('lyrics.section', 'i1')).toBe('section:i1:lyrics');
    expect(instanceKey('lyrics.description', 'a1')).toBe('arrangement:a1:songDescription');
    expect(intentFieldKeys('lyrics_set_section', [{ kind: 'arrangement', id: 'a1' }, { kind: 'section', id: 'i1' }, { kind: 'section', id: 'i2' }]).keys).toEqual([
      'section:i1:lyrics',
      'section:i2:lyrics',
    ]);
  });
});

describe('no built-in song writer (S-603: Synth V removed)', () => {
  it('the Synth V write_song_lyrics skill has no handler any more (the Lyrics tab shows its "no song writer" reason)', () => {
    expect(getSkillRegistration('@signalsandsorcery/synthv-generator', 'write_song_lyrics')).toBeUndefined();
  });
});
