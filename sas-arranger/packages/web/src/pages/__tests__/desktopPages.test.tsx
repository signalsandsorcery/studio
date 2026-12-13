// @vitest-environment jsdom
/**
 * The desktop-arrangement page and the public share page, wired end to end
 * with the REAL sync session and editor; only the gateway hooks are mocked.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  applyOps,
  canonicalJson,
  CONTRACT_VERSION,
  type ArrangementContract,
  type ArrangementDoc,
  type Op,
  type OpsResponse,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import { buildRowLayout, buildTimelineModel, cellCenter } from '@signalsandsorcery/arranger-ui';

const FIXTURES = resolve(__dirname, '../../../../contract/fixtures');
const read = <T,>(rel: string): T => JSON.parse(readFileSync(resolve(FIXTURES, rel), 'utf8')) as T;
const CATALOG = read<SceneCatalog>('literal/catalog.json');
const DOC: ArrangementDoc = applyOps(null, read<Op[]>('literal/paint/ops.json')).doc!;
const CONTRACT = read<ArrangementContract>('literal/paint/contract.json');

const posted: Array<{ draftId: string; ops: Op[] }> = [];
const api = vi.hoisted(() => ({
  shared: null as unknown,
  sharedError: null as unknown,
  share: { supported: false, share: null } as unknown,
  shareError: null as Error | null,
  /** The head's lineages when a test sets them (default: a1, the one desktop arrangement). */
  arrangements: null as unknown[] | null,
  /** The head doc's `availability` (S-197) when a test sets it. */
  availability: null as unknown,
  /** The head draft has no audio yet (just edited on the web). */
  noAudio: false,
  /** POST /drafts/{id}/preview (S-198). */
  requestPreview: null as null | ((id: string) => Promise<void>),
  /** Rows the desktop composer silences (S-198), as the gateway's catalog marks them. */
  silenced: null as Record<string, 'muted' | 'solo' | 'bus'> | null,
  /** The head's presigned stems (S-198 live playback); null = not offered. */
  stemUrls: null as unknown,
  /** Another device's batches since d0 (S-199), served by ops-since. */
  remote: null as null | { ops: Op[]; batches: unknown[] },
  /** GET …/versions (S-199) and the docs of the drafts it names. */
  versions: null as unknown,
  versionDocs: {} as Record<string, ArrangementDoc>,
  snapshots: [] as ArrangementDoc[],
  /** Share link create / revoke calls (S-202). */
  shareCalls: [] as string[],
  /** The head doc when a test sets one (default: the paint fixture). */
  doc: null as ArrangementDoc | null,
}));
const catalogNow = (): SceneCatalog =>
  api.silenced ? { ...CATALOG, tracks: CATALOG.tracks.map((t) => (api.silenced![t.id] ? { ...t, composerSilenced: api.silenced![t.id] } : t)) } : CATALOG;

vi.mock('../../api', () => ({
  useProject: () => ({ isLoading: false, data: { title: 'Demo project', scenes: [] } }),
  useProjectHead: () => ({
    isLoading: false,
    data: {
      project_id: 'p1',
      contract_version: CONTRACT_VERSION,
      arrangements: api.arrangements ?? [
        {
          arrangement_id: 'a1',
          origin: 'desktop',
          doc_id: 'arr-paint',
          title: 'Album mix',
          head_draft_id: 'd0',
          doc_hash: null,
          contract_version: CONTRACT_VERSION,
          status: 'ready',
          preview_status: 'ready',
          master_source: null,
          head_created_at: '2026-09-29T10:00:00Z',
          proposals: [{ draft_id: 'p9', parent_draft_id: 'd0', proposal_source: 'remix', status: 'queued', created_at: '2026-09-29T10:05:00Z' }],
        },
      ],
    },
  }),
  useContractInfo: () => ({ data: { contract_version: CONTRACT_VERSION, schema: 'sas-arrangement/1' } }),
  useDraft: (id: string | null) => ({
    data: id
      ? api.noAudio
        ? { draft_id: id, playback: null, audio_url: null, contract: CONTRACT, catalog: catalogNow(), preview_status: 'skipped' }
        : { draft_id: id, playback: 'server_preview', audio_url: 'https://x.test/a.m4a', contract: CONTRACT, catalog: catalogNow(), preview_status: 'ready' }
      : undefined,
  }),
  useStemUrls: () => ({ data: api.stemUrls ?? undefined }),
  headPollMs: () => 5_000,
  useArrangementVersions: () => ({ data: api.versions ?? undefined, isLoading: false, error: null }),
  useFetchDraftDoc: () => async (id: string) => ({ source: 'stored', draft_id: id, doc: api.versionDocs[id] }),
  useSnapshotPoster: () => async (_arrangementId: string, doc: ArrangementDoc) => void api.snapshots.push(doc),
  useRequestPreview: () => ({ request: (id: string) => api.requestPreview?.(id) ?? Promise.resolve(), isPending: false, error: null }),
  useDraftDoc: (id: string | null) => ({
    data: id ? { source: 'stored', draft_id: id, doc: api.doc ?? DOC, catalog: catalogNow(), ...(api.availability ? { availability: api.availability } : {}) } : undefined,
  }),
  usePeaks: () => ({ data: undefined }),
  useShare: () => ({ data: api.share }),
  useShareMutations: () => ({
    create: async (rotate?: boolean) => void api.shareCalls.push(rotate ? 'rotate' : 'create'),
    revoke: async () => void api.shareCalls.push('revoke'),
    isPending: false,
    error: api.shareError,
  }),
  useSyncTransport: () => ({
    postOps: async (draftId: string, ops: Op[]): Promise<OpsResponse> => {
      posted.push({ draftId, ops });
      const next = applyOps(DOC, ops, { catalog: CATALOG });
      const { createHash } = await import('node:crypto');
      return {
        changed: true,
        draft_id: 'd1',
        head_draft_id: 'd1',
        parent_draft_id: draftId,
        arrangement_id: 'a1',
        bundle_id: 'b',
        doc_hash: createHash('sha256').update(canonicalJson(next.doc)).digest('hex'),
        contract_version: CONTRACT_VERSION,
        preview_status: 'pending',
        applied: next.applied,
        dropped: [],
      };
    },
    getDoc: async (draftId: string) => ({ source: 'stored', draft_id: draftId, doc: api.remote && draftId === 'd1' ? applyOps(DOC, api.remote.ops).doc! : DOC }),
    opsSince: async () => {
      if (!api.remote) throw new Error('not_ancestor');
      return { ops: api.remote.ops, batches: api.remote.batches };
    },
    sha256: async (text: string) => (await import('node:crypto')).createHash('sha256').update(text).digest('hex'),
  }),
  usePublicShare: () => ({ isLoading: false, data: api.shared, error: api.sharedError, refetch: vi.fn() }),
}));

