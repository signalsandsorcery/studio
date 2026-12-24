/**
 * A small studio for the tests of the generator panels: it mounts a WHOLE panel on a stand-in host that keeps tracks,
 * notes, sounds, mutes, solos and scene data like the app's. So a test presses what a musician presses and then asks
 * what is on the page and which tracks sound. Not part of the SDK's build.
 */
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the app keeps of a value. */
const copy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

export interface StudioTrack {
  id: string;
  dbId: string;
  name: string;
  role?: string;
  sound: string;
  notes: Array<{ pitch: number; startBeat: number; durationBeats: number }>;
  muted: boolean;
  solo: boolean;
}

type Args = Record<string, unknown>;
interface Declared { name: string; parameters: unknown }

export class GeneratorStudio {
  scene = 'verse';
  bpm = 120;
  bars = 4;
  tracks: StudioTrack[] = [];
  data: Record<string, unknown> = {};
  toasts: string[] = [];
  /** What the model was asked, newest last. */
  asked: string[] = [];
  /** Host methods that fail when they are called. */
  refuse = new Set<string>();
  /** What the panel is told about the scene besides its tempo and length. */
  context: Record<string, unknown> = {};
  readonly host: unknown;
  private readonly methods: Record<string, unknown>;
  private readonly callbacks = Object.fromEntries(
    ['onLoading', 'onSelectScene', 'onOpenContract', 'onExpandSelf'].map((name) => [name, () => undefined]),
  );
  private made = 0;
  /** What the panel put into its header, as the app draws it above the panel. */
  private headerBox: HTMLElement | null = null;
  private headerRoot: Root | null = null;
  private box: HTMLElement | null = null;
  private root: Root | null = null;

  /** `answer` is the stand-in model: the arguments of the one function it is offered. `more` adds host methods. */
  constructor(private readonly answer: (tool: Declared, asked: string) => Args, more: Record<string, unknown> = {}) {
    const track = (id: string): StudioTrack => {
      const t = this.tracks.find((one) => one.id === id || one.dbId === id);
      if (!t) throw new Error(`no track ${id}`);
      return t;
    };
    const presets = ['Glass', 'Velvet', 'Tape', 'Choir', 'Dust', 'Bloom', 'Ember', 'Fjord'];
    const methods: Record<string, unknown> = {
      getActiveSceneId: () => this.scene,
      getMusicalContext: async () => ({
        bpm: this.bpm, bars: this.bars, timeSignature: '4/4', key: 'C', mode: 'major', genre: '', contractPrompt: '',
        chordProgression: Array.from({ length: this.bars }, (_, bar) => ({
          symbol: bar % 2 ? 'G' : 'C', startQn: bar * 4, endQn: (bar + 1) * 4,
        })),
      }),
      getGenerationContext: async () => ({ concurrentTracks: [], chordProgression: [] }),
      adoptSceneTracks: async () => [],
      getPluginTracks: async () => this.tracks.map(({ id, dbId, name, role }) => ({ id, dbId, name, role })),
      getTrackInfo: async (id: string) => {
        const t = track(id);
        return { id, name: t.name, muted: t.muted, soloed: t.solo, volume: 0.75, pan: 0, hasMidi: t.notes.length > 0 };
      },
      createTrack: async ({ name }: { name: string }) => this.put(name),
      deleteTrack: async (id: string) => { const t = track(id); this.tracks = this.tracks.filter((one) => one !== t); },
      setTrackRole: async (id: string, role: string) => { track(id).role = role; },
      setTrackMute: async (id: string, muted: boolean) => { track(id).muted = muted; },
      setTrackSolo: async (id: string, solo: boolean) => { track(id).solo = solo; },
      writeMidiClip: async (id: string, clip: { notes: StudioTrack['notes'] }) => { track(id).notes = copy(clip.notes); },
      readMidiNotes: async (id: string) => ({ clips: [{ notes: track(id).notes }] }),
      shufflePreset: async (id: string, exclude: string[] = []) => {
        const left = presets.filter((p) => !exclude.includes(p) && p !== track(id).sound);
        if (left.length === 0) throw new Error('No presets available');
        track(id).sound = left[0];
        return { presetName: left[0] };
      },
      getTrackPlugins: async () => [{ index: 0, name: 'Surge XT' }],
      getPluginState: async (id: string) => track(id).sound,
      setPluginState: async (id: string, _index: number, state: string) => { track(id).sound = state; },
      getTrackSound: async (dbId: string) => ({ kind: 'preset', label: track(dbId).sound, state: track(dbId).sound, stateType: 'valuetree' }),
      getAvailableInstruments: async () => [],
      getAvailableFx: async () => [],
      getTrackExternalFx: async () => [],
      isAnySoloActive: async () => this.tracks.some((t) => t.solo),
      getTrackInstrument: async () => null,
      getSceneData: async (_scene: string, key: string) => copy(this.data[key] ?? null),
      setSceneData: async (_scene: string, key: string, value: unknown) => { this.data[key] = copy(value); },
      deleteSceneData: async (_scene: string, key: string) => { delete this.data[key]; },
      getAllSceneData: async () => copy(this.data),
      getProjectData: async () => null,
      setProjectData: async () => undefined,
      getProjectId: () => 'project',
      generateWithLLMTools: async (request: { contents: Array<{ parts: Array<{ text: string }> }>; tools: Array<{ functionDeclarations: Declared[] }> }) => {
        const words = request.contents.flatMap((c) => c.parts.map((p) => p.text)).join('\n');
        this.asked.push(words);
        const tool = request.tools[0].functionDeclarations[0];
        return { candidates: [{ content: { parts: [{ functionCall: { name: tool.name, args: this.answer(tool, words) } }] } }] };
      },
      showToast: (_kind: string, title: string, words?: string) => { this.toasts.push(words ? `${title}: ${words}` : title); },
      ...more,
    };
    this.methods = methods;
    this.host = new Proxy(methods, {
      get: (all, name: string) =>
        this.refuse.has(name) ? async () => { throw new Error(`${name} refused`); }
        : name in all ? all[name]
        : /^on[A-Z]/.test(name) ? () => () => undefined // nothing else happens in this studio
        : undefined,
    });
  }

