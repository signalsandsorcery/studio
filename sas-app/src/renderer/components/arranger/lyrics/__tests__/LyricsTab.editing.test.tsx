/** Writing the song's words by hand: nothing typed is lost, a lock stays with its line, and Undo takes an edit back. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { applySongLyricsPatch } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type { SongLyrics, SongLyricsSectionPatch } from '../../../../../shared/types/song-lyrics.types';
import { LyricsTab, TYPING_PAUSE_MS } from '../LyricsTab';

const PLACED = [{ instanceId: 'v1', sceneId: 'V' }, { instanceId: 'c1', sceneId: 'C' }, { instanceId: 'c2', sceneId: 'C' }];
let doc: SongLyrics | null;
let song = 0;
let writes: Record<string, unknown>[];
let refuse: string | null;
let changed: () => void;
/** The words of a section in the project. */
const words = (id: string) => ({ lines: doc?.sections[id]?.lines ?? [], locks: doc?.sections[id]?.locks ?? [] });

function install(): void {
  doc = null;
  writes = [];
  refuse = null;
  const arrangementId = `a${++song}`;
  const execute = async (tool: string, { instanceId, vary, ...patch }: Record<string, unknown> = {}): Promise<unknown> => {
    await new Promise((done) => setTimeout(done, 20));
    void vary;
    if (tool === 'lyrics_get') {
      return { success: true, result: { success: true, message: '', changes: {
        projectId: 'p', arrangementId, description: doc?.description ?? '', spare: [], updatedAt: 1, songWriters: [],
        sections: PLACED.map((p, index) => {
          const s = doc?.sections[p.instanceId];
          return { ...p, sceneName: p.sceneId, label: p.instanceId, index, occurrence: 1, startBar: 1, bars: 4, lines: s?.lines ?? [], locks: s?.locks ?? [], hints: s?.hints ?? [], role: s?.role ?? null, sameAs: s?.sameAs ?? null, take: null, renderedSig: null, voiceTrackDbId: null, status: s?.lines.length ? 'written' : 'empty', inDocument: !!s };
        }),
      } } };
    }
    writes.push({ instanceId, ...patch });
    if (refuse) return { success: true, result: { success: false, message: refuse, error: 'busy', changes: {} } };
    if (tool === 'lyrics_set_description') doc = { ...(doc ?? { version: 1, arrangementId, sections: {}, spare: [], updatedAt: 1 }), description: String(patch.description) } as SongLyrics;
    else {
      const r = applySongLyricsPatch(doc, { arrangementId, placements: PLACED, now: 1 }, String(instanceId), patch as SongLyricsSectionPatch);
      if (!r.ok) return { success: true, result: { success: false, message: r.detail, error: r.reason, changes: {} } };
      doc = r.doc;
      return { success: true, result: { success: true, message: 'ok', changes: { instanceIds: r.change.instanceIds ?? [] } } };
    }
    return { success: true, result: { success: true, message: 'ok', changes: {} } };
  };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { tools: { execute }, events: { onDomainEvent: (_type: string, heard: () => void) => { changed = heard; return () => undefined; } } } });
}

const settled = (ms = 300): Promise<void> => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const undoRef: React.MutableRefObject<((redo: boolean) => void) | null> = { current: null };
async function open(): Promise<() => void> {
  const tab = render(<LyricsTab boundProjectId="p" arrangementDoc={song} selection={[]} onSelectSection={jest.fn()} onOpenSection={jest.fn()} undoRef={undoRef} />);
  await settled();
  return tab.unmount;
}
const field = (id: string) => screen.getByTestId(`lyrics-lines-${id}`) as HTMLTextAreaElement;
const type = (id: string, value: string): void => { fireEvent.change(field(id), { target: { value } }); };
/** Visit the field, type and leave it. */
async function write(id: string, value: string): Promise<void> {
  const start = screen.queryByTestId(`lyrics-write-words-${id}`);
  if (start) fireEvent.click(start);
  fireEvent.focus(field(id));
  type(id, value);
  fireEvent.blur(field(id));
  await settled();
}
const press = async (button: string): Promise<void> => { fireEvent.click(screen.getByTestId(button)); await settled(); };