import { ProjectArrangementLink } from '../../components/ProjectArrangementLink';
import { ArrangementPage } from '../ArrangementPage';
import { SharedMixPage } from '../SharedMixPage';

beforeAll(() => {
  if (typeof window.PointerEvent === 'undefined') {
    class PointerEventShim extends MouseEvent {
      readonly pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? 'mouse';
      }
    }
    (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventShim;
  }
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  api.availability = null;
  api.doc = null;
  api.noAudio = false;
  api.requestPreview = null;
  api.silenced = null;
  api.stemUrls = null;
  api.remote = null;
  api.versions = null;
  api.versionDocs = {};
  api.snapshots = [];
  api.shareCalls = [];
  api.share = { supported: false, share: null };
  api.shareError = null;
  api.arrangements = null;
});

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/p/:projectId/arrangement" element={<ArrangementPage />} />
        <Route path="/p/:projectId/a/:arrangementId" element={<ArrangementPage />} />
        <Route path="/s/:token" element={<SharedMixPage />} />
      </Routes>
    </MemoryRouter>
  );

describe('ArrangementPage', () => {
  it('plays the labelled preview, shows the arrangement read-only, and lists proposals', () => {
    const { container } = renderAt('/p/p1/a/a1');
    expect(screen.getByRole('heading', { name: 'Album mix' })).toBeTruthy();
    expect(container.querySelector('.mix-badge')?.textContent).toMatch(/^Preview \(no bus FX\)/);
    expect(screen.getByRole('status').textContent).toBe('Synced · #d0');
    expect(container.querySelectorAll('[data-sas-part="instance"]')).toHaveLength(3);
    expect(container.querySelector('[data-sas-part="arranger"]')?.hasAttribute('data-sas-readonly')).toBe(true);
    expect(container.querySelector('[data-sas-part="resize-handle"]')).toBeNull();
    expect(container.querySelector('.proposal-row')?.textContent).toMatch(/^Proposal · remix/);
  });

  it('loop this instance: ⟲ loops it (pressed), again stops; in Edit the scene chips are offered, the treatment row hidden (S-197, S-302)', () => {
    const { container } = renderAt('/p/p1/a/a1');
    const loops = () => [...container.querySelectorAll('[data-sas-part="loop-instance"]')] as HTMLButtonElement[];
    expect(loops()).toHaveLength(3);
    fireEvent.click(loops()[1]);
    expect(loops().map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    fireEvent.click(loops()[1]);
    expect(loops().map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false']);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(container.querySelectorAll('[data-sas-part="palette-scene"]').length).toBeGreaterThan(0);
    // Steve (D-116): one row of chips, the scenes; treatments placed elsewhere still play and edit.
    expect(container.querySelector('[data-sas-part="treatment-palette"]')).toBeNull();
  });

  it('the loop (S-177): on by default over the whole arrangement; ⟲ loops a section (again → the whole); off stops it; the mix goes round past its end', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    try {
      const { container } = renderAt('/p/p1/a/a1');
      const part = (name: string) => container.querySelector(`[data-sas-part="${name}"]`) as HTMLElement;
      const bounds = () => [part('loop-start').dataset.beat, part('loop-end').dataset.beat];
      const total = buildTimelineModel(DOC, CATALOG).totalBeats;
      expect(bounds()).toEqual(['0', String(total)]);
      expect(part('loop-toggle').getAttribute('aria-pressed')).toBe('true');
      const audio = container.querySelector('audio') as HTMLAudioElement;
      fireEvent(audio, new Event('ended'));
      expect([audio.currentTime, play.mock.calls.length]).toEqual([0, 1]); // round again from the top

      const loops = () => [...container.querySelectorAll('[data-sas-part="loop-instance"]')] as HTMLButtonElement[];
      fireEvent.click(loops()[1]);
      expect(bounds()).toEqual(['32', '64']); // paint: the chorus, 8 bars from beat 32
      fireEvent(audio, new Event('ended'));
      expect(audio.currentTime).toBe(16); // 32 beats at 120 BPM
      fireEvent.click(loops()[1]);
      expect(bounds()).toEqual(['0', String(total)]);

      fireEvent.click(part('loop-toggle'));
      expect(part('loop-toggle').getAttribute('aria-pressed')).toBe('false');
      play.mockClear();
      fireEvent(audio, new Event('ended'));
      expect(play).not.toHaveBeenCalled();
    } finally {
      play.mockRestore();
    }
  });

  it('Edit → Draw (B) → paint a cell → one CAS push of that op, then synced on the new head', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    posted.length = 0;
    const { container } = renderAt('/p/p1/a/a1');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.keyDown(container.querySelector('[data-sas-part="arranger"]') as HTMLElement, { key: 'b' });
    expect(container.querySelector('[data-sas-part="arranger"]')?.hasAttribute('data-sas-readonly')).toBe(false);
    // Web parity (S-197): the palette is offered while editing, and the lanes paint.
    expect(container.querySelector('[data-sas-part="palette"]')).not.toBeNull();
    const model = buildTimelineModel(DOC, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const p = cellCenter(model, layout, 12, 't_b_lead' as never, { instanceIndex: 1, bar: 3 });
    const lanes = container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y, button: 0 });
    expect(screen.getByRole('status').textContent).toBe('1 change not synced yet…');
    // The push goes ~1.5 s after the gesture ends (S-199), not before.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(posted).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(posted).toEqual([{ draftId: 'd0', ops: [{ op: 'set_layer_play', variantId: 'arr-paint:v2', trackId: 't_b_lead', play: 'off' }] }]);
    expect(screen.getByRole('status').textContent).toBe('Synced · #d1');
  });
});

