/**
 * S-550 E1 driver: the first end-to-end converter run, on SYNTHETIC projects only (D-456; D-452: no v1 data is read,
 * the fixture is generated in a fresh lab folder). Node-level: stage A is the app's own `runConvert` (snapshot worker,
 * clone passes, plan builder), stage B the real `sas-convert` when one is given.
 *
 *   npx ts-node -P tsconfig.scripts.json scripts/convert-e1/e1.ts --out <folder> [--sas-convert <bin>] [--make]
 *
 *   - no --sas-convert: STAGE A ONLY. A stand-in copy tool hands back the spec's own edit-json/1 for B0 and records
 *     the plan for `plan` (stage B is not run); the summary is stage A's report.
 *   - --sas-convert <bin>: B0 and B are the real binary (lab build: HOME must be the lab home, B1's anchored cache
 *     root); `--make` also makes the copies under <out>/home/Music/.... (Comparing B0's edit.json with the spec's
 *     needs the run folder kept: an E1 step still to add, since runConvert removes it.)
 * Around every run, T1 (the byte oracle) over the fixture's userData and media: any v1 byte changed fails the run.
 * Writes <out>/e1-summary.json and <out>/e1-summary.md.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runConvert, type ConvertRunDeps } from '../../src/main/services/convert/convert-run';
import { diffV1, fingerprintV1 } from '../../src/main/services/convert/oracle';
import { CLIP_ATTR_NOT_CARRIED, LOOP_NOT_CARRIED, PAN_LAW_NOT_CARRIED, PLACEMENT_DIFFERS, PLACEMENT_UNCERTAIN, RATE_CONFLICT, RATE_INFERRED, RATE_UNKNOWN_CHECK_BY_EAR, VP_DISABLED, VP_MULTIPLE, type StageAReport } from '../../src/main/services/convert/plan-builder';
import { copyVerdict, lanesDerivedOf } from '../../src/shared/convert/copy-report';
import { LANE_CURVED } from '../../src/main/services/convert/volume-lanes';
import { buildFixture, type BuiltFixture } from './synthetic';
import { corpusProject, verifyCorpus, type CorpusProject } from './corpus';

export interface E1Row {
  project: string;
  ok: boolean;
  error?: string;
  verdict?: string;
  carried?: StageAReport['carried'];
  notCarried: Array<{ what: string; count: number; detail?: string }>;
  different: Array<{ what: string; count: number; detail?: string }>;
  hostNotCarried: number;
  t1: string[];
  stageB?: unknown;
  /** S-627: stage A's volume lanes (derived / the user's; of those, edited after a push, a fade with no push record). */
  lanes?: StageAReport['lanes'];
}

export interface E1Options {
  out: string;
  sasConvert?: string | null;
  make?: boolean;
  /** Lab only: skip the other-S&S process scan (the real scan refuses while any S&S runs on this Mac). */
  noProcessScan?: boolean;
}

/** A stand-in copy tool for the stage-A-only run: B0 writes the spec's edit.json; `plan` records the plan, no package. */
function standIn(dir: string): string {
  const p = path.join(dir, 'sas-convert-stage-a-only');
  fs.writeFileSync(
    p,
    `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const [cmd, ...rest] = process.argv.slice(2);
const arg = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : null; };
if (cmd === 'edit-json') { fs.writeFileSync(arg('--out'), fs.readFileSync(process.env.SAS_E1_EDIT_JSON), { flag: 'wx' }); process.exit(0); }
if (cmd === 'plan') { if (process.env.SAS_E1_CAPTURE) fs.cpSync(arg('--plan'), path.join(process.env.SAS_E1_CAPTURE, 'plan'), { recursive: true }); process.stdout.write(JSON.stringify({ schema: 'convert-report/1', stageB: 'not run (stage A only)' })); process.exit(0); }
process.exit(2);
`,
    { mode: 0o755 }
  );
  return p;
}

