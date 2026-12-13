/**
 * Album-shape fixtures (S-591, D-882 "all the ported album tracks must load correctly"): SYNTHETIC projects with the
 * album's shapes and none of its data. This Mac has no album data and never gets any. The counts are an anonymised
 * table (scenes / tracks / MIDI clips / audio clips / arrangements / external-FX slots per project) from the core
 * 6a45cd14 conversion of the album. Every name here is neutral (shape-01..24, scene-1.., track-1..).
 *
 * Pure: the table, the covering subset, and each shape's spec. build.ts turns a spec into a legacy (v1) project and
 * runs it through the app's own converter. The live checks compare an opened package with `expected`.
 */

/** Bump whenever a spec, the legacy builder or the audio fixture changes: the fixture cache is keyed by it. */
export const ALBUM_SHAPES_VERSION = 1;

/** One row of the anonymised table. */
export interface ShapeRow {
  /** 1-based row number of the table (the shape's name is shape-NN). */
  n: number;
  scenes: number;
  tracks: number;
  midiClips: number;
  audioClips: number;
  arrangements: number;
  externalFx: number;
}

/** Mac A's table (core 6a45cd14, 24 core-converted packages, every one opening readWrite). */
export const SHAPE_TABLE: readonly ShapeRow[] = (
  [
    [3, 46, 46, 46, 1, 0],
    [3, 42, 42, 0, 0, 0],
    [3, 60, 60, 60, 1, 0],
    [3, 43, 43, 43, 1, 4],
    [3, 37, 37, 37, 1, 0],
    [3, 56, 56, 41, 1, 0],
    [3, 45, 45, 45, 1, 0],
    [4, 42, 42, 42, 1, 0],
    [3, 38, 38, 38, 0, 0],
    [3, 49, 49, 46, 1, 0],
    [3, 34, 34, 6, 1, 0],
    [3, 41, 41, 34, 1, 0],
    [3, 37, 37, 37, 1, 0],
    [3, 39, 39, 35, 0, 0],
    [3, 49, 49, 46, 1, 0],
    [3, 47, 47, 29, 0, 0],
    [3, 46, 46, 45, 1, 0],
    [3, 50, 50, 41, 1, 0],
    [3, 34, 34, 28, 1, 0],
    [3, 48, 48, 48, 1, 0],
    [3, 62, 62, 56, 1, 0],
    [3, 58, 58, 52, 1, 0],
    [3, 51, 51, 51, 1, 0],
    [3, 55, 55, 47, 1, 0],
  ] as const
).map(([scenes, tracks, midiClips, audioClips, arrangements, externalFx], i) => ({
  n: i + 1,
  scenes,
  tracks,
  midiClips,
  audioClips,
  arrangements,
  externalFx,
}));

/**
 * The default subset (`--album-shapes=all` runs the 24). It covers every edge case of the table: 4 scenes (8), no audio
 * clips (2), no arrangement (2, 9, 14, 16), few audio clips for the tracks (11), the external-FX slots (4), the most
 * tracks (21: 62) and the fewest (11 and 19: 34), plus a plain full-freeze shape (1).
 */
export const DEFAULT_SUBSET: readonly number[] = [1, 2, 4, 8, 9, 11, 14, 16, 19, 21];

/** Which rows a `--album-shapes` value names: `all`, `default`, or a comma list of row numbers. */
export function selectShapes(value: string | undefined): ShapeRow[] {
  const v = (value ?? 'default').trim();
  if (v === 'all') return [...SHAPE_TABLE];
  const ns = v === 'default' ? DEFAULT_SUBSET : v.split(',').map((s) => Number(s.trim()));
  return ns.map((n) => {
    const row = SHAPE_TABLE.find((r) => r.n === n);
    if (!row) throw new Error(`--album-shapes: no shape ${String(n)} (1..${SHAPE_TABLE.length}, all or default)`);
    return row;
  });
}

/** The shape's name: shape-01..shape-24. */
export function shapeName(n: number): string {
  return `shape-${String(n).padStart(2, '0')}`;
}

/** What a converted package of the shape must hold after open (and after save, close and reopen). */
export interface ShapeExpected {
  scenes: number;
  tracks: number;
  midiClips: number;
  audioClips: number;
  arrangements: number;
  /** Arrangement instances placed (one per scene when the shape has an arrangement). */
  instances: number;
  /** External-FX slots (each one a VST3 effect in a track's chain, paired with the track's FX blob entry). */
  externalFx: number;
  /** Tracks whose FX blob (sas.track-fx externalFx) the package references. */
  externalFxTracks: number;
  /** Hosted-plugin (VST3/AU) slots beyond the external FX, which load as notCompiled in a lab with no plugin host. */
  hostedSlots: number;
}

