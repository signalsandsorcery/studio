/**
 * The musician's own drum and instrument samples on Web: Desktop's import wizard and pack list (main's
 * `user-sample-import-service.ts`), with the files kept in this browser. The audio is stored by its digest, as every
 * other sound of the page (browserSamples.ts); the packs are a small list beside the projects. A track names its sound by the digest
 * too (own-sounds.ts), so a song keeps playing when its pack is removed.
 */
import { DRUM_FOLDER_TO_INSTRUMENT, INSTRUMENT_CATEGORY_TO_INSTRUMENT } from '../../music-engine/constants/instrument-classification';
import {
  buildDrumSidecarPrompt, buildInstrumentPrompt, normalizeFolderToken, parseRootNoteFromFilename, resolveRootNoteFromChunks,
  suggestDrumRole, suggestInstrumentCategory,
} from '../../shared/audio/sample-import-classifier';
import { isOwnSoundPath, ownSoundRoot } from '../../shared/audio/own-sounds';
import { readWavChunks } from '../../shared/audio/wav-chunk-reader';
import { UNMAPPED_ROLE, userSamplesChangedPackId, type UserSampleKind as DesktopKind } from '../../shared/constants/user-sample-import';
import type {
  ScanFolderGroup, UserSampleImportCommit, UserSampleImportResult, UserSamplePackSummary, UserSampleScanResult,
} from '../../shared/types/user-samples.types';
import { AUDIO_FILE_EXTENSIONS, extractAudioExtension } from '../../shared/utils/audio-extensions';
import { browserStorageKey } from './browserClerkLoader';
import { asWav, keepAudio } from './browserSamples';
import { sha256Hex } from './browserWavImport';
import { filesInZip, isZip, type PickedFile as Picked } from './browserZip';

interface OwnFile { sha: string; role: string; name: string; folder: string; bytes: number; root?: number }
/** Loops are imported one by one here. */
type UserSampleKind = Exclude<DesktopKind, 'loops'>;
interface OwnPack { kind: UserSampleKind; slug: string; name: string; from: string; at: string; files: OwnFile[] }
interface Stored { packs: OwnPack[]; learned: Record<UserSampleKind, Record<string, string>> }
/** `role`: picked without a folder, so the file's own name says what it is, or null when it does not. */
interface PickedFile { file: Picked; sourceFolder: string; folderName: string; role?: string | null }
interface ScannedFile extends PickedFile { digest: string; duplicate: boolean }
interface Scan { kind: UserSampleKind; from: string; files: ScannedFile[] }
type Progress = { packId: string; status: 'installing' | 'complete'; progress: number; message?: string };
type Folder = { categoryId: string; subdir: string; manifest: Record<string, unknown> };

/** The list is kept with the songs, whose room is small. */
export const MAX_OWN_FILES = 1000;
/** A track's voice holds the whole file. */
export const MAX_OWN_FILE_BYTES = 20 * 1024 * 1024;
const FOLDER = 'browser-folder://';
const listKey = (): string => browserStorageKey('sas-own-samples-v1');
/** The stock library's folder names on Web (browserGrimoireSampler.ts), so that both draw from one pool. */
const WEB_FOLDER: Readonly<Record<string, string>> = { 'snare-standard': 'snare', 'hat-closed': 'hat' };
const isKind = (kind: unknown): kind is UserSampleKind => kind === 'drums' || kind === 'instruments';
const titleCase = (token: string): string => token.split(/[^a-z0-9]+/iu).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
const stem = (name: string): string => name.replace(/\.[^.]+$/u, '');

function read(): Stored {
  const empty: Stored = { packs: [], learned: { drums: {}, instruments: {} } };
  try {
    const stored = JSON.parse(localStorage.getItem(listKey()) ?? 'null') as Partial<Stored> | null;
    const packs = (Array.isArray(stored?.packs) ? stored.packs : []).filter(p => isKind(p?.kind) && typeof p.slug === 'string' && Array.isArray(p.files));
    return { packs, learned: { ...empty.learned, ...stored?.learned } };
  } catch {
    return empty;
  }
}

/**
 * A phone gives files. Where it offers folders at all, it may refuse the one with the downloads, and that is where a
 * musician's samples are.
 */
const givesFiles = (): boolean => window.matchMedia?.('(pointer: coarse)').matches ?? false;