describe('ShareControls', () => {
  it('without a link: offers one, and says why minting failed', () => {
    api.share = { supported: true, share: null };
    api.shareError = new Error('Share links are not configured on this server.');
    renderAt('/p/p1/a/a1');
    expect(screen.getByRole('button', { name: 'Create share link' })).toBeTruthy();
    expect(screen.getByText('Share links are not configured on this server.')).toBeTruthy();
  });

  it('an error line has a Copy for its exact text (S-180)', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    try {
      api.share = { supported: true, share: null };
      api.shareError = new Error('Share links are not configured on this server.');
      renderAt('/p/p1/a/a1');
      const copy = screen.getByRole('button', { name: 'Copy: Share links are not configured on this server.' });
      await act(async () => {
        fireEvent.click(copy);
      });
      expect(writeText).toHaveBeenCalledWith('Share links are not configured on this server.');
      expect(copy.textContent).toBe('Copied');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a live link the server can no longer show: never renders a /s/null url, offers a new link or turning it off', () => {
    api.share = { supported: true, share: { token: null, created_at: '2026-09-29T10:00:00Z' } };
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('.share-url')).toBeNull();
    expect(container.innerHTML).not.toContain('/s/null');
    expect(screen.getByText(/can’t be shown again/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New link' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeTruthy();
  });

  it('a live link: the public url, ready to copy', () => {
    api.share = { supported: true, share: { token: 'tok', created_at: '2026-09-29T10:00:00Z' } };
    const { container } = renderAt('/p/p1/a/a1');
    expect((container.querySelector('.share-url') as HTMLInputElement).value).toMatch(/\/s\/tok$/);
  });
});

describe('ArrangementPage — select and delete (light region edits, S-096)', () => {
  it('Edit → click the lead run → Delete: one CAS push; sections copy, paste and delete too (S-197)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    posted.length = 0;
    const { container } = renderAt('/p/p1/a/a1');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const arranger = container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
    const model = buildTimelineModel(DOC, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const p = cellCenter(model, layout, 12, 't_b_lead' as never, { instanceIndex: 1, bar: 1 });
    const lanes = container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y - 4, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y - 4, button: 0 });
    fireEvent.keyDown(arranger, { key: 'Delete' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    // The chorus lead played bars 1–2 (mask 11001100): the run goes, the rest stays.
    expect(posted).toEqual([{ draftId: 'd0', ops: [{ op: 'set_layer_play', variantId: 'arr-paint:v2', trackId: 't_b_lead', play: { mask: '00001100' } }] }]);
    // A section copied, pasted, and the pasted copy deleted: one push.
    posted.length = 0;
    const chorus = container.querySelector('[data-instance-id="arr-paint:i2"]') as HTMLElement;
    fireEvent.pointerDown(chorus, { clientX: 5, clientY: 5, button: 0 });
    fireEvent.pointerUp(chorus, { clientX: 5, clientY: 5, button: 0 });
    fireEvent.keyDown(arranger, { key: 'c', metaKey: true });
    fireEvent.keyDown(arranger, { key: 'v', metaKey: true });
    fireEvent.keyDown(arranger, { key: 'Delete' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    // Web parity (S-197, D-081): a section copies, pastes (a copy after it, selected) and deletes here too.
    expect(posted.flatMap((p) => p.ops.map((op) => op.op))).toEqual(['insert_instance', 'delete_instance']);
  });
});

describe('SharedMixPage', () => {
  it('plays the shared latest mix with its label, and says so when the link is off', () => {
    api.shared = { title: 'Album mix', project_title: 'Demo project', playback: 'desktop_master', audio_url: 'https://x.test/m.wav', master_report: { lufs_i: -14 }, updated_at: '2026-09-29T10:00:00Z' };
    api.sharedError = null;
    const { container, unmount } = renderAt('/s/tok');
    expect(screen.getByRole('heading', { name: 'Album mix' })).toBeTruthy();
    expect(container.querySelector('.mix-badge')?.textContent).toMatch(/^Desktop mix · -14.0 LUFS/);
    unmount();
    api.shared = null;
    api.sharedError = Object.assign(new Error('share_not_found'), { status: 404 });
    const gone = renderAt('/s/gone');
    expect(screen.getByText(/turned off by its owner/)).toBeTruthy();
    gone.unmount();
    // Rate-limited is NOT "turned off": the visitor is told to come back.
    api.sharedError = Object.assign(new Error('rate limited'), { status: 429 });
    renderAt('/s/busy');
    expect(screen.queryByText(/turned off by its owner/)).toBeNull();
    expect(screen.getByText(/a lot of plays/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('one arrangement per project (D-051)', () => {
  const desktop = (id: string, title: string, at: string) => ({
    arrangement_id: id,
    origin: 'desktop',
    doc_id: `doc-${id}`,
    title,
    head_draft_id: 'd0',
    doc_hash: null,
    contract_version: CONTRACT_VERSION,
    status: 'ready',
    preview_status: 'ready',
    master_source: null,
    head_created_at: at,
  });

  it('/p/:id/arrangement opens the project’s arrangement directly, without naming it', () => {
    renderAt('/p/p1/arrangement');
    expect(screen.getByRole('heading', { name: 'Album mix' })).toBeTruthy();
  });

  it('with pre-D-051 leftovers: the newest; the old one still opens by its own link', () => {
    api.arrangements = [desktop('a0', 'Old mix', '2026-09-01T00:00:00Z'), desktop('a1', 'Album mix', '2026-09-29T00:00:00Z')];
    renderAt('/p/p1/arrangement');
    expect(screen.getByRole('heading', { name: 'Album mix' })).toBeTruthy();
    cleanup();
    renderAt('/p/p1/a/a0');
    expect(screen.getByRole('heading', { name: 'Old mix' })).toBeTruthy();
  });

  it('before the first desktop sync: says how it gets there', () => {
    api.arrangements = [];
    renderAt('/p/p1/arrangement');
    expect(screen.getByText(/No arrangement yet — arrange this project in the desktop app/)).toBeTruthy();
  });

  it('the project page shows ONE link to it — never a list — and nothing before it exists', () => {
    const head = (arrangements: unknown[]) => ({ project_id: 'p1', contract_version: CONTRACT_VERSION, arrangements }) as never;
    const { container } = render(
      <MemoryRouter>
        <ProjectArrangementLink projectId="p1" head={head([desktop('a0', 'Old mix', '2026-09-01T00:00:00Z'), desktop('a1', 'Album mix', '2026-09-29T00:00:00Z')])} />
      </MemoryRouter>
    );
    const links = [...container.querySelectorAll('a')];
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Album mix', '/p/p1/arrangement']]);
    expect(container.querySelector('ul')).toBeNull();
    cleanup();
    const empty = render(
      <MemoryRouter>
        <ProjectArrangementLink projectId="p1" head={head([])} />
      </MemoryRouter>
    );
    expect(empty.container.innerHTML).toBe('');
  });
});

describe('the arranger on a phone (S-197, D-084..D-087)', () => {
  /** A phone held sideways (or upright): the media queries the page asks. */
  const phone = (portrait: boolean) => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('pointer: coarse') ? true : query.includes('portrait') ? portrait : false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  };
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
  const touch = (x: number, y: number) => ({ clientX: x, clientY: y, pointerType: 'touch', pointerId: 1, button: 0 });
  // The phone theme (rows 44, groups 26) at the phone's starting zoom (8 px a beat).
  const phoneCell = (trackId: string, instanceIndex: number, bar: number) => {
    const model = buildTimelineModel(DOC, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 44, groupHeight: 26 });
    return cellCenter(model, layout, 8, trackId as never, { instanceIndex, bar });
  };

  it('sideways: the phone shell, its sync status and the rail; a tap selects, Delete and Undo go out as ops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    posted.length = 0;
    phone(false);
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('[data-sas-part="phone-arranger"]')).not.toBeNull();
    expect(container.querySelector('[data-sas-part="tool-toggle"]')).toBeNull();
    expect((container.querySelector('[data-sync]') as HTMLElement).textContent).toBe('Synced');
    const rail = () => [...container.querySelectorAll('.phone-rail button')].map((b) => b.getAttribute('aria-label'));
    expect(rail()).toEqual(['Select', 'Draw', 'Add', 'Paste', 'Loop', 'Fit']);
    const lanes = container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    const p = phoneCell('t_b_chords', 1, 3);
    fireEvent.pointerDown(lanes, touch(p.x, p.y));
    fireEvent.pointerUp(window, touch(p.x, p.y));
    expect(rail()).toEqual(['Split', 'Join', 'Copy', 'Paste', 'Duplicate', 'Loop this', 'Delete']);
    fireEvent.click(container.querySelector('.phone-rail [data-action="delete"]') as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    // Deleting the clip: the bars go off (and its fade with them).
    const deleted = posted.at(-1)!.ops;
    expect(deleted.map((op) => op.op)).toEqual(['set_layer_play', 'set_layer_fade']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    // Undo sends the exact inverse as new ops: the bars back on, the fade back.
    const undone = posted.at(-1)!.ops;
    expect(undone.map((op) => op.op).sort()).toEqual(['set_layer_fade', 'set_layer_play']);
    const play = (ops: Op[]) => (ops.find((op) => op.op === 'set_layer_play') as { play: unknown }).play;
    expect(play(undone)).not.toEqual(play(deleted));
  });

  it('upright: "Rotate your phone to arrange", no editor', () => {
    phone(true);
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('[data-sas-part="rotate-prompt"]')?.textContent).toMatch(/Rotate your phone to arrange/);
    expect(container.querySelector('[data-sas-part="lanes"]')).toBeNull();
  });

  it('long-press a track name: its menu, and Copy track ID copies the exact id', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    phone(false);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    try {
      const { container } = renderAt('/p/p1/a/a1');
      const row = container.querySelector('[data-sas-part="track"][data-track-id="t_b_lead"]') as HTMLElement;
      fireEvent.pointerDown(row, touch(30, 200));
      act(() => {
        vi.advanceTimersByTime(500);
      });
      fireEvent.pointerUp(window, touch(30, 200));
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy track ID' }));
      });
      expect(writeText).toHaveBeenCalledWith('t_b_lead');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Add: the palette sheet greys scenes the desktop has not uploaded yet', () => {
    phone(false);
    api.availability = { scene_ids: ['sc_a', 'sc_b'], track_ids_with_stems: CATALOG.tracks.filter((t) => t.homeSceneId !== 'sc_c').map((t) => t.id) };
    const { container } = renderAt('/p/p1/a/a1');
    fireEvent.click(container.querySelector('.phone-rail [data-action="add"]') as HTMLElement);
    const bridge = container.querySelector('[data-sas-part="palette-sheet"] [data-scene-id="sc_c"]') as HTMLElement;
    expect([bridge.getAttribute('aria-disabled'), bridge.title]).toEqual(['true', 'C bridge: not uploaded from the desktop yet']);
  });

  it('edits not synced yet survive a reload, and push on the next open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    posted.length = 0;
    phone(false);
    const first = renderAt('/p/p1/a/a1');
    const lanes = first.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    const p = phoneCell('t_b_chords', 1, 3);
    fireEvent.pointerDown(lanes, touch(p.x, p.y));
    fireEvent.pointerUp(window, touch(p.x, p.y));
    fireEvent.click(first.container.querySelector('.phone-rail [data-action="delete"]') as HTMLElement);
    first.unmount(); // closed before the push
    expect(posted).toEqual([]);
    expect(window.localStorage.getItem('sas-arranger:pending:a1')).toContain('set_layer_play');
    const second = renderAt('/p/p1/a/a1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(posted.map((x) => x.ops.map((op) => op.op))).toEqual([['set_layer_play', 'set_layer_fade']]);
    expect(second.container.querySelector('.phone-notes')?.textContent).toMatch(/Picked up 2 unsynced change\(s\) from before/);
  });
});

describe('what plays, and composer-silenced rows (S-197, S-198)', () => {
  const phone = () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('pointer: coarse'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  };
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it('the phone says which mix plays; a head with no audio yet offers "Render my edits"', () => {
    phone();
    const first = renderAt('/p/p1/a/a1');
    expect(first.container.querySelector('[data-sas-part="head-audio"]')?.textContent).toBe('Cloud preview');
    first.unmount();
    api.noAudio = true;
    api.requestPreview = vi.fn(() => Promise.resolve());
    const { container } = renderAt('/p/p1/a/a1');
    fireEvent.click(container.querySelector('[data-sas-part="render-edits"]') as HTMLElement);
    expect(api.requestPreview).toHaveBeenCalledWith('d0');
  });

  it('the desktop browser page offers it too', () => {
    api.noAudio = true;
    api.requestPreview = vi.fn(() => Promise.resolve());
    renderAt('/p/p1/a/a1');
    fireEvent.click(screen.getByRole('button', { name: 'Render my edits' }));
    expect(api.requestPreview).toHaveBeenCalledWith('d0');
  });

  it("a row the desktop composer silences reads silenced, with the composer's reason", () => {
    api.silenced = { t_b_lead: 'muted' };
    const { container } = renderAt('/p/p1/a/a1');
    const row = container.querySelector('[data-sas-part="track"][data-track-id="t_b_lead"]') as HTMLElement;
    expect(row.dataset.audible).toBe('false');
    expect(row.querySelector('[data-sas-part="external-mute"]')?.textContent).toBe('muted in Compose');
  });
});

describe('live playback (S-198)', () => {
  /** A minimal Web Audio for jsdom: it decodes anything to a long silent stem and records what starts. */
  const started: number[] = [];
  class FakeAudioContext {
    currentTime = 0;
    sampleRate: number;
    state = 'suspended';
    destination = {};
    constructor(opts: { sampleRate: number }) {
      this.sampleRate = opts.sampleRate;
    }
    async resume() {
      this.state = 'running';
    }
    async suspend() {}
    async close() {}
    createGain() {
      const param = { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} };
      return { gain: param, connect() {}, disconnect() {} };
    }
    createBufferSource() {
      return { buffer: null, connect() {}, disconnect() {}, start: (when: number) => void started.push(when), stop() {}, onended: null };
    }
    createBuffer(channels: number, length: number, sampleRate: number) {
      return { length, sampleRate, numberOfChannels: channels, getChannelData: () => new Float32Array(length) };
    }
    async decodeAudioData() {
      const length = 48000 * 40;
      return { length, sampleRate: 48000, numberOfChannels: 1, getChannelData: () => new Float32Array(length) };
    }
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    started.length = 0;
  });

  it('the desktop browser page offers "Play live": it plays this page\'s arrangement through Web Audio', async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    api.stemUrls = { urls: Object.fromEntries(Object.values(CONTRACT.stem_refs).map((r) => [r.content_hash, `https://x.test/${r.content_hash}.wav`])), expires_in_seconds: 3600 };
    renderAt('/p/p1/a/a1');
    const play = await screen.findByRole('button', { name: '▶ Play live' });
    // Stems decode on their way in (the context is made suspended; nothing plays yet).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      fireEvent.click(play);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole('button', { name: '❚❚ Pause' })).toBeTruthy();
    expect(started.length).toBeGreaterThan(0);
  });

  it('without stems (or Web Audio) there is no live player — the synced mix as before', () => {
    renderAt('/p/p1/a/a1');
    expect(screen.queryByRole('button', { name: '▶ Play live' })).toBeNull();
  });
});

describe('one history (S-199)', () => {
  const lineage = (head: string, proposals: unknown[] = []) => ({
    arrangement_id: 'a1',
    origin: 'desktop',
    doc_id: 'arr-paint',
    title: 'Album mix',
    head_draft_id: head,
    doc_hash: null,
    contract_version: CONTRACT_VERSION,
    status: 'ready',
    preview_status: 'ready',
    master_source: null,
    head_created_at: '2026-10-03T10:00:00Z',
    proposals,
  });
  // A fresh element each time (the same one would let React skip the page on rerender).
  const tree = () => (
    <MemoryRouter initialEntries={['/p/p1/a/a1']}>
      <Routes>
        <Route path="/p/:projectId/a/:arrangementId" element={<ArrangementPage />} />
      </Routes>
    </MemoryRouter>
  );
  const mute: Op = { op: 'set_track_mute', trackId: 't_a_kick' as never, muted: true };
  const solo: Op = { op: 'set_track_solo', trackId: 't_b_lead' as never, soloed: true };

  it('another device’s change: "2 changes from your Mac · Undo", its rows outlined; Undo sends the inverse as new ops', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    posted.length = 0;
    const view = render(tree());
    api.remote = { ops: [mute, solo], batches: [{ draft_id: 'd1', ops: [mute, solo], client_kind: 'desktop', device_label: 'Mac' }] };
    api.arrangements = [lineage('d1')];
    view.rerender(tree());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const toast = view.container.querySelector('[data-sas-part="remote-toast"]') as HTMLElement;
    expect(toast.textContent).toMatch(/^2 changes from your MacUndo/);
    const row = (id: string) => view.container.querySelector(`[data-sas-part="track"][data-track-id="${id}"]`) as HTMLElement;
    expect([row('t_a_kick').dataset.flash, row('t_b_lead').dataset.flash, row('t_a_bass').dataset.flash]).toEqual(['on', 'on', undefined]);
    fireEvent.click(view.container.querySelector('[data-sas-part="remote-undo"]') as HTMLElement);
    expect(view.container.querySelector('[data-sas-part="remote-toast"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(posted.at(-1)?.draftId).toBe('d1');
    expect(posted.at(-1)?.ops).toEqual(
      expect.arrayContaining([
        { op: 'set_track_mute', trackId: 't_a_kick', muted: false },
        { op: 'set_track_solo', trackId: 't_b_lead', soloed: false },
      ])
    );
  });

  it('History: every device’s versions; Restore makes the arrangement that version as one batch, and Undo takes it back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    posted.length = 0;
    const older = applyOps(DOC, [{ op: 'set_instance_label', instanceId: 'arr-paint:i1' as never, label: 'Cold open' }, mute], { catalog: CATALOG }).doc!;
    api.versionDocs = { dOld: older };
    api.versions = {
      arrangement_id: 'a1',
      head_draft_id: 'd0',
      tz: 'UTC',
      versions: [
        { draft_id: 'd0', first_draft_id: 'd0', count: 3, client_kind: 'desktop', device_label: 'Mac', started_at: '', ended_at: '', label: 'Mac · 14:02' },
        { draft_id: 'dOld', first_draft_id: 'dOld', count: 1, client_kind: 'web', device_label: 'iPhone', started_at: '', ended_at: '', label: 'iPhone · 13:10' },
      ],
    };
    const { container } = renderAt('/p/p1/a/a1');
    const items = [...container.querySelectorAll('.versions-list li')] as HTMLElement[];
    expect(items.map((li) => li.textContent)).toEqual(['Mac · 14:023 editscurrent', 'iPhone · 13:101 editRestore this version']);
    await act(async () => {
      fireEvent.click(container.querySelector('[data-sas-part="restore-version"]') as HTMLElement);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('[data-sas-part="instance"]')?.textContent).toMatch(/Cold open/);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(posted.at(-1)?.ops).toEqual([{ op: 'set_instance_label', instanceId: 'arr-paint:i1', label: 'Cold open' }, mute]);
    // One step back (Edit shows Undo).
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(container.querySelector('[data-sas-part="instance"]')?.textContent).not.toMatch(/Cold open/);
  });

  it('on a phone: History opens the versions; a device-snapshot proposal says which device it was saved from', async () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('pointer: coarse'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      api.versions = { arrangement_id: 'a1', head_draft_id: 'd0', tz: 'UTC', versions: [{ draft_id: 'd0', first_draft_id: 'd0', count: 2, client_kind: 'desktop', device_label: 'Mac', started_at: '', ended_at: '', label: 'Mac · 14:02' }] };
      const { container } = renderAt('/p/p1/a/a1');
      expect(container.querySelector('[data-sas-part="history-sheet"]')).toBeNull();
      // History is in the top bar's ⋯ menu (S-202).
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'History…' }));
      expect(container.querySelector('[data-sas-part="history-sheet"] .versions-list')?.textContent).toBe('Mac · 14:022 editscurrent');
    } finally {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
    cleanup();
    api.arrangements = [lineage('d0', [{ draft_id: 's1', parent_draft_id: 'd0', proposal_source: 'device-snapshot', client_kind: 'web', device_label: 'iPhone', status: 'ready', created_at: '2026-10-03T10:05:00Z' }])];
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('.proposal-row')?.textContent).toMatch(/^Saved from your iPhone · /);
  });
});

