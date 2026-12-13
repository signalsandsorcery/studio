/** Scoped libproc adapter. No launch on import; no ps fallback or successful absence inference. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { z } from 'zod';

export const metadataHelperSchema = z.object({
  schema: z.literal(1),
  relativePath: z.literal('release-smoke/arm64/owned-process-metadata'),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  stageReceiptSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type MetadataHelperDescriptor = z.infer<typeof metadataHelperSchema>;
const integer = z.number().int().safe().nonnegative();
const pid = integer.min(2).max(2147483647);
const recordSchema = z.object({
  pid, ppid: integer.max(2147483647), pgid: pid, uid: integer, realUid: integer,
  startSec: integer.min(1), startUsec: integer.max(999999),
  executable: z.string().min(1).max(4095).refine(value => path.isAbsolute(value) && path.normalize(value) === value && !value.includes('\0')),
}).strict();
export type SmokeProcessIdentity = z.infer<typeof recordSchema>;
const resultSchema = z.object({ schema: z.literal(1), operation: z.literal('owned-group'), status: z.literal('ok'), observer: recordSchema, records: z.array(recordSchema).min(2).max(1023) }).strict();
function refuse(): never { throw new Error('PACKAGED_SMOKE_METADATA_REFUSED'); }
function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function checkedFile(file: string, limit: number, executable: boolean): Buffer {
  if (fs.realpathSync(file) !== file) return refuse();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > limit || (st.mode & 0o6000) || (executable && (st.mode & 0o7777) !== 0o755)) return refuse();
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (bytes.length !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) return refuse();
    return bytes;
  } finally { fs.closeSync(fd); }
}
/** Candidate identity is supplied by bootstrap, never searched in PATH or arbitrary env. */
export function validateMetadataHelperFiles(resources: string, descriptor: MetadataHelperDescriptor): string {
  const parsed = metadataHelperSchema.safeParse(descriptor);
  if (!parsed.success || !path.isAbsolute(resources) || path.normalize(resources) !== resources) return refuse();
  const file = path.join(resources, parsed.data.relativePath);
  const stage = path.join(path.dirname(file), 'staged-from.json');
  if (digest(checkedFile(file, 1024 * 1024, true)) !== descriptor.sha256 || digest(checkedFile(stage, 65536, false)) !== descriptor.stageReceiptSha256) return refuse();
  return file;
}
/** Mutable parent/group authority is deliberately separate from immutable incarnation. */
export function processIncarnation(record: SmokeProcessIdentity): string {
  return JSON.stringify([record.pid, record.uid, record.realUid, record.startSec, record.startUsec, record.executable]);
}
function exact(a: SmokeProcessIdentity, b: SmokeProcessIdentity): boolean {
  return processIncarnation(a) === processIncarnation(b) && a.ppid === b.ppid && a.pgid === b.pgid;
}
export interface MetadataExpectation { appPid: number; appExecutable: string; uid: number; helperExecutable: string }
/** Decode a complete successful response and remove only this exact spawned observer. */
export function decodeOwnedGroup(output: Buffer, spawnedPid: number, expected: MetadataExpectation): readonly SmokeProcessIdentity[] {
  if (!Buffer.isBuffer(output) || output.length === 0 || output.length > 65536 || !pid.safeParse(spawnedPid).success) return refuse();
  const text = output.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(output)) return refuse();
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return refuse(); }
  const result = resultSchema.safeParse(raw);
  if (!result.success) return refuse();
  const { observer, records } = result.data;
  const app = records.find(row => row.pid === expected.appPid);
  if (!app || app.executable !== expected.appExecutable || observer.pid !== spawnedPid || observer.ppid !== expected.appPid || observer.executable !== expected.helperExecutable || observer.pid === expected.appPid || observer.pgid !== app.pgid) return refuse();
  if (new Set(records.map(row => row.pid)).size !== records.length || records.some(row => row.uid !== expected.uid || row.realUid !== expected.uid || row.pgid !== app.pgid)) return refuse();
  const observed = records.find(row => row.pid === observer.pid);
  if (!observed || !exact(observed, observer) || observer.uid !== expected.uid || observer.realUid !== expected.uid) return refuse();
  return Object.freeze(records.filter(row => row !== observed).map(row => Object.freeze(row)));
}
export interface MetadataRunResult { pid: number; status: number | null; signal: string | null; error?: unknown; stdout: Buffer; stderr: Buffer }
export interface MetadataInspectionIO {
  verify: typeof validateMetadataHelperFiles;
  run: (file: string, env: NodeJS.ProcessEnv, cwd: string) => MetadataRunResult;
}
const system: MetadataInspectionIO = {
  verify: validateMetadataHelperFiles,
  run: (file, env, cwd) => spawnSync(file, ['--owned-group'], { cwd, env, shell: false, timeout: 1000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'] }),
};
export function createOwnedMetadataInspector(options: {
  descriptor: MetadataHelperDescriptor; resources: string; appPid: number; appExecutable: string; uid: number;
  home: string; tmp: string; cwd: string;
}, io: MetadataInspectionIO = system): () => readonly SmokeProcessIdentity[] {
  let anchor: SmokeProcessIdentity | undefined;
  let failed = false;
  return (): readonly SmokeProcessIdentity[] => {
    if (failed) return refuse();
    try {
      const helperExecutable = io.verify(options.resources, options.descriptor);
      const result = io.run(helperExecutable, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', HOME: options.home, CFFIXED_USER_HOME: options.home, TMPDIR: options.tmp }, options.cwd);
      if (result.error || result.status !== 0 || result.signal !== null || !Buffer.isBuffer(result.stderr) || result.stderr.length) return refuse();
      const rows = decodeOwnedGroup(result.stdout, result.pid, { ...options, helperExecutable });
      if (io.verify(options.resources, options.descriptor) !== helperExecutable) return refuse();
      const app = rows.find(row => row.pid === options.appPid);
      if (!app || (anchor && !exact(anchor, app))) return refuse();
      anchor = app;
      return rows;
    } catch {
      failed = true; // inspection loss permanently revokes this inspector, never empty-success
      return refuse();
    }
  };
}