function pickSounds(): Promise<File[] | null> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.webkitdirectory = !givesFiles();
    input.style.display = 'none';
    const done = (files: File[] | null): void => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(input.files?.length ? Array.from(input.files) : null), { once: true });
    input.addEventListener('cancel', () => done(null), { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

export class BrowserOwnSamples {
  private folder?: { path: string; files: File[] };
  private scans = new Map<string, Scan>();
  private listeners = new Set<{ packId: string; listener: (progress: Progress) => void }>();

  constructor(private readonly warn: (title: string, message: string) => void) {}

  handles(channel: unknown): boolean {
    return channel === 'dialog:select-directory' || /^user-samples:(scan|commit|list-packs|check-usage|remove-pack)$/.test(String(channel));
  }

  /** The channels the wizard and the pack list call. */
  async invoke(channel: string, args: unknown[]): Promise<unknown> {
    const [first, second] = args;
    switch (channel) {
      case 'dialog:select-directory': return this.pick();
      case 'user-samples:scan': return this.scan(String(first), second);
      case 'user-samples:commit': return this.commit(first as UserSampleImportCommit);
      case 'user-samples:list-packs': return { success: true, packs: read().packs.map(summary) };
      // A track names its audio itself, so none falls silent.
      case 'user-samples:check-usage':
        return { success: true, usage: { packId: first, referencingTrackCount: 0, currentlyArmedCount: 0, projectCount: 0, projects: [] } };
      default: return this.remove(String(first));
    }
  }

  onProgress(packId: string, listener: (progress: Progress) => void): () => void {
    const entry = { packId, listener };
    this.listeners.add(entry);
    return () => { this.listeners.delete(entry); };
  }

  // --- What the panels read -------------------------------------------------------------------------------------

  roots(kind: unknown): string[] {
    return read().packs.filter(p => p.kind === kind).map(p => ownSoundRoot(p.kind, p.slug));
  }

  private packAt(root: unknown): OwnPack | undefined {
    if (!isOwnSoundPath(root)) return undefined;
    return read().packs.find(p => root === ownSoundRoot(p.kind, p.slug));
  }

  /** The files under one pack; a drum's folder is its role. */
  audioFiles(root: unknown): string[] {
    const pack = this.packAt(root);
    return pack?.kind === 'drums' ? pack.files.map(f => drumPath(pack, f)) : [];
  }

  library(root: string): { root: string; version: string; flat: []; folders: Folder[] } {
    const pack = this.packAt(root);
    return { root, version: pack?.at ?? '', flat: [], folders: pack?.kind === 'instruments' ? pack.files.map(folderOf) : [] };
  }

  /** The words a drum pick is matched against: Desktop's `.txt` beside the file. Null for any other path. */
  words(path: unknown): string | null {
    if (!isOwnSoundPath(path) || !path.endsWith('.txt')) return null;
    for (const pack of read().packs) {
      const file = pack.kind === 'drums' && pack.files.find(f => stem(drumPath(pack, f)) === stem(path));
      if (file) return buildDrumSidecarPrompt(file.role, file.folder, file.name);
    }
    return null;
  }

  // --- The wizard ----------------------------------------------------------------------------------------------

  private async pick(): Promise<string | null> {
    const files = await pickSounds();
    if (!files) return null;
    const top = files[0].webkitRelativePath.split('/')[0] || (files.length === 1 && isZip(files[0]) ? stem(files[0].name) : 'My Samples');
    this.folder = { path: `${FOLDER}${crypto.randomUUID()}/${top}`, files };
    return this.folder.path;
  }

  private async scan(path: string, kind: unknown): Promise<{ success: boolean; result?: UserSampleScanResult; error?: string }> {
    if (!isKind(kind) || this.folder?.path !== path) return { success: false, error: 'Choose the folder again.' };
    const from = path.slice(path.lastIndexOf('/') + 1);
    const known = new Set(read().packs.filter(p => p.kind === kind).flatMap(p => p.files.map(f => f.sha)));
    const formats = new Set<string>();
    let nonWavAudio = 0, other = 0;
    const suggest = kind === 'drums' ? suggestDrumRole : suggestInstrumentCategory;
    const { learned } = read();
    const picked: PickedFile[] = [];
    const add = (file: Picked, folders: string[]): void => {
      if ([...folders, file.name].some(part => /^[._]/.test(part))) return;
      const extension = extractAudioExtension(file.name);
      if (extension === '.wav' || extension === '.flac') {
        if (folders.length || !loose) picked.push({ file, sourceFolder: folders.join('/') || '.', folderName: folders.at(-1) ?? from });
        else {
          const { role } = suggest(stem(file.name), {});
          const folderName = role ? `"${role}" by name` : 'Other names';
          picked.push({ file, sourceFolder: `./${folderName}`, folderName, role });
        }
      } else if (AUDIO_FILE_EXTENSIONS.includes(extension as never)) { nonWavAudio++; formats.add(extension.slice(1)); }
      else other++;
    };
    const { files: chosen } = this.folder;
    const loose = !chosen[0].webkitRelativePath;
    for (const file of chosen) {
      if (!loose) { add(file, file.webkitRelativePath.split('/').slice(1, -1)); continue; }
      if (!isZip(file)) { add(file, []); continue; }
      try { for (const one of await filesInZip(file)) add(one, one.path.split('/').slice(0, -1)); }
      catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    if (loose && !picked.length) {
      return { success: false, error: 'There is no WAV or FLAC file among them. Choose WAV or FLAC files, or a ZIP with them in it. MP3 and other formats have to be made into WAV or FLAC first.' };
    }
    this.folder = undefined;
    const files: ScannedFile[] = [];
    for (const one of picked) {
      const large = one.file.size > MAX_OWN_FILE_BYTES;
      const digest = large ? '' : await sha256Hex(new Uint8Array(await one.file.arrayBuffer()));
      files.push({ ...one, digest, duplicate: known.has(digest) });
    }
    const groups: ScanFolderGroup[] = [...new Set(files.map(f => f.sourceFolder))].map(sourceFolder => {
      const mine = files.filter(f => f.sourceFolder === sourceFolder);
      const suggestion = mine[0].role === undefined ? suggest(mine[0].folderName, learned[kind])
        : { role: mine[0].role, source: mine[0].role ? 'substring' as const : 'none' as const };
      return {
        sourceFolder, folderName: mine[0].folderName, suggestedRole: suggestion.role, suggestionSource: suggestion.source,
        fileCount: mine.length, totalBytes: mine.reduce((sum, f) => sum + f.file.size, 0),
        duplicateCount: mine.filter(f => f.duplicate).length, exampleFilenames: mine.slice(0, 4).map(f => f.file.name),
      };
    }).sort((a, b) => a.folderName.localeCompare(b.folderName));
    const scanId = crypto.randomUUID();
    // The wizard shows one scan at a time.
    this.scans = new Map([[scanId, { kind, from, files }]]);
    return { success: true, result: {
      scanId, kind, sourcePath: from, groups,
      validTargets: Object.keys(kind === 'drums' ? DRUM_FOLDER_TO_INSTRUMENT : INSTRUMENT_CATEGORY_TO_INSTRUMENT).sort(),
      totalImportableFiles: files.length, totalImportableBytes: files.reduce((sum, f) => sum + f.file.size, 0),
      skipped: { nonWavAudio, nonWavFormats: [...formats].sort(), other }, suggestedPackName: from,
    } };
  }

  private async commit(commit: UserSampleImportCommit): Promise<UserSampleImportResult> {
    const scan = this.scans.get(commit.scanId);
    if (!scan) return { success: false, error: 'Scan expired — please re-scan the folder and try again.' };
    const { kind } = scan;
    const roleOf = (f: ScannedFile): string => commit.folderRoles[f.sourceFolder] || UNMAPPED_ROLE;
    const mapped = scan.files.filter(f => roleOf(f) !== UNMAPPED_ROLE);
    const planned = mapped.filter(f => !(commit.skipDuplicates && f.duplicate));
    if (!planned.length) {
      return { success: false, error: mapped.length ? 'All mapped files are already imported (duplicates).' : 'Nothing to import — map at least one folder to a role.' };
    }
    const have = read().packs.reduce((sum, p) => sum + p.files.length, 0);
    if (have + planned.length > MAX_OWN_FILES) {
      return { success: false, error: `This browser keeps up to ${MAX_OWN_FILES} of your samples; you have ${have}, and this adds ${planned.length}. Skip some folders, or remove a pack in Settings.` };
    }
    const files: OwnFile[] = [];
    const left: string[] = [];
    const used = new Set<string>();
    try {
      for (const [i, one] of planned.entries()) {
        const { file, folderName } = one;
        if (file.size > MAX_OWN_FILE_BYTES) { left.push(`${file.name} (over ${MAX_OWN_FILE_BYTES / 1024 / 1024} MB)`); continue; }
        const bytes = new Uint8Array(await file.arrayBuffer());
        let wav: Uint8Array;
        try { wav = await asWav(bytes); } catch { left.push(file.name); continue; }
        const role = roleOf(one);
        const root = kind === 'drums' ? undefined
          : resolveRootNoteFromChunks(readWavChunks(bytes))?.rootMidi ?? parseRootNoteFromFilename(file.name) ?? 60;
        const sha = (await keepAudio(wav)).split('/').at(-1) ?? '';
        files.push({ sha, role, name: unique(used, role, file.name.replace(/\.flac$/iu, '.wav')), folder: one.role === undefined ? folderName : scan.from, bytes: file.size, ...(root === undefined ? {} : { root }) });
        if (i % 25 === 24) this.tell(kind, 'installing', (i + 1) / planned.length * 100, `Copying ${i + 1}/${planned.length}…`);
      }
      if (!files.length) return { success: false, error: `This browser could not read: ${left.join(', ')}.` };
      const stored = read();
      const name = commit.packName.trim() || scan.from;
      const slug = freeSlug(stored.packs.filter(p => p.kind === kind), name);
      stored.packs.push({ kind, slug, name, from: scan.from, at: new Date().toISOString(), files });
      const suggest = kind === 'drums' ? suggestDrumRole : suggestInstrumentCategory;
      for (const one of mapped.filter(f => f.role === undefined)) {
        const token = normalizeFolderToken(one.folderName);
        if (token && suggest(one.folderName, stored.learned[kind]).role !== roleOf(one)) stored.learned[kind][token] = roleOf(one);
      }
      localStorage.setItem(listKey(), JSON.stringify(stored));
      this.scans.clear();
      if (left.length) this.warn('Some samples were left out', left.join(', '));
      this.tell(kind, 'complete', 100, `Imported ${name}`);
      return {
        success: true, packId: packIdOf(kind, slug), slug, displayName: name, importedFiles: files.length,
        skippedDuplicates: mapped.length - planned.length,
      };
    } catch (error) {
      // Audio that no list names is removed later (sweepAudio).
      const full = (error instanceof DOMException && error.name === 'QuotaExceededError') || (error as { code?: unknown } | null)?.code === 'STORAGE_FULL';
      return { success: false, error: full ? 'This browser has no room left; no sample was added.' : error instanceof Error ? error.message : String(error) };
    }
  }

  private remove(packId: string): { success: boolean; error?: string } {
    const stored = read();
    const pack = stored.packs.find(p => packIdOf(p.kind, p.slug) === packId);
    if (!pack) return { success: false, error: 'That pack is no longer here.' };
    localStorage.setItem(listKey(), JSON.stringify({ ...stored, packs: stored.packs.filter(p => p !== pack) }));
    this.tell(pack.kind, 'complete', 100, `Removed ${pack.name}`);
    return { success: true };
  }

  private tell(kind: UserSampleKind, status: Progress['status'], progress: number, message: string): void {
    const packId = userSamplesChangedPackId(kind);
    for (const { packId: wanted, listener } of [...this.listeners]) {
      if (wanted === packId) listener({ packId, status, progress, message });
    }
  }
}

const packIdOf = (kind: UserSampleKind, slug: string): string => `user-${kind}-${slug}`;
const drumPath = (pack: OwnPack, f: OwnFile): string => `${ownSoundRoot(pack.kind, pack.slug)}/${f.sha}/${WEB_FOLDER[f.role] ?? f.role}/${f.name}`;

function folderOf(f: OwnFile): Folder {
  return { categoryId: f.role, subdir: f.sha, manifest: {
    schema_version: 1, instrument_id: stem(f.name), category_id: f.role, category_display: titleCase(f.role),
    prompt: buildInstrumentPrompt(f.role, f.folder, f.name), open_ended: false,
    zones: [{ sample: f.name, root_midi: f.root ?? 60, min_midi: 0, max_midi: 127 }],
  } };
}

function summary(pack: OwnPack): UserSamplePackSummary {
  return {
    packId: packIdOf(pack.kind, pack.slug), kind: pack.kind, displayName: pack.name, slug: pack.slug,
    rootPath: ownSoundRoot(pack.kind, pack.slug), createdAt: pack.at, updatedAt: pack.at, fileCount: pack.files.length,
    totalBytes: pack.files.reduce((sum, f) => sum + f.bytes, 0), sourcePath: pack.from,
  };
}

/** Two folders may hold files of one name for one role. */
function unique(used: Set<string>, role: string, name: string): string {
  let free = name;
  for (let n = 2; used.has(`${role}/${free}`.toLowerCase()); n++) free = `${stem(name)} (${n}).wav`;
  used.add(`${role}/${free}`.toLowerCase());
  return free;
}

function freeSlug(packs: OwnPack[], name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'my-samples';
  let slug = base;
  for (let n = 2; packs.some(p => p.slug === slug); n++) slug = `${base}-${n}`;
  return slug;
}
