/**
 * S-917 (Steve: "will all these mirgation issues be applied to all album tracks? I don't want to have to patch each of
 * these issues in each track"): ONE migration repair over every `*.sasproject` under an album folder.
 *
 *   - Dry run (the default): each package is read READ ONLY (package-read.ts) and every change and finding is listed
 *     per song. No core starts, no file is written.
 *   - Apply (`apply: true`): a package with changes is opened in a private core (scripts/lib/migration-repair-lab-core.ts: no plugin host, the
 *     dummy device, an OS port), the checks run again on the core's own snapshot, every change goes in as ONE intent
 *     (a single `intent.submit`, or one `intent.batch`: one undo step per song, actor `cli`), the project is saved,
 *     the checks run a third time and must propose nothing, then the project is closed and the core stopped.
 *   - A package whose `.lock` names a live process is open in a running core (the app): it is skipped, never touched.
 *   - Idempotent: a second apply finds nothing to change and starts no core.
 */

import * as path from 'path';
import { parseCoreClips, parseCoreSnapshot, type CoreProjectModel } from '../core-document';
import { MIGRATION_REPAIR_CHECKS, planMigrationRepair, resolveCheckIds, type RepairChange, type RepairFinding, type RepairInput, type RepairIntent } from './checks';
import { listAlbumPackages, pidAlive, readPackageForRepair, readPackageLock } from './package-read';