function depsFor(fx: Pick<BuiltFixture, 'userData' | 'dbPath' | 'db'>, home: string, bin: string, opts: E1Options, instrumentIds?: ReadonlySet<string>, scanRecordPath?: string): ConvertRunDeps {
  return {
    home,
    uid: (process.getuid as () => number)(),
    userData: fx.userData,
    dbPath: fx.dbPath,
    appBuild: 'e1',
    destRoot: path.join(home, 'Music', 'Signals and Sorcery', 'New engine'),
    isCoreMode: (): boolean => true,
    loadedLegacyProject: (): null => null,
    sasConvertBin: bin,
    holdLiveDb: (): (() => void) | null => (fx.db.open ? (): void => undefined : null),
    scanRecordPath: scanRecordPath ?? path.join(home, 'Library', 'Application Support', 'sas-core', 'plugin-scan.json'),
    instrumentView: () =>
      instrumentIds
        ? { instrumentIds: new Set(instrumentIds), instrumentNames: new Set<string>() }
        : { instrumentIds: new Set(['VST3-Lead Synth-x-1', 'VST3-Keys-x-2']), instrumentNames: new Set(['Lead Synth', 'Keys', 'Surge XT', 'Orphan Synth']) },
    ...(opts.noProcessScan ? { processScan: { selfPid: process.pid, listProcesses: async () => [], cwdOf: async () => null, readFile: () => null } } : {}),
    startTimeOf: (): null => null,
    selfStartTime: 'e1',
    sqliteModule: require.resolve('better-sqlite3'),
    log: (): void => undefined,
  };
}

/** Run E1 over every synthetic project. */
export async function runE1(opts: E1Options): Promise<E1Row[]> {
  fs.mkdirSync(opts.out, { recursive: true });
  const out = fs.realpathSync(opts.out);
  const fx = await buildFixture(path.join(out, 'fixture'));
  const home = path.join(out, 'home');
  fs.mkdirSync(home, { recursive: true });
  const bin = opts.sasConvert ?? standIn(out);
  const rows: E1Row[] = [];
  const media = fs.readdirSync(fx.mediaDir).map((n) => path.join(fx.mediaDir, n));
  try {
    for (const p of fx.projects) {
      const capture = path.join(out, 'capture', p.spec.key);
      fs.mkdirSync(capture, { recursive: true });
      const editPath = path.join(capture, 'expected-edit.json');
      fs.writeFileSync(editPath, JSON.stringify(p.editJson));
      process.env.SAS_E1_EDIT_JSON = editPath;
      process.env.SAS_E1_CAPTURE = capture;
      const before = fingerprintV1({ userData: fx.userData, dbPath: fx.dbPath, media }, fx.db);
      const r = await runConvert(p.projectId, opts.make ? 'make' : 'dry-run', depsFor(fx, home, bin, opts));
      const t1 = diffV1(before, fingerprintV1({ userData: fx.userData, dbPath: fx.dbPath, media }, fx.db));
      if (!r.ok) {
        rows.push({ project: p.spec.name, ok: false, error: `${r.errorCode}: ${r.error}`, notCarried: [], different: [], hostNotCarried: 0, t1 });
        continue;
      }
      const v = copyVerdict(r.stageA);
      rows.push({
        project: p.spec.name,
        ok: true,
        verdict: v.label,
        carried: r.stageA.carried,
        notCarried: [...r.stageA.notCarried].sort((a, b) => b.count - a.count),
        different: [...r.stageA.different].sort((a, b) => b.count - a.count),
        hostNotCarried: r.stageA.hostNotCarried.length,
        t1,
        lanes: r.stageA.lanes,
        ...(opts.sasConvert ? { stageB: r.stageB } : {}),
      });
    }
  } finally {
    fx.db.close();
  }
  fs.writeFileSync(path.join(out, 'e1-summary.json'), JSON.stringify(rows, null, 2));
  fs.writeFileSync(path.join(out, 'e1-summary.md'), summaryMarkdown(rows));
  return rows;
}

