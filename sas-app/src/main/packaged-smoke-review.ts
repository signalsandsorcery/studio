/**
 * S-871 P12: the packaged-smoke launch gate. Pure Node (fs/os); no Electron, storage or network on import.
 *
 * The external adapter (scripts/release-headless-smoke.js assertSafetyReview) binds the reviewed receipt to this
 * source, candidate inventory and OS by hash before launch, then copies the exact receipt bytes read-only into the
 * owned control directory. Inside the confined app this gate refuses unless that copy is a PASSED review with all
 * seven native controls passed for this OS. A "proposed" (draft) or any other receipt keeps the refusal.
 */
import * as fs from 'fs';
import * as os from 'os';

export const SMOKE_SANDBOX_CONTROLS = Object.freeze(['protected-files', 'scratch-writes', 'descendant-inheritance', 'cfprefsd-mach',
  'loopback-network', 'electron-owned-preferences', 'electron-temp-cache'] as const);
export const SMOKE_REVIEW_FILE = 'smoke-sandbox-review.json';
export const SMOKE_REVIEW_PENDING = 'PACKAGED_SMOKE_CUTOVER_PENDING: joint bootstrap/runtime confinement review is pending; confined /bin/ps is denied, reviewed non-setuid metadata inspection is required';

const HASH = /^[a-f0-9]{64}$/;
const EVIDENCE = /^release-evidence\/[\w.-]+\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Pure: does this parsed receipt authorize a packaged smoke launch on `osRelease`? */
export function isPassedSmokeReview(value: unknown, osRelease: string): boolean {
  if (!isRecord(value)) return false;
  if (value.schema !== 1 || value.kind !== 'smoke-sandbox-review' || value.status !== 'passed') return false;
  if (typeof value.appSourceSha256 !== 'string' || !HASH.test(value.appSourceSha256)) return false;
  if (typeof value.inventorySha256 !== 'string' || !HASH.test(value.inventorySha256)) return false;
  if (value.osRelease !== osRelease) return false;
  const controls = value.controls;
  if (!isRecord(controls)) return false;
  if (Object.keys(controls).sort().join(',') !== [...SMOKE_SANDBOX_CONTROLS].sort().join(',')) return false;
  return SMOKE_SANDBOX_CONTROLS.every(name => {
    const entry = controls[name];
    return isRecord(entry) && entry.status === 'passed' && typeof entry.file === 'string' && EVIDENCE.test(entry.file) &&
      typeof entry.sha256 === 'string' && HASH.test(entry.sha256);
  });
}

/** Reads the adapter's read-only copy from the validated owned control directory. Throws the pending refusal otherwise. */
export function requirePassedSmokeReview(control: string, uid: number, osRelease: string = os.release()): void {
  let value: unknown;
  try {
    const fd = fs.openSync(`${control}/${SMOKE_REVIEW_FILE}`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o777) !== 0o400 || stat.size > 65536) throw new Error('unsafe');
      value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch {
    throw new Error(SMOKE_REVIEW_PENDING);
  }
  if (!isPassedSmokeReview(value, osRelease)) throw new Error(SMOKE_REVIEW_PENDING);
}