/** One track of a shape's legacy project. */
export interface ShapeTrack {
  index: number;
  name: string;
  /** 0-based scene the track belongs to. */
  scene: number;
  role: string;
  plugin: string;
  /** A frozen track: its stem is carried as the track's audio clip. */
  frozen: boolean;
  /** External FX slots in the track's FX blob (sas.track-fx externalFx). */
  externalFx: number;
  /** Hosted-plugin slots in the track's Edit chain (VST3 or AU effects, not installed here). */
  hosted: Array<'vst3' | 'au'>;
}

export interface ShapeSpec {
  row: ShapeRow;
  name: string;
  tempo: number;
  scenes: string[];
  /** Legacy loop_sections.engine_folder_id on every scene (old engine runtime metadata the converter ignores). */
  engineFolderIds: boolean;
  tracks: ShapeTrack[];
  arrangement: boolean;
  expected: ShapeExpected;
}

/** Roles cycled over the tracks (plural role tokens the app knows). */
const ROLES = ['drums', 'basses', 'keys', 'leads', 'pads', 'arps', 'strings', 'perc', 'fx', 'vocals'] as const;
/** The panels owning the tracks (v1's tracks.plugin_id: the owning panel's manifest id; the default-on generators). */
const PLUGINS = [
  '@signalsandsorcery/drum-generator',
  '@signalsandsorcery/bass-generator',
  '@signalsandsorcery/instrument-generator',
  '@signalsandsorcery/synth-generator',
  '@signalsandsorcery/pad-generator',
  '@signalsandsorcery/arp-generator',
  '@signalsandsorcery/ensemble-generator',
] as const;

/** Rows that also carry hosted-plugin slot records (beyond the table's external FX): a VST3 and an AU effect each. */
export const HOSTED_SLOT_SHAPES: ReadonlySet<number> = new Set([1, 6, 11, 16, 21]);

/** About a third of the shapes carry legacy engine_folder_id metadata on their scenes. */
export function hasEngineFolderIds(n: number): boolean {
  return n % 3 === 0;
}

/** The deterministic spec of one table row. */
export function shapeSpec(row: ShapeRow): ShapeSpec {
  if (row.midiClips !== row.tracks) throw new Error(`${shapeName(row.n)}: every track has one MIDI clip (midiClips must equal tracks)`);
  if (row.audioClips > row.tracks) throw new Error(`${shapeName(row.n)}: more audio clips than tracks`);
  const scenes = Array.from({ length: row.scenes }, (_v, i) => `scene-${i + 1}`);
  const hostedOn = HOSTED_SLOT_SHAPES.has(row.n);
  const tracks: ShapeTrack[] = Array.from({ length: row.tracks }, (_v, i) => ({
    index: i,
    name: `track-${i + 1}`,
    scene: i % row.scenes,
    role: ROLES[i % ROLES.length],
    plugin: PLUGINS[i % PLUGINS.length],
    // The frozen tracks are spread over the project (every k-th), not the first block, so every scene has some.
    frozen: false,
    externalFx: 0,
    hosted: [],
  }));
  // Spread `audioClips` frozen tracks evenly: track i is frozen when floor((i+1)*a/t) > floor(i*a/t).
  for (const t of tracks) t.frozen = Math.floor(((t.index + 1) * row.audioClips) / row.tracks) > Math.floor((t.index * row.audioClips) / row.tracks);
  // External FX: one slot per track on the first tracks of the project (a live track, not a frozen one where possible).
  const fxTargets = [...tracks.filter((t) => !t.frozen), ...tracks.filter((t) => t.frozen)].slice(0, row.externalFx);
  for (const t of fxTargets) t.externalFx = 1;
  if (row.externalFx > tracks.length) throw new Error(`${shapeName(row.n)}: more external FX slots than tracks`);
  if (hostedOn) {
    tracks[1 % tracks.length].hosted = ['vst3'];
    tracks[2 % tracks.length].hosted = [...tracks[2 % tracks.length].hosted, 'au'];
  }
  const hostedSlots = tracks.reduce((s, t) => s + t.hosted.length, 0);
  const arrangement = row.arrangements > 0;
  return {
    row,
    name: shapeName(row.n),
    tempo: 100 + row.n,
    scenes,
    engineFolderIds: hasEngineFolderIds(row.n),
    tracks,
    arrangement,
    expected: {
      scenes: row.scenes,
      tracks: row.tracks,
      midiClips: row.midiClips,
      audioClips: row.audioClips,
      arrangements: row.arrangements,
      instances: arrangement ? row.scenes : 0,
      externalFx: row.externalFx,
      externalFxTracks: tracks.filter((t) => t.externalFx > 0).length,
      hostedSlots,
    },
  };
}