  /** Host methods that need this studio's own state. */
  give(methods: Record<string, unknown>): void {
    Object.assign(this.methods, methods);
  }

  /** From now on this host method waits; the answer lets it go on, and gives the panel time to follow. */
  hold(name: string): () => Promise<void> {
    const method = this.methods[name] as (...args: unknown[]) => Promise<unknown>;
    let go = (): void => undefined;
    const held = new Promise<void>((done) => { go = done; });
    this.methods[name] = async (...args: unknown[]) => { await held; return method(...args); };
    return async () => {
      this.methods[name] = method;
      go();
      await this.settle();
      await this.settle();
    };
  }

  /** From now on the model thinks and thinks, and ends only when the panel says so, as the app's does. Answers how many it thinks for. */
  think(): () => number {
    let thinking = 0;
    const forEver = (_: unknown, { signal, trackId }: { signal?: AbortSignal; trackId?: string } = {}): Promise<never> => new Promise((_done, no) => {
      thinking += 1;
      signal?.addEventListener('abort', () => {
        thinking -= 1;
        no(Object.assign(new Error('Generating was stopped.'), { code: 'CANCELLED', details: { trackId } }));
      });
    });
    this.give({ generateWithLLM: forEver, generateWithLLMTools: forEver, generateAudioTexture: forEver });
    return () => thinking;
  }

  put(name: string): { id: string; dbId: string; name: string } {
    const n = ++this.made;
    this.tracks.push({ id: `eng-${n}`, dbId: `db-${n}`, name, sound: 'Init', notes: [], muted: false, solo: false });
    return { id: `eng-${n}`, dbId: `db-${n}`, name };
  }

  /** The tracks that sound now, by name: notes, no mute, and soloed when any track is. */
  heard(): string[] {
    const solo = this.tracks.some((t) => t.solo);
    return this.tracks.filter((t) => t.notes.length > 0 && !t.muted && (!solo || t.solo)).map((t) => t.name);
  }

