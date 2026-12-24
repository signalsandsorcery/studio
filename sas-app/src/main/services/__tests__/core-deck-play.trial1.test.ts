/**
 * @jest-environment node
 *
 * Trial 1 r3 (mgmt's isolated trial e2e): on a core project Play, Stop, Stop all and the deck's scene run on the
 * core's deck wire (C++'s shapes: scene.activate, deck.setLoopBars, deck.play, transport.play / deck.stop,
 * transport.stop). The IPC gate lets those channels through. S-642: loop-b plays and stops through deck B's player
 * (core-perf-deck.ts, faked here: its own suite is core-perf-deck.s642.test.ts).
 */
import { describe, expect, it, afterEach } from '@jest/globals';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import {
  coreDeckPlay,
  coreDeckSetActiveScene,
  coreDeckStop,
  coreDeckStopAll,
  defaultCoreDeckDeps,
  type CoreDeckDeps,
  type CoreDeckEngine,
} from '../core-deck-play';
import { CORE_FREEZE_META_KEY } from '../core-track-freeze';
import { coreIpcRefusal, shouldGateIpcChannel } from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { playbackOwnerId } from '../core-project-state';
import { peekCoreDocumentStore } from '../core-document-runtime';
import { coreState, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { snapshot, IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

function doc(): CoreDocument {
  const r = parseCoreSnapshot(snapshot({ seq: 3 }), 0);
  if (!r.ok) throw new Error(r.why);
  return r.value;
}

function fake(over: Partial<CoreDeckEngine> = {}): { engine: CoreDeckEngine; calls: string[] } {
  const calls: string[] = [];
  const ok = { ok: true } as const;
  const engine: CoreDeckEngine = {
    activateScene: async (id) => (calls.push(`scene.activate ${id}`), ok),
    deckSetLoopBars: async (d, b) => (calls.push(`deck.setLoopBars ${d} ${b}`), ok),
    deckPlay: async (d) => (calls.push(`deck.play ${d}`), ok),
    deckStop: async (d) => (calls.push(`deck.stop ${d}`), ok),
    deckStopAll: async () => (calls.push('deck.stopAll'), ok),
    transportPlay: async () => (calls.push('transport.play'), ok),
    transportStop: async () => (calls.push('transport.stop'), ok),
    ...over,
  };
  return { engine, calls };
}

function deps(engine: CoreDeckEngine, d: CoreDocument | null = doc(), calls: string[] = []): CoreDeckDeps {
  return {
    engine: async () => engine,
    document: () => d,
    warn: () => undefined,
    deckB: {
      play: async (id) => (calls.push(`deckB.play ${id ?? ''}`), { success: true, sceneId: id ?? null }),
      stop: async () => (calls.push('deckB.stop'), { success: true }),
    },
  };
}

afterEach(() => setCurrentCoreProject(null));

describe('Pending scene selection is scoped to an open document', () => {
  const req = { deckId: 'loop-a', contentId: IDS.chorus };
  const stale = { success: false, code: 'DECK_REQUEST_SUPERSEDED' };
  it('refuses an IPC command queued before same-ID reopen, accepts a fresh selection', async () => {
    const f = fake();
    const d = deps(f.engine);
    let open = {};
    d.session = () => open;
    const old = playbackOwnerId(open);
    expect(playbackOwnerId(open)).toBe(old);
    open = {};
    expect(await coreDeckSetActiveScene({ ...req, playbackOwner: old }, d)).toMatchObject(stale);
    expect(f.calls).toEqual([]);
    const result = await coreDeckSetActiveScene({ ...req, playbackOwner: playbackOwnerId(open) }, d);
    expect(result.success).toBe(true);
    expect(f.calls).toEqual([`scene.activate ${IDS.chorus}`]);
  });
  it.each(['reopen', 'clear', 'newer selection'])('does not activate after %s during engine acquisition', async change => {
    const f = fake();
    const d = deps(f.engine);
    let session: object | null = {};
    d.session = () => session;
    let resolve!: (engine: CoreDeckEngine) => void;
    d.engine = () => new Promise<CoreDeckEngine>(r => { resolve = r; });
    const pending = coreDeckSetActiveScene(req, d);
    if (change === 'newer selection') {
      const next = await coreDeckSetActiveScene({ ...req, contentId: IDS.verse }, { ...d, engine: async () => f.engine });
      expect(next.success).toBe(true);
    } else session = change === 'clear' ? null : {};
    resolve(f.engine);
    expect(await pending).toMatchObject(stale);
    expect(f.calls).toEqual([]);
  });

  it.each(['ok', 'refused', 'throw'])('discards %s from an old activation after reopening', async reply => {
    let session = {};
    const f = fake({ activateScene: async () => {
      session = {};
      if (reply === 'throw') throw new Error('old project');
      return { ok: reply === 'ok' };
    } });
    const d = deps(f.engine);
    d.session = () => session;
    expect(await coreDeckSetActiveScene(req, d)).toMatchObject(stale);
  });

  it.each(['reopen', 'clear', 'newer Play'])('Play says that the project was opening after %s, but nothing of a newer Play', async change => {
    const f = fake();
    const d = deps(f.engine);
    let session: object | null = {};
    d.session = () => session;
    let resolve!: (engine: CoreDeckEngine) => void;
    const pending = coreDeckPlay(req, { ...d, engine: () => new Promise<CoreDeckEngine>(r => { resolve = r; }) });
    if (change === 'newer Play') expect(await coreDeckPlay(req, d)).toMatchObject({ success: true });
    else session = change === 'clear' ? null : {};
    const before = [...f.calls];
    resolve(f.engine);
    expect(await pending).toMatchObject(change === 'newer Play' ? stale : { success: false, code: 'PROJECT_OPENING', error: 'The project was still opening. Press Play again.' });
    expect(f.calls).toEqual(before);
  });

  it('does not issue a selection while a swap is pending', async () => {
    const f = fake();
    const d = deps(f.engine);
    d.session = () => null;
    expect(await coreDeckSetActiveScene(req, d)).toMatchObject(stale);
    expect(f.calls).toEqual([]);
  });

  it('preserves a current engine error', async () => {
    const f = fake({ activateScene: async () => { throw new Error('current failure'); } });
    await expect(coreDeckSetActiveScene(req, deps(f.engine))).rejects.toThrow('current failure');
  });
});

describe('coreDeckPlay', () => {
  it('loop-a, the active scene: loop length, deck.play, transport.play (no scene.activate when it is already active)', async () => {
    const d = doc();
    const active = d.session.decks['loop-a'].activeSceneId;
    expect(active).toBe(IDS.verse);
    const f = fake();
    expect(await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps(f.engine, d))).toEqual({ success: true, sceneId: IDS.verse, synthTracks: 1 });
    expect(f.calls).toEqual(['deck.play loop-a', 'transport.play']);
  });

  it('says how many tracks need the synth: not one with another plug-in, a sampler, a synth that is switched off or a frozen sound', async () => {
    const d = doc();
    const { tracks } = d.project.decks[0].scenes.find(({ id }) => id === IDS.verse)!;
    const lead = tracks.find(({ id }) => id === IDS.lead)!;
    const play = async () => (await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps(fake().engine, d))).synthTracks;
    expect(tracks.length).toBe(4);
    expect(await play()).toBe(1);
    lead.chain[0]!.enabled = false;
    expect(await play()).toBeUndefined();
    lead.chain[0]!.enabled = true;
    lead.meta[CORE_FREEZE_META_KEY] = { freezeHash: 'a', wavSha: 'b', frozenAt: 'c', clipGainDb: 0, snapshot: { disabled: [] } };
    expect(await play()).toBeUndefined();
  });

  it('loop-a, another scene: scene.activate first, then its own length', async () => {
    const f = fake();
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine))).success).toBe(true);
    expect(f.calls).toEqual([`scene.activate ${IDS.chorus}`, 'deck.play loop-a', 'transport.play']);
  });

  it('no content: the deck plays its active scene', async () => {
    const f = fake();
    expect(await coreDeckPlay({ deckId: 'loop-a' }, deps(f.engine))).toMatchObject({ success: true, sceneId: IDS.verse });
  });

  it('a refused scene.activate (the core answers {success:false}) plays nothing', async () => {
    const f = fake({ activateScene: async () => ({ ok: true, data: { success: false } }) });
    expect((await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine))).success).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it('a refused transport undoes the deck start; an unknown scene is refused in words; no document', async () => {
    const f = fake({ transportPlay: async () => ({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY' }) });
    expect(await coreDeckPlay({ deckId: 'loop-a' }, deps(f.engine))).toMatchObject({ success: false, code: 'ENGINE_BUSY' });
    expect(f.calls.slice(-1)).toEqual(['deck.stop loop-a']);
    const g = fake();
    expect(await coreDeckPlay({ deckId: 'loop-a', contentId: '99999999-9999-4999-8999-999999999999' }, deps(g.engine))).toMatchObject({ code: 'SCENE_GONE', error: expect.stringMatching(/not found/) });
    expect((await coreDeckPlay({ deckId: 'loop-a' }, deps(g.engine, null))).code).toBe('PROJECT_NOT_LOADED');
    expect(g.calls).toEqual([]);
  });
});

describe('S-642: loop-b goes to deck B\'s player', () => {
  it('play: deck B plays the scene named (no deck.play, no transport.play: the core stops deck A itself)', async () => {
    const f = fake();
    expect(await coreDeckPlay({ deckId: 'loop-b', contentId: IDS.chorus }, deps(f.engine, doc(), f.calls))).toEqual({ success: true, sceneId: IDS.chorus });
    expect(f.calls).toEqual([`deckB.play ${IDS.chorus}`]);
  });

  it('a refused deck B play answers its words and code', async () => {
    const f = fake();
    const d = deps(f.engine);
    d.deckB.play = async () => ({ success: false, error: 'Deck B has nothing loaded yet.', code: 'nothing_loaded' });
    expect(await coreDeckPlay({ deckId: 'loop-b' }, d)).toEqual({ success: false, error: 'Deck B has nothing loaded yet.', code: 'nothing_loaded' });
  });

  it('stop: deck B resets (never deck.stop loop-b, which keeps the position: KI-41), then transport.stop', async () => {
    const f = fake();
    expect(await coreDeckStop('loop-b', deps(f.engine, doc(), f.calls))).toEqual({ success: true });
    expect(f.calls).toEqual(['deckB.stop', 'transport.stop']);
  });
});

describe('coreDeckStop / coreDeckStopAll / coreDeckSetActiveScene', () => {
  it('stop: deck.stop then transport.stop; stop all: deck.stopAll, deck B reset, then transport.stop', async () => {
    const f = fake();
    expect(await coreDeckStop('loop-a', deps(f.engine, doc(), f.calls))).toEqual({ success: true });
    expect(await coreDeckStopAll(deps(f.engine, doc(), f.calls))).toEqual({ success: true });
    expect(f.calls).toEqual(['deck.stop loop-a', 'transport.stop', 'deck.stopAll', 'deckB.stop', 'transport.stop']);
  });

  it('setActiveScene: loop-a activates and sizes the loop; loop-b sends nothing', async () => {
    const f = fake();
    expect(await coreDeckSetActiveScene({ deckId: 'loop-a', contentId: IDS.chorus }, deps(f.engine))).toMatchObject({ success: true, sceneId: IDS.chorus });
    expect(await coreDeckSetActiveScene({ deckId: 'loop-b', contentId: IDS.chorus }, deps(f.engine))).toMatchObject({ success: true });
    expect(f.calls).toEqual([`scene.activate ${IDS.chorus}`]);
  });
});

describe('the IPC write gate lets the deck channels through on a core project', () => {
  it('each is gated, and none is refused with a core project open', () => {
    setCurrentCoreProject(coreState());
    for (const ch of ['deck:play', 'deck:stop', 'deck:stopAll', 'deck:setActiveScene', 'deck:mute', 'deck:unmute', 'deck:setLoopBars']) {
      expect(shouldGateIpcChannel(ch)).toBe(true);
      expect(coreIpcRefusal(ch)).toBeNull();
    }
    // a read-only document still plays (the decks never write it)
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect(coreIpcRefusal('deck:play')).toBeNull();
    expect(coreIpcRefusal('scene:setBars')).toMatchObject({ errorCode: 'read_only_project' });
    // S-578: a loop length other than the scene's is a scene-length write: not read-only safe
    expect(coreIpcRefusal('deck:setLoopBars')).toMatchObject({ errorCode: 'read_only_project' });
  });
});

describe('Deck A transport rollback ownership', () => {
  const play = (engine: CoreDeckEngine) => coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deps(engine));
  const busy = { ok: false, error: 'transport busy', errorCode: 'ENGINE_BUSY' };
  it('a failed older start cannot stop a newer successful start', async () => {
    let started!: () => void;
    let release!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const f = fake({ transportPlay: async () => {
      if (++calls === 1) { started(); await gate; return busy; }
      return { ok: true };
    } });
    const old = play(f.engine);
    await running;
    try {
      expect((await play(f.engine)).success).toBe(true);
    } finally { release(); }
    expect((await old).success).toBe(false);
    expect(f.calls).toEqual(['deck.play loop-a', 'deck.play loop-a']);
  });

  it('stops the started deck when transport rejects', async () => {
    const f = fake({ transportPlay: async () => { throw new Error('transport unavailable'); } });
    await expect(play(f.engine)).rejects.toThrow('transport unavailable');
    expect(f.calls).toEqual(['deck.play loop-a', 'deck.stop loop-a']);
  });

  it('reports a refused rollback while preserving the transport error', async () => {
    const f = fake({ transportPlay: async () => busy, deckStop: async () => ({ok:false,error:'stop refused'}) });
    const warnings: string[] = [];
    const d = deps(f.engine);
    d.warn = message => { warnings.push(message); };
    const result = await coreDeckPlay({deckId:'loop-a', contentId:IDS.verse}, d);
    expect(result).toMatchObject({success:false, error:busy.error, code:busy.errorCode});
    expect(warnings.join(' ')).toContain('stop refused');
  });
});

describe('Deck A pending engine replies', () => {
  function gate() {
    let arrive!: () => void;
    let release!: () => void;
    const started = new Promise<void>(r => { arrive = r; });
    const blocked = new Promise<void>(r => { release = r; });
    return { started, release, hold: async () => { arrive(); await blocked; return { ok: true }; } };
  }
  const req = { deckId: 'loop-a', contentId: IDS.verse };

  it.each(['stop', 'stop-all'])('preserves %s when the opened project has no snapshot yet', async action => {
    const f = fake();
    const d = deps(f.engine, null, f.calls);
    d.session = () => null;
    const result = action === 'stop' ? await coreDeckStop('loop-a', d) : await coreDeckStopAll(d);
    expect(f.calls).toEqual(action === 'stop' ? ['deck.stop loop-a', 'transport.stop'] : ['deck.stopAll', 'deckB.stop', 'transport.stop']);
    expect(result.success).toBe(true);
  });

  it('does not carry a pending Stop from the snapshot gap into the next open', async () => {
    const first = gate();
    const f = fake();
    const d = deps(f.engine);
    let token: object | null = null;
    d.session = () => token;
    d.engine = async () => { await first.hold(); return f.engine; };
    const stop = coreDeckStop('loop-a', d);
    await first.started;
    token = {};
    first.release();
    expect((await stop).success).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it('refuses Play while the store is waiting for a project replacement', async () => {
    const f = fake();
    const d = deps(f.engine);
    d.session = () => null;
    expect((await coreDeckPlay(req, d)).success).toBe(false);
    expect(f.calls).toEqual([]);
  });

  const changes = ['reopen', 'same epoch', 'other epoch', 'projectLoaded', 'move', 'refresh', 'commit'];
  it.each(changes.flatMap(change => ['play', 'select'].map(action => ({ change, action }))))(
    'default $action session guard during $change on a reused store', async ({change, action}) => {
      const first = gate();
      const f = fake(action === 'play' ? { deckPlay: first.hold } : {});
      installFakeCore();
      try {
        const store = peekCoreDocumentStore()!;
        const initial = { ...snapshot({ seq: 3 }), openEpoch: '0000000000000001' };
        if (change.includes('epoch')) expect(store.reset(initial, PROJECT_REF_ID).ok).toBe(true);
        const d = { ...defaultCoreDeckDeps(), engine: async () => {
          if (action === 'select') await first.hold();
          return f.engine;
        } };
        const old = action === 'play' ? coreDeckPlay(req, d)
          : coreDeckSetActiveScene({ ...req, contentId: IDS.chorus }, d);
        await first.started;
        try {
          if (change === 'reopen') {
            store.beginOpen();
            expect(store.reset(snapshot({ seq: 3 }), PROJECT_REF_ID).ok).toBe(true);
          }
          if (change === 'same epoch') expect(store.reset(initial, PROJECT_REF_ID).ok).toBe(true);
          if (change === 'other epoch') {
            expect(store.reset({ ...initial, openEpoch: '0000000000000002' }, PROJECT_REF_ID).ok).toBe(true);
          }
          if (change === 'projectLoaded') {
            store.handleEvent('projectLoaded', {});
            await store.whenIdle();
          }
          if (change === 'move') {
            store.savingAs();
            store.movedTo('copy', snapshot({ seq: 3 }));
            setCurrentCoreProject(coreState({ id: 'copy' }));
          }
          if (change === 'refresh') await store.resync();
          if (change === 'commit') store.handleEvent('projectCommitted', { generation: 2, lastSeq: 3 });
          expect(peekCoreDocumentStore()).toBe(store);
          expect(d.document()).not.toBeNull();
        } finally { first.release(); }
        const reply = await old;
        const same = change === 'refresh' || change === 'commit';
        const expected = action === 'play' ? 'transport.play' : `scene.activate ${IDS.chorus}`;
        expect(f.calls).toEqual(same ? [expected] : []);
        expect(reply.success).toBe(same);
      } finally { uninstallFakeCore(); }
    }
  );

  it.each(['stop', 'stop-all', 'reset', 'transport'])('a delayed %s cannot cancel a newer start or report a stale success', async stage => {
    const first = gate();
    const f = fake({
      ...(stage === 'stop' ? { deckStop: first.hold } : {}),
      ...(stage === 'stop-all' ? { deckStopAll: first.hold } : {}),
      ...(stage === 'transport' ? { transportStop: first.hold } : {}),
    });
    const d = deps(f.engine, doc(), f.calls);
    if (stage === 'reset') d.deckB.stop = async () => { await first.hold(); return { success: true }; };
    const old = stage === 'stop' ? coreDeckStop('loop-a', d) : coreDeckStopAll(d);
    await first.started;
    const before = f.calls.slice();
    try { expect((await coreDeckPlay(req, d)).success).toBe(true); } finally { first.release(); }
    const reply = await old;
    expect(f.calls).toEqual([...before, 'deck.play loop-a', 'transport.play']);
    expect(reply.success).toBe(false);
  });

  it.each(['stop', 'stop-all', 'start'])('a late %s acquisition cannot touch a replacement session even with the same document', async action => {
    const first = gate();
    const f = fake();
    const d = deps(f.engine, doc(), f.calls);
    let session = {};
    d.session = () => session;
    d.engine = async () => { await first.hold(); return f.engine; };
    const old = action === 'stop' ? coreDeckStop('loop-a', d) : action === 'stop-all' ? coreDeckStopAll(d) : coreDeckPlay(req, d);
    await first.started;
    session = {};
    first.release();
    const reply = await old;
    expect(f.calls).toEqual([]);
    expect(reply.success).toBe(false);
  });

  it('a pending stop does not stop transport after a session change', async () => {
    const first = gate();
    const f = fake({ deckStop: first.hold });
    const d = deps(f.engine);
    let session = {};
    d.session = () => session;
    const old = coreDeckStop('loop-a', d);
    await first.started;
    session = {};
    first.release();
    const reply = await old;
    expect(f.calls).toEqual([]);
    expect(reply.success).toBe(false);
  });

  it('a same-session document refresh leaves Stop effective', async () => {
    const first = gate();
    const f = fake({ deckStop: first.hold });
    const d = deps(f.engine);
    const store = {};
    d.session = () => store;
    const old = coreDeckStop('loop-a', d);
    await first.started;
    d.document = () => doc();
    first.release();
    expect(await old).toEqual({ success: true });
    expect(f.calls).toEqual(['transport.stop']);
  });

  it('a transport refusal remains visible when rollback throws', async () => {
    const f = fake({
      transportPlay: async () => ({ ok: false, error: 'transport refused' }),
      deckStop: async () => { throw new Error('lost reply'); },
    });
    const d = deps(f.engine);
    const warnings: string[] = [];
    d.warn = message => { warnings.push(message); };
    expect(await coreDeckPlay(req, d)).toMatchObject({ success: false, error: 'transport refused' });
    expect(warnings).toEqual([expect.stringContaining('lost reply')]);
  });

  it.each(['stop', 'stop-all', 'newer start', 'unload'])('stale deck reply after %s cannot resume transport', async action => {
    const first = gate();
    let calls = 0;
    const f = fake({ deckPlay: async () => ++calls === 1 ? first.hold() : {ok:true} });
    const d = deps(f.engine);
    const old = coreDeckPlay(req, d);
    await first.started;
    try {
      if (action === 'stop') await coreDeckStop('loop-a', d);
      if (action === 'stop-all') await coreDeckStopAll(d);
      if (action === 'newer start') expect((await coreDeckPlay(req, deps(f.engine))).success).toBe(true);
      if (action === 'unload') d.document = () => null;
    } finally { first.release(); }
    expect((await old).success).toBe(false);
    expect(f.calls.filter(c => c === 'transport.play')).toHaveLength(action === 'newer start' ? 1 : 0);
  });

  it('ignores an obsolete confirmation after transport Stop', async () => {
    const first = gate();
    const f = fake({transportPlay:first.hold});
    const old = coreDeckPlay(req, deps(f.engine));
    await first.started;
    try { await coreDeckStop('loop-a', deps(f.engine)); } finally { first.release(); }
    expect((await old).success).toBe(false);
    expect(f.calls.filter(c => c === 'deck.stop loop-a')).toHaveLength(1);
  });

  it('ignores a late engine acquisition after a newer stop', async () => {
    const first = gate();
    const f = fake();
    const d = deps(f.engine);
    const old = coreDeckPlay(req, {...d,engine:async()=>{await first.hold(); return f.engine;}});
    await first.started;
    try { await coreDeckStop('loop-a', d); } finally { first.release(); }
    expect((await old).success).toBe(false);
    expect(f.calls).not.toContain('deck.play loop-a');
  });

  it('keeps simultaneous engines independent', async () => {
    const first = gate();
    const f = fake({deckPlay:first.hold});
    const old = coreDeckPlay(req, deps(f.engine));
    await first.started;
    try { await coreDeckStopAll(deps(fake().engine)); } finally { first.release(); }
    expect((await old).success).toBe(true);
    expect(f.calls).toEqual(['transport.play']);
  });
});