describe('share on a phone (S-202)', () => {
  const sideways = () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('pointer: coarse'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  };
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
  const openShare = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Share link…' }));
  };

  it('⋯ → Share link…: the same opt-in as the desktop page, in a sheet', () => {
    sideways();
    api.share = { supported: true, share: null };
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('[data-sas-part="share-sheet"]')).toBeNull();
    openShare();
    const sheet = container.querySelector('[data-sas-part="share-sheet"]') as HTMLElement;
    expect(sheet.textContent).toMatch(/Anyone with the link can listen to the latest synced mix — nothing else\./);
    fireEvent.click(screen.getByRole('button', { name: 'Create share link' }));
    expect(api.shareCalls).toEqual(['create']);
  });

  it('a live link: its url to copy, a new link, or off — and the menu closes on a tap outside', () => {
    sideways();
    api.share = { supported: true, share: { token: 'tok123', created_at: '2026-10-03T10:00:00Z' } };
    const { container } = renderAt('/p/p1/a/a1');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(screen.queryByRole('menu', { name: 'More' })).toBeNull();
    openShare();
    expect((screen.getByLabelText('Share link', { selector: 'input' }) as HTMLInputElement).value).toMatch(/\/s\/tok123$/);
    fireEvent.click(screen.getByRole('button', { name: 'New link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(api.shareCalls).toEqual(['rotate', 'revoke']);
    fireEvent.click(screen.getByRole('button', { name: 'Close share link' }));
    expect(container.querySelector('[data-sas-part="share-sheet"]')).toBeNull();
  });

  it('before the gateway offers links: the signed-in link to copy', () => {
    sideways();
    renderAt('/p/p1/a/a1');
    openShare();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.getByText('Opens the latest synced mix (sign-in required).')).toBeTruthy();
  });
});

