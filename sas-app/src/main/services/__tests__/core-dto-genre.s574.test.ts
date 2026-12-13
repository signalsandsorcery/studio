/**
 * S-574: a core scene's genre (its `meta['app.genre']`, S6) reaches the renderer's project DTO. Read as null before,
 * every panel's contract gate (`hasContract = (genre || contractPrompt) && chords`, LoopWorkstation) showed "Generate
 * a Contract" after a reload of a core project: the contract prompt text has no home on these projects yet.
 */
import { describe, it, expect } from '@jest/globals';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import { currentProjectDto } from '../core-dto-adapter';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID, snapshot, songProject } from './fixtures/core-s3-transcripts';

function doc(genre: unknown): CoreDocument {
  const project = songProject() as { decks: Array<{ scenes: Array<Record<string, unknown>> }> };
  const verse = project.decks[0]!.scenes.find((s) => s.id === IDS.verse)!;
  verse.meta = { ...((verse.meta as Record<string, unknown> | undefined) ?? {}), ...(genre === undefined ? {} : { 'app.genre': genre }) };
  const r = parseCoreSnapshot(snapshot({ seq: 3, project }), Date.UTC(2026, 10, 13));
  if (!r.ok) throw new Error(`${r.path}: ${r.why}`);
  return r.value;
}

function verseDto(genre: unknown): Record<string, unknown> {
  const dto = currentProjectDto(doc(genre), { id: PROJECT_REF_ID, path: PACKAGE_PATH });
  const scenes = (dto.project as { scenes: Array<Record<string, unknown>> }).scenes;
  return scenes.find((s) => s.id === IDS.verse)!;
}

describe('S-574: the scene genre in the core DTO', () => {
  it('a stored genre is the DTO genre; none, empty or not a string is null', () => {
    expect(verseDto('Funky Breaks').genre).toBe('Funky Breaks');
    expect(verseDto(undefined).genre).toBeNull();
    expect(verseDto('').genre).toBeNull();
    expect(verseDto(42).genre).toBeNull();
  });
});