/** The summary table: per project, the verdict and its top not-carried reasons. */
export function summaryMarkdown(rows: readonly E1Row[]): string {
  const lines = ['| Project | Verdict | Carried (scenes / tracks / audio / sample / buses / arr / data / side) | Top not carried | T1 |', '|---|---|---|---|---|'];
  for (const r of rows) {
    if (!r.ok) {
      lines.push(`| ${r.project} | REFUSED: ${r.error} | | | ${r.t1.length === 0 ? 'green' : r.t1.join('; ')} |`);
      continue;
    }
    const c = r.carried;
    const carried = c ? `${c.scenes} / ${c.tracks} / ${c.audioTracks} / ${c.sampleTracks} / ${c.buses} / ${c.arrangements} / ${c.dataValues} / ${c.sideFiles}` : '';
    const top = r.notCarried.slice(0, 5).map((n) => `${n.what} ×${n.count}`).join('; ');
    lines.push(`| ${r.project} | ${r.verdict} | ${carried} | ${top} | ${r.t1.length === 0 ? 'green' : r.t1.join('; ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

// ---- corpus mode (D-471) ---------------------------------------------------------------------------------------

export interface CorpusRow extends E1Row {
  uuid: string;
  facts: CorpusProject['facts'];
  /** S-569 AU9: stage B's own verdict and losses, when stage B ran. */
  stageBVerdict?: string | null;
  stageBLosses?: Array<{ what: string; count: number; detail?: string }>;
}

export interface CorpusOptions {
  corpus: string;
  out: string;
  noProcessScan?: boolean;
  /** Only the first N Edits (a smoke run). */
  limit?: number;
  /** Keep each stage-A plan under <out>/plans/<uuid> (the stand-in tool copies it there). */
  keepPlans?: boolean;
  /**
   * S-569 AU9: stage B too. The real lab `sas-convert` for B0 (the Edit copy's edit-json) and B (`plan --dry-run`:
   * nothing is written but the run folder); HOME must be the lab home (the binary's IsolatedHome).
   */
  sasConvert?: string;
  /** The folder holding the (synthetic, D-265) scan record the binary reads: plugin-scan.json and plugin-scan-au.json. */
  scanRecordDir?: string;
}

/** The stage-B lists that make a copy partial (the core's Report::partial, convert-report/1's stageB). */
const STAGE_B_LOSS_KEYS = ['droppedSlots', 'statesNotConverted', 'clipsNotCarried', 'zonesNotCarried', 'intentsDropped', 'arrangementsNotCarried', 'dataNotCarried', 'sideFilesNotCarried'] as const;

/**
 * S-569 AU9: what stage B left out, from its report (convert-report/1 as the core writes it, sas-convert a468c3d): each
 * entry of a loss list under its key and `why`, plus approximated or dropped curves and dropped tiles. `verdict` is
 * the core's own (`complete` | `partial`); null when stage B did not run.
 */
export function stageBLosses(report: unknown): { verdict: string | null; losses: Array<{ what: string; count: number; detail?: string }> } {
  const r = (report ?? {}) as Record<string, unknown>;
  const sb = (typeof r.stageB === 'object' && r.stageB !== null ? r.stageB : {}) as Record<string, unknown>;
  const m = new Map<string, { count: number; detail: string[] }>();
  const add = (what: string, detail?: string): void => {
    const e = m.get(what) ?? { count: 0, detail: [] };
    e.count += 1;
    if (detail) e.detail.push(detail);
    m.set(what, e);
  };
  for (const k of STAGE_B_LOSS_KEYS) {
    const xs = sb[k];
    if (!Array.isArray(xs)) continue;
    for (const x of xs as Array<Record<string, unknown>>) {
      const plugin = (x?.plugin ?? {}) as Record<string, unknown>;
      add(`${k}: ${String(x?.why ?? x?.reason ?? 'no reason given')}`, typeof plugin.name === 'string' ? plugin.name : undefined);
    }
  }
  for (const c of Array.isArray(sb.curves) ? (sb.curves as Array<Record<string, unknown>>) : []) {
    if (c?.approximated !== false || c?.dropped !== undefined) add('curves: approximated or dropped');
  }
  for (const t of Array.isArray(sb.tiles) ? (sb.tiles as Array<Record<string, unknown>>) : []) if (t?.dropped !== 0) add('tiles: dropped');
  const losses = [...m.entries()].map(([what, e]) => ({ what, count: e.count, ...(e.detail.length ? { detail: [...new Set(e.detail)].join('; ') } : {}) })).sort((a, b) => b.count - a.count);
  return { verdict: typeof r.verdict === 'string' ? r.verdict : null, losses };
}

/**
 * Stage A over every corpus Edit; with `sasConvert` (S-569 AU9) stage B too, the lab binary in --dry-run against the
 * scan record in `scanRecordDir` (synthetic, D-265). SHA256SUMS before and after; each Edit in its own lab userData
 * (deleted after its run); T1 around every run; no plan bytes kept (only the report).
 */
export async function runCorpusE1(opts: CorpusOptions): Promise<CorpusRow[]> {
  // stage B: the lab binary anchors its run folder under HOME's cache root (B1), so the run's home IS the lab home
  const labHome = process.env.HOME ?? '';
  if (opts.sasConvert && !labHome.endsWith('/sas-lab/home')) throw new Error(`stage B runs in the lab env only (HOME=${labHome})`);
  const before = verifyCorpus(opts.corpus);
  fs.mkdirSync(opts.out, { recursive: true });
  const out = fs.realpathSync(opts.out);
  if (out.startsWith(fs.realpathSync(opts.corpus))) throw new Error('the output folder may not lie inside the corpus');
  const home = opts.sasConvert ? labHome : path.join(out, 'home');
  fs.mkdirSync(home, { recursive: true });
  const bin = opts.sasConvert ?? standIn(out);
  const scanRecord = opts.scanRecordDir ? path.join(opts.scanRecordDir, 'plugin-scan.json') : undefined;
  delete process.env.SAS_E1_CAPTURE;
  const rows: CorpusRow[] = [];
  for (const entry of before.slice(0, opts.limit ?? before.length)) {
    const root = path.join(out, 'projects', path.basename(entry.file, '.sasproj'));
    const cp = await corpusProject(entry, root);
    const editPath = path.join(root, 'edit.json');
    fs.writeFileSync(editPath, JSON.stringify(cp.editJson));
    process.env.SAS_E1_EDIT_JSON = editPath;
    if (opts.keepPlans) {
      process.env.SAS_E1_CAPTURE = path.join(out, 'plans', cp.uuid);
      fs.mkdirSync(process.env.SAS_E1_CAPTURE, { recursive: true });
    }
    const media = fs.readdirSync(path.join(root, 'media')).map((n) => path.join(root, 'media', n));
    const fp = (): ReturnType<typeof fingerprintV1> => fingerprintV1({ userData: cp.userData, dbPath: cp.dbPath, media }, cp.db);
    const b = fp();
    const r = await runConvert(cp.projectId, 'dry-run', depsFor(cp, home, bin, opts, cp.instrumentIds, scanRecord));
    const t1 = diffV1(b, fp());
    cp.db.close();
    fs.rmSync(root, { recursive: true, force: true });
    if (!r.ok) {
      rows.push({ uuid: cp.uuid, project: `Corpus ${cp.uuid.slice(0, 8)}`, ok: false, error: `${r.errorCode}: ${r.error}`, notCarried: [], different: [], hostNotCarried: 0, t1, facts: cp.facts });
      continue;
    }
    rows.push({
      uuid: cp.uuid,
      project: `Corpus ${cp.uuid.slice(0, 8)}`,
      ok: true,
      verdict: copyVerdict(r.stageA).label,
      carried: r.stageA.carried,
      notCarried: [...r.stageA.notCarried].sort((x, y) => y.count - x.count),
      different: [...r.stageA.different].sort((x, y) => y.count - x.count),
      hostNotCarried: r.stageA.hostNotCarried.length,
      t1,
      lanes: r.stageA.lanes,
      facts: cp.facts,
      ...(opts.sasConvert ? { stageB: r.stageB, stageBVerdict: stageBLosses(r.stageB).verdict, stageBLosses: stageBLosses(r.stageB).losses } : {}),
    });
  }
  const after = verifyCorpus(opts.corpus);
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('the corpus changed during the run');
  fs.writeFileSync(path.join(out, 'e1-corpus.json'), JSON.stringify(rows, null, 2));
  fs.writeFileSync(path.join(out, 'e1-corpus.md'), corpusMarkdown(rows));
  return rows;
}

const DECKS_START_EMPTY = 'the decks start empty (deck contents are session state)';

/**
 * S-615: the corpus must hold no audio clip v1 loops (the copy plays every clip once): stage A's LOOP_NOT_CARRIED
 * count over every row. E1 asserts it is 0 (the summary says so; the CLI exits 3 otherwise).
 */
export function loopNotCarried(rows: readonly E1Row[]): { count: number; songs: string[] } {
  let count = 0;
  const songs: string[] = [];
  for (const r of rows) {
    const n = r.different.filter((d) => d.what === LOOP_NOT_CARRIED).reduce((a, d) => a + d.count, 0);
    if (n > 0) songs.push(r.project);
    count += n;
  }
  return { count, songs };
}

/** A stage-A report line's total over the rows, and the songs it names (`list`: notCarried or different). */
export function lineCount(rows: readonly E1Row[], what: string, list: 'notCarried' | 'different' = 'notCarried'): { count: number; songs: string[] } {
  let count = 0;
  const songs: string[] = [];
  for (const r of rows) {
    const n = r[list].filter((d) => d.what === what).reduce((a, d) => a + d.count, 0);
    if (n > 0) songs.push(r.project);
    count += n;
  }
  return { count, songs };
}

/** S-620: audible v1 clip attributes the copy cannot carry (stage A's CLIP_ATTR_NOT_CARRIED); E1 asserts 0. */
export function clipAttrsNotCarried(rows: readonly E1Row[]): { count: number; songs: string[] } {
  return lineCount(rows, CLIP_ATTR_NOT_CARRIED);
}

/** S-620 r2 (A6): Volume & Pan pan laws other than linear (not carried); E1 asserts 0. */
export function panLawsNotCarried(rows: readonly E1Row[]): { count: number; songs: string[] } {
  return lineCount(rows, PAN_LAW_NOT_CARRIED);
}

/**
 * S-627 (#29 A2, Q4): stage A's volume lanes over the rows: marked derived ($derivedFaderCurve), carried as the user's
 * ($faderCurve), and of those the two reported kinds; plus stage B's `lanesDerived` when stage B ran (S-628).
 */
export function laneTotals(rows: readonly E1Row[]): { derived: number; user: number; editedAfterPush: number; fadeWithoutPushState: number; stageBDerived: number | null } {
  const t = { derived: 0, user: 0, editedAfterPush: 0, fadeWithoutPushState: 0, stageBDerived: null as number | null };
  for (const r of rows) {
    if (!r.lanes) continue;
    t.derived += r.lanes.derived;
    t.user += r.lanes.user;
    t.editedAfterPush += r.lanes.editedAfterPush;
    t.fadeWithoutPushState += r.lanes.fadeWithoutPushState;
    const b = r.stageB === undefined ? null : lanesDerivedOf(r.stageB);
    if (b) t.stageBDerived = (t.stageBDerived ?? 0) + b.length;
  }
  return t;
}

/** The E1 summary's line for one count (`must0`: the run fails unless it is 0). */
function countLine(label: string, c: { count: number; songs: string[] }, must0: boolean): string {
  return `${label}${must0 ? ' (must be 0)' : ''}: ${c.count}${c.songs.length ? ` (${c.songs.join(', ')})` : ''}.`;
}

/** The per-project table and the album totals. */
export function corpusMarkdown(rows: readonly CorpusRow[]): string {
  const per = ['| Project | Verdict | Tracks (rows / Edit) | Samplers (sounds; disabled) | Buses | Not carried | Different | Top not carried |', '|---|---|---|---|---|---|---|---|'];
  const sum = (xs: ReadonlyArray<{ count: number }>): number => xs.reduce((a, x) => a + x.count, 0);
  for (const r of rows) {
    const top = r.notCarried.slice(0, 4).map((n) => `${n.what} ×${n.count}`).join('; ');
    per.push(`| ${r.project} | ${r.ok ? r.verdict : `REFUSED: ${r.error}`} | ${r.facts.stamped} / ${r.facts.tracks} | ${r.facts.samplers} (${r.facts.sounds}; ${r.facts.disabledSamplers}) | ${r.facts.buses} | ${sum(r.notCarried)} | ${sum(r.different)} | ${top} |`);
  }
  const ok = rows.filter((r) => r.ok);
  const complete = ok.filter((r) => r.notCarried.length === 0).length;
  const withDiffs = ok.filter((r) => r.notCarried.length === 0 && r.different.some((d) => d.what !== DECKS_START_EMPTY)).length;
  const tally = (pick: (r: CorpusRow) => ReadonlyArray<{ what: string; count: number }>): string[] => {
    const m = new Map<string, { count: number; songs: number }>();
    for (const r of ok) {
      for (const n of pick(r)) {
        const e = m.get(n.what) ?? { count: 0, songs: 0 };
        e.count += n.count;
        e.songs += 1;
        m.set(n.what, e);
      }
    }
    return [...m.entries()].sort((a, b) => b[1].songs - a[1].songs || b[1].count - a[1].count).map(([w, e]) => `| ${w} | ${e.count} | ${e.songs} |`);
  };
  const withB = ok.filter((r) => r.stageBVerdict !== undefined);
  const both = withB.filter((r) => r.notCarried.length === 0 && r.stageBVerdict === 'complete').length;
  const stageB =
    withB.length === 0
      ? []
      : [
          '',
          `Stage B (sas-convert plan --dry-run): ran ${withB.length}; its verdict complete ${withB.filter((r) => r.stageBVerdict === 'complete').length}, partial ${withB.filter((r) => r.stageBVerdict === 'partial').length}. Complete in BOTH stages: ${both}; partial ${withB.length - both}.`,
          '',
          '| Stage B loss (list: why) | Total count | Songs affected |',
          '|---|---|---|',
          ...tally((r) => r.stageBLosses ?? []),
        ];
  const tot = [
    `Songs: ${rows.length}; complete ${complete} (of them with a difference beyond the empty decks: ${withDiffs}); partial (loses something) ${ok.length - complete}; refused ${rows.length - ok.length}; empty Edits ${rows.filter((r) => r.facts.tracks === 0).length}; T1 red ${rows.filter((r) => r.t1.length > 0).length}.`,
    `Audio clip loops not carried (S-615, must be 0): ${loopNotCarried(rows).count}${loopNotCarried(rows).songs.length ? ` (${loopNotCarried(rows).songs.join(', ')})` : ''}.`,
    `Audible clip attributes not carried (S-620, must be 0): ${clipAttrsNotCarried(rows).count}${clipAttrsNotCarried(rows).songs.length ? ` (${clipAttrsNotCarried(rows).songs.join(', ')})` : ''}.`,
    countLine('Pan laws not carried (S-620)', panLawsNotCarried(rows), true),
    countLine('Tracks with Volume & Pan switched off, carried at 0 dB and centre (S-620)', lineCount(rows, VP_DISABLED, 'different'), false),
    countLine('Tracks with more than one Volume & Pan (S-620)', lineCount(rows, VP_MULTIPLE, 'different'), false),
    countLine('Audio clips whose DB and Edit placement differ, the Edit carried (S-620)', lineCount(rows, PLACEMENT_DIFFERS, 'different'), false),
    countLine('Audio clips placed at a guessed 48 kHz (placement uncertain; S-620 r4)', lineCount(rows, PLACEMENT_UNCERTAIN, 'different'), false),
    countLine('Projects to check by ear: DB-only clip offsets, no inferable engine rate (S-620 r4)', lineCount(rows, RATE_UNKNOWN_CHECK_BY_EAR, 'different'), false),
    countLine("Audio clips placed at the project's inferred engine rate (S-620 r4)", lineCount(rows, RATE_INFERRED, 'different'), false),
    countLine('Volume lanes with curved segments, carried as straight lines (S-627)', lineCount(rows, LANE_CURVED, 'different'), false),
    countLine('Projects whose tracks agree at different engine rates (S-620 r4)', lineCount(rows, RATE_CONFLICT, 'different'), false),
    ((l) => `Volume lanes (S-627): marked derived ${l.derived}; carried as the user's ${l.user} (no longer matching Animate's fade ${l.editedAfterPush}; fade with no push record, reported ${l.fadeWithoutPushState})${l.stageBDerived === null ? '' : `; stage B lanesDerived ${l.stageBDerived}`}.`)(laneTotals(rows)),
    '',
    '| Not carried (reason) | Total count | Songs affected |',
    '|---|---|---|',
    ...tally((r) => r.notCarried),
    '',
    '| Different (reason) | Total count | Songs affected |',
    '|---|---|---|',
    ...tally((r) => r.different),
    ...stageB,
  ];
  return `${tot.join('\n')}\n\n${per.join('\n')}\n`;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const val = (k: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const outDir = val('--out') ?? path.join(os.tmpdir(), `sas-convert-e1-${Date.now()}`);
  const corpus = val('--corpus');
  if (corpus) {
    runCorpusE1({
      corpus,
      out: outDir,
      noProcessScan: argv.includes('--no-process-scan'),
      keepPlans: argv.includes('--keep-plans'),
      ...(val('--limit') ? { limit: Number(val('--limit')) } : {}),
      // absolute: the run spawns the binary from another folder
      ...(val('--sas-convert') ? { sasConvert: path.resolve(val('--sas-convert') as string) } : {}),
      ...(val('--scan-record-dir') ? { scanRecordDir: path.resolve(val('--scan-record-dir') as string) } : {}),
    })
      .then((rows) => {
        process.stdout.write(`${corpusMarkdown(rows)}\n${outDir}/e1-corpus.json\n`);
        const loops = loopNotCarried(rows);
        if (loops.count > 0) {
          process.stderr.write(`S-615: ${loops.count} audio clip loop(s) not carried in ${loops.songs.join(', ')} (must be 0)\n`);
          process.exit(3);
        }
        const laws = panLawsNotCarried(rows);
        if (laws.count > 0) {
          process.stderr.write(`S-620: ${laws.count} pan law(s) not carried in ${laws.songs.join(', ')} (must be 0)\n`);
          process.exit(3);
        }
        const attrs = clipAttrsNotCarried(rows);
        if (attrs.count > 0) {
          process.stderr.write(`S-620: ${attrs.count} audible clip attribute(s) not carried in ${attrs.songs.join(', ')} (must be 0)\n`);
          process.exit(3);
        }
      })
      .catch((err: unknown) => {
        process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
        process.exit(1);
      });
  } else
  runE1({ out: outDir, sasConvert: val('--sas-convert') ?? null, make: argv.includes('--make'), noProcessScan: argv.includes('--no-process-scan') })
    .then((rows) => {
      process.stdout.write(summaryMarkdown(rows));
      process.stdout.write(`\n${outDir}/e1-summary.json\n`);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exit(1);
    });
}
