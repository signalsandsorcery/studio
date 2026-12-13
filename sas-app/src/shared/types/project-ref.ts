/**
 * S-483 (L5 slice S2, doc 12 §1.1 / §2.2): a reference to a project of either kind.
 *
 *   - `legacy`: a row in today's `projects` table (or a `.sas` zip imported into one). Opened on the legacy engine through
 *     `switchToProjectById`, exactly as before.
 *   - `core`: a `.sasproject` package folder. The engine core owns the document; the app keeps only a row in the
 *     library index (`src/main/library/library-index.ts`). Opened through `openCoreProject`.
 *
 * The kind is decided at open and never changes, and it is stored nowhere new: a `.sasproject` path is core, a DB id
 * is legacy. Where a project id string travels (IPC, tools, the renderer), a core project's id is
 * `core:<absolute package path>`. Legacy ids are `tracktion-<uuid>`, so the two can never collide. The path (not the
 * package uuid) is the identity because a copy left by a failed save-as can hold its source's uuid (ADR 0006, C-7
 * as-built note): two packages may share a uuid, never a path.
 */

export type ProjectKind = 'legacy' | 'core';

export type ProjectRef =
  | { kind: 'legacy'; id: string }
  | { kind: 'core'; path: string; uuid?: string };

/** The package extension the core opens (`sas_package::EXTENSION`; D-234). */
export const SASPROJECT_EXTENSION = 'sasproject';

/** The prefix of a core project's id string. */
export const CORE_PROJECT_ID_PREFIX = 'core:';

/**
 * True when the path names a `.sasproject` package (by name only; nothing is read). The extension is case-exact, as
 * the core's `is_package` compares it (red team N1): `Song.SASPROJECT` would be refused as NOT_A_PACKAGE.
 */
export function isSasprojectPath(p: string): boolean {
  const base = p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '';
  return base.endsWith(`.${SASPROJECT_EXTENSION}`) && base.length > SASPROJECT_EXTENSION.length + 1;
}

/**
 * D-672: true when the path names a project in the retired engine's format: a `.sas` document or a `.sasproj` working
 * file (by name only; nothing is read). The Rust-only app refuses to open either and ships no converter.
 */
export function isLegacyProjectPath(p: string): boolean {
  const base = (p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '').toLowerCase();
  return (base.endsWith('.sas') && base.length > 4) || (base.endsWith('.sasproj') && base.length > 8);
}

/** The id string for a core project at `packagePath`. */
export function coreProjectId(packagePath: string): string {
  return `${CORE_PROJECT_ID_PREFIX}${packagePath.replace(/[/\\]+$/, '')}`;
}

/** True when the id string names a core project. */
export function isCoreProjectId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(CORE_PROJECT_ID_PREFIX) && id.length > CORE_PROJECT_ID_PREFIX.length;
}

/** The ref for an id string or a ref. A `core:` id becomes a core ref; anything else is a legacy DB id. */
export function toProjectRef(idOrRef: string | ProjectRef): ProjectRef {
  if (typeof idOrRef !== 'string') return idOrRef;
  if (isCoreProjectId(idOrRef)) return { kind: 'core', path: idOrRef.slice(CORE_PROJECT_ID_PREFIX.length) };
  return { kind: 'legacy', id: idOrRef };
}

/** The id string for a ref. */
export function projectRefId(ref: ProjectRef): string {
  return ref.kind === 'core' ? coreProjectId(ref.path) : ref.id;
}