export interface RpcReply {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** One private core with one package open (scripts/lib/migration-repair-lab-core.ts; a fake in tests). */
export interface RepairCoreSession {
  call(method: string, params: Record<string, unknown>): Promise<RpcReply>;
  stop(): Promise<void>;
}

export const REPAIR_ACTOR = 'cli';
export const REPAIR_GROUP = 'migration-repair';

export type SongStatus = 'nothing-to-change' | 'would-change' | 'changed' | 'skipped' | 'failed';

export interface SongReport {
  song: string;
  dir: string;
  status: SongStatus;
  changes: RepairChange[];
  findings: RepairFinding[];
  why?: string;
}

export interface AlbumRepairOptions {
  albumDir: string;
  apply: boolean;
  checks?: readonly string[];
  /** Only these songs (folder names without `.sasproject`); all when absent. */
  songs?: readonly string[];
}

export interface AlbumRepairDeps {
  openCore(packageDir: string): Promise<RepairCoreSession>;
  isAlive?(pid: number): boolean;
  log?(line: string): void;
}

function songName(dir: string): string {
  return path.basename(dir).replace(/\.sasproject$/, '');
}

function replyError(method: string, r: RpcReply): string | null {
  return r.error ? `${method}: ${r.error.message}` : null;
}

/** The intent that applies every change at once: one `intent.submit` (one undo step). */
export function repairSubmitParams(intents: readonly RepairIntent[]): Record<string, unknown> {
  if (intents.length === 1) {
    const only = intents[0] as RepairIntent;
    return { command: only.command, params: only.params, actor: REPAIR_ACTOR, group: REPAIR_GROUP };
  }
  return { command: 'intent.batch', params: { intents: intents.map((i) => ({ command: i.command, params: i.params })) }, actor: REPAIR_ACTOR, group: REPAIR_GROUP };
}

/** The core's live document as a repair input: its snapshot's project and its clips. */
async function liveInput(core: RepairCoreSession): Promise<{ input: RepairInput; mode: string } | { error: string }> {
  const snap = await core.call('project.snapshot', {});
  const se = replyError('project.snapshot', snap);
  if (se) return { error: se };
  const parsed = parseCoreSnapshot(snap.result, Date.now());
  if (!parsed.ok) return { error: `project.snapshot: ${parsed.path}: ${parsed.why}` };
  const project: CoreProjectModel = parsed.value.project;
  const clipIds = [...new Set(project.decks.flatMap((d) => d.scenes.flatMap((s) => s.tracks.map((t) => t.clipId))))];
  const notes = new Map<string, number>();
  if (clipIds.length > 0) {
    const c = await core.call('project.clips', { clipIds });
    const ce = replyError('project.clips', c);
    if (ce) return { error: ce };
    const clips = parseCoreClips(c.result);
    if (!clips.ok) return { error: `project.clips: ${clips.path}: ${clips.why}` };
    for (const clip of clips.value) notes.set(clip.id, clip.notes.length);
  }
  return { input: { project, notesOf: (id: string): number | null => notes.get(id) ?? null }, mode: parsed.value.mode };
}

async function applySong(dir: string, checks: readonly string[] | undefined, deps: AlbumRepairDeps): Promise<SongReport> {
  const base: SongReport = { song: songName(dir), dir, status: 'failed', changes: [], findings: [] };
  let core: RepairCoreSession | null = null;
  try {
    core = await deps.openCore(dir);
    const live = await liveInput(core);
    if ('error' in live) return { ...base, why: live.error };
    if (live.mode !== 'readWrite') return { ...base, why: `the core opened it ${live.mode}, not read-write` };
    const plan = planMigrationRepair(live.input, checks);
    if (plan.changes.length === 0) {
      await core.call('project.close', {});
      return { ...base, status: 'nothing-to-change', findings: plan.findings };
    }
    const sub = await core.call('intent.submit', repairSubmitParams(plan.changes.map((c) => c.intent)));
    const sube = replyError('intent.submit', sub);
    if (sube) return { ...base, changes: plan.changes, findings: plan.findings, why: `${sube} (nothing was changed)` };
    const save = await core.call('project.save', {});
    const savee = replyError('project.save', save);
    if (savee) return { ...base, changes: plan.changes, findings: plan.findings, why: savee };
    const after = await liveInput(core);
    if ('error' in after) return { ...base, changes: plan.changes, findings: plan.findings, why: `re-check: ${after.error}` };
    const left = planMigrationRepair(after.input, checks).changes;
    if (left.length > 0) return { ...base, changes: plan.changes, findings: plan.findings, why: `re-check: ${left.length} change(s) still proposed after the apply` };
    const close = await core.call('project.close', {});
    const closee = replyError('project.close', close);
    if (closee) return { ...base, changes: plan.changes, findings: plan.findings, why: closee };
    return { ...base, status: 'changed', changes: plan.changes, findings: plan.findings };
  } catch (err: unknown) {
    return { ...base, why: err instanceof Error ? err.message : String(err) };
  } finally {
    if (core) await core.stop();
  }
}

export async function runAlbumRepair(opts: AlbumRepairOptions, deps: AlbumRepairDeps): Promise<SongReport[]> {
  const log = deps.log ?? ((): void => undefined);
  resolveCheckIds(opts.checks); // an unknown check name is refused before anything is read
  const wanted = opts.songs && opts.songs.length > 0 ? new Set(opts.songs) : null;
  const reports: SongReport[] = [];
  for (const dir of listAlbumPackages(opts.albumDir)) {
    const song = songName(dir);
    if (wanted && !wanted.has(song)) continue;
    let report: SongReport;
    try {
      const dry = planMigrationRepair(readPackageForRepair(dir), opts.checks);
      report = { song, dir, status: dry.changes.length > 0 ? 'would-change' : 'nothing-to-change', changes: dry.changes, findings: dry.findings };
      if (opts.apply && dry.changes.length > 0) {
        const lock = readPackageLock(dir, deps.isAlive ?? pidAlive);
        if (lock && lock.alive) {
          report = { ...report, status: 'skipped', why: `open in a running core${lock.pid !== null ? ` (pid ${lock.pid})` : ''}: close it, then run again` };
        } else {
          report = await applySong(dir, opts.checks, deps);
        }
      }
    } catch (err: unknown) {
      report = { song, dir, status: 'failed', changes: [], findings: [], why: err instanceof Error ? err.message : String(err) };
    }
    log(`${song}: ${report.status}${report.why ? ` (${report.why})` : ''}`);
    reports.push(report);
  }
  return reports;
}

/** The dry-run / apply listing: every change and finding, per song, then the totals. */
export function formatAlbumRepair(reports: readonly SongReport[], apply: boolean): string {
  const lines: string[] = [];
  lines.push(`migration repair (${apply ? 'APPLY' : 'dry run'}), checks: ${MIGRATION_REPAIR_CHECKS.map((c) => `${c.id} [${c.ticket}${c.applies ? '' : ', report only'}]`).join(', ')}`);
  const totals = new Map<string, number>();
  for (const r of reports) {
    lines.push(`\n${r.song}: ${r.status}${r.why ? ` (${r.why})` : ''}; ${r.changes.length} change(s), ${r.findings.length} finding(s)`);
    for (const c of r.changes) lines.push(`  change  ${c.check}  scene "${c.sceneName}" track "${c.trackName}" ${c.trackId}: ${c.summary}`);
    for (const f of r.findings) lines.push(`  finding ${f.check}  ${f.sceneName !== undefined ? `scene "${f.sceneName}" ` : ''}${f.trackName !== undefined ? `track "${f.trackName}" ${f.trackId ?? ''}` : ''}: ${f.summary}`);
    totals.set(r.status, (totals.get(r.status) ?? 0) + 1);
  }
  const changes = reports.reduce((n, r) => n + r.changes.length, 0);
  const findings = reports.reduce((n, r) => n + r.findings.length, 0);
  lines.push(`\n${reports.length} song(s): ${[...totals.entries()].map(([k, v]) => `${v} ${k}`).join(', ')}; ${changes} change(s), ${findings} finding(s)`);
  return lines.join('\n');
}
