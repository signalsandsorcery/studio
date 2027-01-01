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

/** ASCII letters only, as the core's `eq_ignore_ascii_case`: no other letter folds onto one of these. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** The last name of a path, without a trailing separator. */
function lastName(p: string): string {
  return p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '';
}

/**
 * True when the path names a `.sasproject` package (by name only; nothing is read). The one comparison of the
 * extension in the app, ASCII case-blind as the core's `sas_package::has_extension` (ruled 2026-12-22):
 * `Song.SASPROJECT` and `Song.SasProject` are projects. What the app names itself is lower case
 * ([`SASPROJECT_EXTENSION`]), a name that already ends in the extension in any case never gets it appended, and a
 * folder that exists is never renamed.
 */
export function isSasprojectPath(p: string): boolean {
  const base = lastName(p);
  const dotted = SASPROJECT_EXTENSION.length + 1;
  return base.length > dotted && asciiLower(base.slice(-dotted)) === `.${SASPROJECT_EXTENSION}`;
}

/** A package's folder name without its extension, in whatever case the extension is written; other names whole. */
export function sasprojectFolderName(p: string): string {
  const base = lastName(p);
  return isSasprojectPath(base) ? base.slice(0, -(SASPROJECT_EXTENSION.length + 1)) : base;
}

/**
 * D-672: true when the path names a project in the retired engine's format: a `.sas` document or a `.sasproj` working
 * file (by name only; nothing is read). The Rust-only app refuses to open either and ships no converter.
 */
export function isLegacyProjectPath(p: string): boolean {
  const base = (p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '').toLowerCase();
  return (base.endsWith('.sas') && base.length > 4) || (base.endsWith('.sasproj') && base.length > 8);
}

/**
 * Where a copy asked for at `p` is written: `p` itself when it names a project, else with the extension added. The ending
 * of the earlier format is replaced, not added to: `Song.sasproj` is written as `Song.sasproject`.
 */
export function toSasprojectPath(p: string): string {
  if (isSasprojectPath(p)) return p;
  const stem = isLegacyProjectPath(p) ? p.replace(/\.(sas|sasproj)[/\\]*$/i, '') : p;
  return `${stem}.${SASPROJECT_EXTENSION}`;
}

/** The song file Studio on the Web saves. The desktop app opens it as a new project (web-song-open.ts). */
export const WEB_SONG_EXTENSION = 'sasplay';

/** True when the path names a Web song file (by name only; nothing is read). */
export function isWebSongPath(p: string): boolean {
  const base = lastName(p);
  const dotted = WEB_SONG_EXTENSION.length + 1;
  return base.length > dotted && asciiLower(base.slice(-dotted)) === `.${WEB_SONG_EXTENSION}`;
}

/** A whole project as one file is an ordinary zip: `Song.sasproject.zip` (project-archive.ts). */
export const PROJECT_ARCHIVE_EXTENSION = 'zip';

/**
 * True when the path may name a project file (by name only; what is in it decides). Any `.zip` counts: a browser saves a
 * second download as `Song.sasproject (1).zip`.
 */
export function isProjectArchivePath(p: string): boolean {
  const base = lastName(p);
  const dotted = PROJECT_ARCHIVE_EXTENSION.length + 1;
  return base.length > dotted && asciiLower(base.slice(-dotted)) === `.${PROJECT_ARCHIVE_EXTENSION}`;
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

/**
 * The path to open for what a person picked. A project is a folder, so a pick can land inside it (`project.json`, its
 * `audio` folder): that means the project around it, the innermost one. What can be opened itself (a project, a song
 * file, a project file, an old project, which is refused in words) stays as picked, and so does anything in no project.
 * By name only; nothing is read.
 */
export function projectPathToOpen(picked: string): string {
  if (isSasprojectPath(picked) || isLegacyProjectPath(picked) || isProjectArchivePath(picked) || isWebSongPath(picked)) return picked;
  for (let end = picked.length; end > 0; end -= 1) {
    if (!/[/\\]/.test(picked[end] ?? '')) continue;
    const folder = picked.slice(0, end);
    if (isSasprojectPath(folder)) return folder;
  }
  return picked;
}