describe('kick levels on the web (S-270, D-107: plays + shows + undo)', () => {
  const kickMatched = (): ArrangementDoc =>
    applyOps(DOC, [
      {
        op: 'set_scene_gain',
        sceneId: 'sc_a' as never,
        gain: { gainDb: 4, source: 'kick-match', match: { basis: 'kick', measuredLufs: -14, targetLufs: -10, confidence: 0.9, headroomDb: 5, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
      {
        op: 'set_scene_gain',
        sceneId: 'sc_c' as never,
        gain: { gainDb: 6, source: 'kick-match', match: { basis: 'overall', reason: 'no-kick', measuredLufs: -16, targetLufs: -9, confidence: null, headroomDb: 8, capped: 'boost', residualDb: 1, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
    ], { catalog: CATALOG }).doc!;

  it('the desktop browser page: the sections show their scene level, and Kick levels says what each is', () => {
    api.doc = kickMatched();
    const { container } = renderAt('/p/p1/a/a1');
    const badges = [...container.querySelectorAll('[data-sas-part="instance"] [data-sas-part="scene-gain"]')].map((b) => b.textContent);
    expect(badges).toEqual(['+4.0 dB', '+6.0 dB']);
    const rows = [...container.querySelectorAll('.kick-levels-list li')].map((li) => li.textContent);
    expect(rows).toEqual([
      'verse +4.0 dB kick −14.0 → −10.0 LUFS',
      'bridge +6.0 dB no kick — overall −16.0 → −9.0 LUFS; the boost limit stopped it 1.0 dB under',
    ]);
    expect(container.querySelector('.kick-levels')?.textContent).toMatch(/runs on the desktop/);
  });

  it('matched on overall loudness (S-321): Scene levels says so for every scene', () => {
    api.doc = applyOps(DOC, [
      {
        op: 'set_scene_gain',
        sceneId: 'sc_a' as never,
        gain: { gainDb: 1.5, source: 'kick-match', match: { matchOn: 'overall', basis: 'overall', measuredLufs: -14, targetLufs: -12.5, confidence: null, headroomDb: 4, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
      {
        op: 'set_scene_gain',
        sceneId: 'sc_c' as never,
        gain: { gainDb: -12, source: 'kick-match', match: { matchOn: 'overall', basis: 'overall', measuredLufs: 0, targetLufs: -14, confidence: null, headroomDb: 1, capped: 'cut', residualDb: -2, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
    ], { catalog: CATALOG }).doc!;
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('.kick-levels-details > summary')?.textContent).toBe('Scene levels');
    expect([...container.querySelectorAll('.kick-levels-list li')].map((li) => li.textContent)).toEqual([
      'verse +1.5 dB overall loudness −14.0 → −12.5 LUFS',
      'bridge −12.0 dB overall loudness 0.0 → −14.0 LUFS; the cut limit stopped it 2.0 dB over',
    ]);
    expect(container.querySelector('.kick-levels')?.textContent).toMatch(/“Match scene levels” runs on the desktop/);
  });

  it('without scene levels there is no Kick levels section', () => {
    const { container } = renderAt('/p/p1/a/a1');
    expect(container.querySelector('.kick-levels')).toBeNull();
  });

  it('on a phone: ⋯ → Kick levels… when there are any', () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('pointer: coarse'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      api.doc = kickMatched();
      const { container } = renderAt('/p/p1/a/a1');
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Scene levels…' }));
      expect(container.querySelectorAll('[data-sas-part="kick-levels-sheet"] .kick-levels-list li')).toHaveLength(2);
    } finally {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });
});