describe('writing the words of a song', () => {
  beforeEach(() => { jest.useFakeTimers(); install(); });
  afterEach(() => { jest.useRealTimers(); });

  it('a section without a voice takes words', async () => {
    await open();
    expect(screen.queryByTestId('lyrics-lines-v1')).toBeNull();
    await write('v1', 'The rain is over\nThe road is dry\n');
    expect(words('v1').lines).toEqual(['The rain is over', 'The road is dry']);
    expect(field('v1').value).toBe('The rain is over\nThe road is dry');
  });

  it('typed words are kept without leaving the field, and typing goes on undisturbed', async () => {
    const close = await open();
    fireEvent.click(screen.getByTestId('lyrics-write-words-v1'));
    fireEvent.focus(field('v1'));
    type('v1', 'One\n');
    await settled(TYPING_PAUSE_MS + 100);
    expect(words('v1').lines).toEqual(['One']);
    expect(field('v1').value).toBe('One\n');
    type('v1', 'One\nTwo');
    close();
    await settled();
    expect(words('v1').lines).toEqual(['One', 'Two']);
  });

  it('words typed while the ones before are being written stay', async () => {
    await open();
    await write('v1', 'One');
    type('v1', 'One\nTwo');
    fireEvent.blur(field('v1'));
    type('v1', 'One\nTwo\nThree');
    await settled(200);
    expect(field('v1').value).toBe('One\nTwo\nThree');
    await settled(TYPING_PAUSE_MS + 100);
    expect(words('v1').lines).toEqual(['One', 'Two', 'Three']);
  });

  it('a refused write says why, keeps what was typed, and is tried once more when the tab closes', async () => {
    const close = await open();
    refuse = 'This section is being sung.';
    await write('v1', 'One');
    expect(screen.getByTestId('lyrics-error').textContent).toContain('This section is being sung.');
    expect(field('v1').value).toBe('One');
    refuse = null;
    close();
    await settled();
    expect(words('v1').lines).toEqual(['One']);
  });

  it('a lock stays with its line when lines come and go above it', async () => {
    await open();
    await write('v1', 'One\nTwo\nThree');
    await press('lyrics-lock-v1-1');
    expect(words('v1').locks).toEqual([1]);
    await write('v1', 'Zero\nOne\nTwo\nThree');
    expect(words('v1').locks).toEqual([2]);
    await write('v1', 'Two\nThree');
    expect(words('v1').locks).toEqual([0]);
    await write('v1', 'Three');
    expect(words('v1').locks).toEqual([]);
    // The same line twice: the lock stays on the one it was put on.
    await write('c1', 'la\nla\noh');
    await press('lyrics-lock-c1-1');
    await write('c1', 'hey\nla\nla\noh');
    expect(words('c1').locks).toEqual([2]);
    // Changed and locked in one go: the lock waits for the change.
    fireEvent.focus(field('c1'));
    type('c1', 'la\nla\noh');
    fireEvent.blur(field('c1'));
    fireEvent.click(screen.getByTestId('lyrics-lock-c1-0'));
    await settled();
    expect(words('c1')).toEqual({ lines: ['la', 'la', 'oh'], locks: [0, 1] });
  });

  it('Undo takes back one edit at a time, Redo makes it again, also after the tab was closed', async () => {
    const close = await open();
    await write('v1', 'One\nTwo');
    await write('v1', 'One\nNew');
    await press('lyrics-lock-v1-0');
    close();
    await open();
    await press('lyrics-undo');
    expect(words('v1')).toEqual({ lines: ['One', 'New'], locks: [] });
    act(() => undoRef.current!(false));
    await settled();
    expect(words('v1').lines).toEqual(['One', 'Two']);
    await press('lyrics-undo');
    expect(words('v1').lines).toEqual([]);
    expect((screen.getByTestId('lyrics-undo') as HTMLButtonElement).disabled).toBe(true);
    for (let i = 0; i < 3; i++) await press('lyrics-redo');
    expect(words('v1')).toEqual({ lines: ['One', 'New'], locks: [0] });
    expect((screen.getByTestId('lyrics-redo') as HTMLButtonElement).disabled).toBe(true);
  });

  it('what was typed in one visit is one step, however often it was saved', async () => {
    await open();
    await write('v1', 'One');
    fireEvent.focus(field('v1'));
    type('v1', 'One more');
    await settled(TYPING_PAUSE_MS + 100);
    type('v1', 'One more time');
    await settled(TYPING_PAUSE_MS + 100);
    fireEvent.blur(field('v1'));
    await settled();
    await press('lyrics-undo');
    expect(words('v1').lines).toEqual(['One']);
  });

  it('Undo of a repeated section gives both their own words back; the description is undone too', async () => {
    await open();
    await write('c1', 'La la');
    await write('c2', 'Oh no');
    await press('lyrics-repeat-c2');
    expect(words('c2').lines).toEqual(['La la']);
    await press('lyrics-undo');
    expect(doc!.sections.c2).toMatchObject({ lines: ['Oh no'] });
    expect(doc!.sections.c2.sameAs).toBeUndefined();
    const about = screen.getByTestId('lyrics-description');
    fireEvent.change(about, { target: { value: 'A train' } });
    fireEvent.blur(about);
    await settled();
    expect(doc!.description).toBe('A train');
    await press('lyrics-undo');
    expect(doc!.description).toBe('');
  });

  it('new words of somebody else show in a field whose own words are saved', async () => {
    await open();
    fireEvent.click(screen.getByTestId('lyrics-write-words-v1'));
    fireEvent.focus(field('v1'));
    type('v1', 'One');
    await settled(TYPING_PAUSE_MS + 100);
    doc = { ...doc!, sections: { ...doc!.sections, v1: { ...doc!.sections.v1, lines: ['Theirs'] } } };
    act(() => changed());
    await settled();
    expect(field('v1').value).toBe('Theirs');
  });

  it('Undo leaves words alone that somebody else changed since, and says so', async () => {
    await open();
    await write('v1', 'One');
    doc = { ...doc!, sections: { ...doc!.sections, v1: { ...doc!.sections.v1, lines: ['Theirs'] } } };
    await press('lyrics-undo');
    expect(words('v1').lines).toEqual(['Theirs']);
    expect(screen.getByTestId('lyrics-error').textContent).toContain('changed since');
    expect(field('v1').value).toBe('Theirs');
  });
});
