/**
 * EntityResolver — arrangement instances (S-082): by id, by label, by host
 * scene, and by position ("the second chorus", "the last verse") counted in
 * timeline order among the name matches. Labels are free text, so role /
 * plugin words ("bass", "chorus") stay part of the name.
 */
import { describe, it, expect } from '@jest/globals';

import { resolveInstance, type InstanceCandidate } from '../entity-resolver';
import { tokenizeLabel } from '../entity-resolver-tokens';

const timeline: InstanceCandidate[] = [
  { id: 'i0', label: 'Intro', sceneName: 'Verse', index: 0 },
  { id: 'i1', label: 'Chorus 1', sceneName: 'Chorus', index: 1 },
  { id: 'i2', label: 'Verse 2', sceneName: 'Verse', index: 2 },
  { id: 'i3', label: 'Chorus 2', sceneName: 'Chorus', index: 3 },
  { id: 'i4', label: 'Bass drop', sceneName: 'Drop', index: 4 },
];
const pick = (selector: string): string | undefined => resolveInstance({ selector }, timeline).match?.id;

describe('tokenizeLabel', () => {
  it('keeps role / plugin words (they are the name in a label), drops stop words, lifts a position', () => {
    expect(tokenizeLabel('the second chorus')).toEqual({ name: 'chorus', position: 2, looksLikeId: false });
    expect(tokenizeLabel('Bass drop')).toEqual({ name: 'bass drop', looksLikeId: false });
    expect(tokenizeLabel('the last verse')).toMatchObject({ name: 'verse', position: -1 });
  });
});

describe('resolveInstance', () => {
  it('an id, an exact label, a label with a number', () => {
    expect(pick('i4')).toBe('i4');
    expect(pick('Bass drop')).toBe('i4');
    expect(pick('chorus 2')).toBe('i3');
    expect(pick('intro')).toBe('i0');
  });

  it('a host scene with several instances is ambiguous (ordered candidates), never first-match-wins', () => {
    const result = resolveInstance({ selector: 'the chorus' }, timeline);
    expect(result.status).toBe('ambiguous');
    expect(result.candidates?.map((c) => c.candidate.id).sort()).toEqual(['i1', 'i3']);
  });

  it('a position picks among the name matches in timeline order; "last" counts from the end', () => {
    expect(pick('the second chorus')).toBe('i3');
    expect(pick('the first chorus')).toBe('i1');
    expect(pick('the last verse')).toBe('i2');
    expect(pick('the second verse')).toBe('i2'); // Intro is a Verse instance too
    expect(pick('the first one')).toBe('i0'); // "one" is a stop word: a bare position
  });

  it('a bare position counts over the whole timeline', () => {
    expect(resolveInstance({ selector: 'first' }, timeline).match?.id).toBe('i0');
    expect(resolveInstance({ selector: 'last' }, timeline).match?.id).toBe('i4');
  });

  it('nothing matching is not_found; a UUID that is no instance is not_found', () => {
    expect(resolveInstance({ selector: 'Outro' }, timeline).status).toBe('not_found');
    expect(resolveInstance({ selector: '6f1c7a52-0000-4000-8000-000000000000' }, timeline).status).toBe('not_found');
  });
});

describe('resolveInstance — the editor\'s labels (S-108: "Chorus (2)")', () => {
  const editor: InstanceCandidate[] = [
    { id: 'v', label: 'Verse', sceneName: 'Verse', index: 0 },
    { id: 'c1', label: 'Chorus (1)', sceneName: 'Chorus', index: 1 },
    { id: 'c2', label: 'Chorus (2)', sceneName: 'Chorus', index: 2 },
    { id: 'd', label: 'Drop 2', sceneName: 'Drop', index: 3 },
  ];
  const find = (selector: string): string | undefined => resolveInstance({ selector }, editor).match?.id;

  it('"Chorus (2)", "chorus 2" and "the second chorus" all name the second chorus', () => {
    expect(find('Chorus (2)')).toBe('c2');
    expect(find('chorus 2')).toBe('c2');
    expect(find('the second chorus')).toBe('c2');
    expect(find('Chorus (1)')).toBe('c1');
  });

  it('a trailing ordinal no label spells counts in order ("Verse 1" = the only verse); a label that has the number wins', () => {
    expect(find('Verse 1')).toBe('v');
    expect(find('Drop 2')).toBe('d'); // a user label with a number is just a name
    expect(resolveInstance({ selector: 'Verse 2' }, editor).status).not.toBe('resolved'); // there is no second verse
  });
});

describe('resolveInstance — an ordinal past the name matches', () => {
  it('"the third chorus" with two is not_found (never the nearest one instead)', () => {
    expect(resolveInstance({ selector: 'the third chorus' }, timeline).status).toBe('not_found');
    expect(resolveInstance({ selector: 'Chorus 3' }, timeline).status).toBe('not_found');
  });
});
