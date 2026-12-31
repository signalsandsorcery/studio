import { act, renderHook, waitFor } from '@testing-library/react';
import { fnv1aHash, type CompiledLabGlyph } from '../../../shared/glyphs/glyph-compiler';
import { useDesktopSceneGlyphs } from '../useDesktopSceneGlyphs';

const glyph = (sceneId: string, digest: string): CompiledLabGlyph => ({ sceneId, digest, label: sceneId, hueDeg: fnv1aHash(digest) % 360 }) as CompiledLabGlyph;
let changed: (() => void) | undefined;
let getGlyphs: jest.Mock;
const page = window as unknown as { electronAPI?: unknown };
const bridge = page.electronAPI;

beforeEach(() => {
  changed = undefined;
  getGlyphs = jest.fn();
  page.electronAPI = { scene: { getGlyphs }, events: { onDomainEvent: (_: string, call: () => void) => { changed = call; return () => { changed = undefined; }; } } };
});
afterEach(() => { page.electronAPI = bridge; });

it('reads again when the document changes, and keeps what did not change', async () => {
  getGlyphs.mockImplementation(async () => ({ a: glyph('a', '1'), b: glyph('b', '1') }));
  const { result, unmount } = renderHook(() => useDesktopSceneGlyphs('song'));
  await waitFor(() => expect(Object.keys(result.current)).toEqual(['a', 'b']));
  const before = result.current;
  await act(async () => { changed!(); });
  expect(getGlyphs).toHaveBeenCalledTimes(2);
  expect(result.current).toBe(before);
  getGlyphs.mockImplementation(async () => ({ a: glyph('a', '2'), b: glyph('b', '1') }));
  await act(async () => { changed!(); });
  expect(result.current.a.digest).toBe('2');
  expect(result.current.b).toBe(before.b);
  unmount();
  expect(changed).toBeUndefined();
});

it('many changes while it reads are one more read', async () => {
  const answers: ((value: unknown) => void)[] = [];
  getGlyphs.mockImplementation(() => new Promise((answer) => { answers.push(answer); }));
  const { result } = renderHook(() => useDesktopSceneGlyphs('song'));
  act(() => { changed!(); changed!(); changed!(); });
  expect(getGlyphs).toHaveBeenCalledTimes(1);
  await act(async () => { answers[0]({ a: glyph('a', 'old') }); });
  expect(getGlyphs).toHaveBeenCalledTimes(2);
  await act(async () => { answers[1]({ a: glyph('a', 'new') }); });
  expect(result.current.a.digest).toBe('new');
  expect(getGlyphs).toHaveBeenCalledTimes(2);
});

it('shows none of the project before, survives a failed read, and asks nothing on Web', async () => {
  getGlyphs.mockImplementation(async () => ({ a: glyph('a', '1') }));
  const { result, rerender } = renderHook(({ id }: { id: string | null }) => useDesktopSceneGlyphs(id), { initialProps: { id: 'one' as string | null } });
  await waitFor(() => expect(result.current.a).toBeDefined());
  getGlyphs.mockImplementation(async () => { throw new Error('the engine is away'); });
  await act(async () => { changed!(); });
  expect(result.current.a).toBeDefined();
  await act(async () => { rerender({ id: 'two' }); });
  expect(result.current).toEqual({});
  getGlyphs.mockClear();
  await act(async () => { rerender({ id: null }); });
  expect(getGlyphs).not.toHaveBeenCalled();
});