  async open(Panel: ComponentType<never>): Promise<void> {
    await this.close();
    this.box = document.body.appendChild(document.createElement('div'));
    this.root = createRoot(this.box);
    this.headerBox = document.body.appendChild(document.createElement('header'));
    this.headerRoot = createRoot(this.headerBox);
    await this.sceneChanged(Panel);
  }

  /** The panel is told the scene as it is now: its tempo, its length. */
  async sceneChanged(Panel: ComponentType<never>): Promise<void> {
    const props = {
      host: this.host, activeSceneId: this.scene, isAuthenticated: true, isConnected: true, ...this.callbacks,
      onHeaderContent: this.showHeader,
      sceneContext: { hasContract: true, bpm: this.bpm, bars: this.bars, chords: [], key: { tonic: 'C', mode: 'major' }, ...this.context },
    };
    await act(async () => { this.root!.render(createElement(Panel as ComponentType<Record<string, unknown>>, props)); });
    await this.settle();
  }

  private readonly showHeader = (content: ReactNode): void => {
    this.headerRoot?.render(content ?? null);
  };

  /** One element of the panel's header, by its test id. */
  header(id: string): HTMLElement {
    const found = this.headerBox?.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (!found) throw new Error(`nothing in the header for "${id}"`);
    return found;
  }

  async close(): Promise<void> {
    if (this.root) await act(async () => { this.root!.unmount(); });
    if (this.headerRoot) await act(async () => { this.headerRoot!.unmount(); });
    this.headerRoot = null;
    this.headerBox?.remove();
    this.headerBox = null;
    this.box?.remove();
    this.root = null;
    this.box = null;
  }

  /** Lets everything that was started come to its end. */
  async settle(): Promise<void> {
    for (let i = 0; i < 6; i++) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  }

  async wait(ms: number): Promise<void> {
    await act(async () => { await new Promise((done) => setTimeout(done, ms)); });
  }

  /** Typed words are saved when no key came for half a second. */
  wordsSaved(): Promise<void> {
    return this.wait(550);
  }

  all(selector: string): HTMLElement[] {
    return [...document.body.querySelectorAll<HTMLElement>(selector)];
  }

  /** The one element with this test id, or, with `text:`, the button that says exactly this. */
  at(what: string): HTMLElement {
    const found = what.startsWith('text:')
      ? this.all('button').filter((b) => b.textContent?.trim() === what.slice(5))
      : this.all(`[data-testid="${what}"]`);
    if (found.length !== 1) throw new Error(`${found.length} elements for "${what}"`);
    return found[0];
  }

  text(): string {
    return document.body.textContent ?? '';
  }

  async press(what: string | HTMLElement): Promise<void> {
    const it = typeof what === 'string' ? this.at(what) : what;
    if ((it as HTMLButtonElement).disabled) throw new Error(`"${String(what)}" cannot be pressed`);
    await act(async () => { it.click(); });
    await this.settle();
  }

  /** One event of the mouse or a key, just as it happens. */
  async fire(it: HTMLElement, event: Event): Promise<void> {
    await act(async () => { it.dispatchEvent(event); });
  }

  /** Types into a field, or chooses in a list; `leave` also moves on to something else. */
  async enter(what: string | HTMLElement, value: string, leave = false): Promise<void> {
    const it = (typeof what === 'string' ? this.at(what) : what) as HTMLInputElement;
    if (it instanceof HTMLSelectElement) {
      const option = [...it.options].find((o) => o.value === value);
      if (it.disabled || !option || option.disabled) throw new Error(`"${value}" cannot be chosen`);
    }
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(it) as object, 'value')!.set!.call(it, value);
      it.dispatchEvent(new Event(it instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
    if (leave) await act(async () => { it.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    await this.settle();
  }

  async key(what: string, key: string): Promise<void> {
    await act(async () => {
      for (const type of ['keydown', 'keyup']) this.at(what).dispatchEvent(new KeyboardEvent(type, { key, bubbles: true }));
    });
    await this.settle();
  }

  value(what: string): string {
    return (this.at(what) as HTMLInputElement).value;
  }
}
