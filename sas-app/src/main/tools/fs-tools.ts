/**
 * Filesystem tools — read, search, write files on the user's machine.
 *
 * Every operation is gated by `requireConsent()` (see
 * `src/main/services/agent-consent.ts`). The agent passes a reason
 * string; the user sees the exact path + sizes in a modal and clicks
 * Allow or Cancel. Denial returns a structured `OperationResult` with
 * `error: 'consent_denied'` so the LLM can recover without throwing.
 *
 * v1 design: no upfront capability declarations, no persistent
 * allowlist. Friction on long sessions is accepted; v2 may add
 * "always allow" if friction proves real.
 *
 * Deliberately omitted in v1: `fs_delete`. Deletion has no good undo
 * path; defer until we have a "trash, don't unlink" pattern.
 */

import { promises as fs } from 'fs';
import { retryOnBusy } from '../../shared/retry-fs';
import path from 'path';
import os from 'os';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { requireConsent } from '../services/agent-consent';

const DEFAULT_READ_MAX_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_LIST_MAX_ENTRIES = 1000;
const DEFAULT_SEARCH_MAX_RESULTS = 100;
const DEFAULT_SEARCH_MAX_DEPTH = 6;

/**
 * Resolve a user-supplied path: expand `~` to the home directory, then
 * resolve to an absolute path. Caller responsibility to consent-prompt
 * before doing anything with the result.
 */
function resolvePath(p: string): string {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  // Accept `~\` too — Windows agents/users write both separators.
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function consentDenied(action: string, resolved: string): OperationResult {
  return {
    success: false,
    action,
    message: `User denied consent for ${action}`,
    error: 'consent_denied',
    changes: { path: resolved },
    suggestion:
      'The user clicked Cancel on the consent dialog. Ask the user what they want to do instead, or try a less invasive approach.',
  };
}

// ---------------------------------------------------------------------------
// fs_list_directory
// ---------------------------------------------------------------------------

export const fs_list_directory: ToolDefinition = {
  name: 'fs_list_directory',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  cli: {
    command: 'fs list',
    examples: [
      'sas fs list --path ~/Music',
      'sas run fs_list_directory -p path=~/Documents',
    ],
  },
  description: `List the contents of a directory on the user's machine. Asks the user for consent (modal dialog) before reading anything.

WHEN TO USE: User asks "what files are in <path>?", "show me what's in my downloads", "list my samples folder". The agent has a directory it needs to see the contents of.
WHEN NOT TO USE: For a single file, use fs_read_file. To search recursively by name, use fs_search.
INPUTS: path="~/Music" (required — supports tilde expansion). depth=1 (optional integer 1-3, default 1). maxEntries=1000 (optional).
OUTPUTS: success → { changes: { resolvedPath, entries: [{name, type, size?, modified}] } }. Failure → { error: 'consent_denied' } when user cancels, or { error } + suggestion when the path can't be read.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory path. Supports ~ for home dir.' },
      depth: { type: 'number', description: 'Recursion depth (1-3). Default 1.' },
      maxEntries: { type: 'number', description: `Max entries (default ${DEFAULT_LIST_MAX_ENTRIES}).` },
    },
    required: ['path'],
  },
  async handler(params): Promise<OperationResult> {
    const rawPath = params.path as string;
    if (!rawPath || typeof rawPath !== 'string') {
      return {
        success: false,
        action: 'fs_list_directory',
        message: 'fs_list_directory requires a string path',
        error: 'missing_path',
      };
    }
    const depth = clampInt(params.depth, 1, 3, 1);
    const maxEntries = clampInt(params.maxEntries, 1, 10000, DEFAULT_LIST_MAX_ENTRIES);
    const resolved = resolvePath(rawPath);

    const { approved } = await requireConsent({
      action: 'Read directory',
      reason: 'The chat-plugin agent wants to list the contents of a directory on your machine.',
      details: { path: resolved, depth, maxEntries },
    });
    if (!approved) return consentDenied('fs_list_directory', resolved);

    try {
      const entries = await listDirectory(resolved, depth, maxEntries);
      return {
        success: true,
        action: 'fs_list_directory',
        message: `Listed ${entries.length} entries in ${resolved}`,
        changes: { resolvedPath: resolved, entries, truncated: entries.length >= maxEntries },
      };
    } catch (err) {
      return {
        success: false,
        action: 'fs_list_directory',
        message: `Failed to list ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
        suggestion:
          'Check the path exists, is a directory, and the app has permission to read it.',
      };
    }
  },
};

interface FsEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size?: number;
  modifiedMs?: number;
}

async function listDirectory(rootPath: string, depth: number, maxEntries: number): Promise<FsEntry[]> {
  const out: FsEntry[] = [];

  async function walk(current: string, depthLeft: number, prefix: string): Promise<void> {
    if (out.length >= maxEntries) return;
    let dirents;
    try {
      dirents = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (out.length >= maxEntries) return;
      const childPath = path.join(current, d.name);
      const displayName = prefix ? `${prefix}/${d.name}` : d.name;
      const type: FsEntry['type'] = d.isDirectory()
        ? 'directory'
        : d.isFile()
          ? 'file'
          : d.isSymbolicLink()
            ? 'symlink'
            : 'other';
      let size: number | undefined;
      let modifiedMs: number | undefined;
      if (type === 'file') {
        try {
          const st = await fs.stat(childPath);
          size = st.size;
          modifiedMs = st.mtimeMs;
        } catch {
          /* ignore */
        }
      }
      out.push({ name: displayName, type, size, modifiedMs });
      if (type === 'directory' && depthLeft > 1) {
        await walk(childPath, depthLeft - 1, displayName);
      }
    }
  }

  await walk(rootPath, depth, '');
  return out;
}

// ---------------------------------------------------------------------------
// fs_read_file
// ---------------------------------------------------------------------------

export const fs_read_file: ToolDefinition = {
  name: 'fs_read_file',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  cli: {
    command: 'fs read',
    examples: [
      'sas fs read --path ~/Desktop/notes.md',
      'sas run fs_read_file -p path=~/Documents/setlist.txt',
    ],
  },
  description: `Read the contents of a text file on the user's machine. Asks the user for consent before reading.

WHEN TO USE: User asks the agent to read a file ("look at my notes", "what's in my setlist?"). For binary files, prefer a tool that processes them directly (e.g. process_audio for WAV).
WHEN NOT TO USE: For listing a directory, use fs_list_directory. To search by name, use fs_search. Files larger than maxBytes are rejected — the user should chunk or pass a smaller cap.
INPUTS: path="~/Desktop/notes.md" (required — supports tilde). maxBytes=1048576 (optional, default 1 MB).
OUTPUTS: success → { changes: { resolvedPath, size, content, truncated } }. Failure → { error: 'consent_denied' } when user cancels, { error: 'too_large' } when file exceeds maxBytes.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path. Supports ~ for home dir.' },
      maxBytes: { type: 'number', description: `Max bytes to read (default ${DEFAULT_READ_MAX_BYTES}).` },
    },
    required: ['path'],
  },
  async handler(params): Promise<OperationResult> {
    const rawPath = params.path as string;
    if (!rawPath || typeof rawPath !== 'string') {
      return {
        success: false,
        action: 'fs_read_file',
        message: 'fs_read_file requires a string path',
        error: 'missing_path',
      };
    }
    const maxBytes = clampInt(params.maxBytes, 1, 100 * 1024 * 1024, DEFAULT_READ_MAX_BYTES);
    const resolved = resolvePath(rawPath);

    let size: number | undefined;
    try {
      const st = await fs.stat(resolved);
      size = st.size;
      if (!st.isFile()) {
        return {
          success: false,
          action: 'fs_read_file',
          message: `${resolved} is not a regular file`,
          error: 'not_a_file',
        };
      }
    } catch (err) {
      return {
        success: false,
        action: 'fs_read_file',
        message: `Cannot stat ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
        suggestion: 'Check the path exists and the app has permission to read it.',
      };
    }

    if (size !== undefined && size > maxBytes) {
      return {
        success: false,
        action: 'fs_read_file',
        message: `File ${resolved} is ${size} bytes, exceeds maxBytes ${maxBytes}`,
        error: 'too_large',
        changes: { resolvedPath: resolved, size },
        suggestion:
          'Pass a larger maxBytes, or use a tool that streams (e.g. process_audio for audio files).',
      };
    }

    const { approved } = await requireConsent({
      action: 'Read file',
      reason: 'The chat-plugin agent wants to read the contents of a file on your machine.',
      details: { path: resolved, size },
    });
    if (!approved) return consentDenied('fs_read_file', resolved);

    try {
      const content = await fs.readFile(resolved, 'utf-8');
      return {
        success: true,
        action: 'fs_read_file',
        message: `Read ${size ?? content.length} bytes from ${resolved}`,
        changes: { resolvedPath: resolved, size: size ?? content.length, content },
      };
    } catch (err) {
      return {
        success: false,
        action: 'fs_read_file',
        message: `Failed to read ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fs_search
// ---------------------------------------------------------------------------

export const fs_search: ToolDefinition = {
  name: 'fs_search',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  cli: {
    command: 'fs search',
    examples: [
      'sas fs search --root-path ~/Music --name-pattern "*.wav"',
      'sas run fs_search -p rootPath=~/Documents -p namePattern=todo',
    ],
  },
  description: `Recursively search a directory for files matching a name pattern. Asks for consent on the root path.

WHEN TO USE: User asks "find all my .wav files in Music", "where did I put my setlist?", "show me every TODO file". Pattern is matched against filename (not full path); supports * and ? globs.
WHEN NOT TO USE: For one specific known file, use fs_list_directory or fs_read_file. Don't use against /  (the consent dialog accepts it but the search will take a long time).
INPUTS: rootPath="~/Music" (required), namePattern="*.wav" or "todo" (required — case-insensitive substring or simple glob). extensions=["wav","aif"] (optional — restrict to extensions). maxResults=100 (optional, default 100).
OUTPUTS: success → { changes: { resolvedRoot, matches: [{path, size, modifiedMs}], truncated } }. Failure → { error: 'consent_denied' } when user cancels.`,
  inputSchema: {
    type: 'object',
    properties: {
      rootPath: { type: 'string', description: 'Directory to search. Supports ~ for home dir.' },
      namePattern: { type: 'string', description: 'Name pattern. Supports * and ? globs, falls back to case-insensitive substring.' },
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional extension allowlist (e.g. ["wav","mp3"]).',
      },
      maxResults: { type: 'number', description: `Max matches (default ${DEFAULT_SEARCH_MAX_RESULTS}).` },
    },
    required: ['rootPath', 'namePattern'],
  },
  async handler(params): Promise<OperationResult> {
    const rawRoot = params.rootPath as string;
    const namePattern = params.namePattern as string;
    if (!rawRoot || typeof rawRoot !== 'string') {
      return { success: false, action: 'fs_search', message: 'rootPath required', error: 'missing_rootPath' };
    }
    if (!namePattern || typeof namePattern !== 'string') {
      return { success: false, action: 'fs_search', message: 'namePattern required', error: 'missing_namePattern' };
    }
    const extensions = Array.isArray(params.extensions)
      ? (params.extensions as unknown[]).filter((x): x is string => typeof x === 'string').map((s) => s.toLowerCase().replace(/^\./, ''))
      : undefined;
    const maxResults = clampInt(params.maxResults, 1, 10000, DEFAULT_SEARCH_MAX_RESULTS);
    const resolvedRoot = resolvePath(rawRoot);

    const { approved } = await requireConsent({
      action: 'Search directory',
      reason: 'The chat-plugin agent wants to search a directory tree for files matching a pattern.',
      details: { rootPath: resolvedRoot, namePattern, extensions, maxResults },
    });
    if (!approved) return consentDenied('fs_search', resolvedRoot);

    const matcher = buildNameMatcher(namePattern);
    const matches: Array<{ path: string; size: number; modifiedMs: number }> = [];

    async function walk(current: string, depthLeft: number): Promise<void> {
      if (matches.length >= maxResults || depthLeft <= 0) return;
      let dirents;
      try {
        dirents = await fs.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (matches.length >= maxResults) return;
        const childPath = path.join(current, d.name);
        if (d.isDirectory()) {
          await walk(childPath, depthLeft - 1);
        } else if (d.isFile()) {
          if (extensions) {
            const ext = path.extname(d.name).slice(1).toLowerCase();
            if (!extensions.includes(ext)) continue;
          }
          if (!matcher(d.name)) continue;
          try {
            const st = await fs.stat(childPath);
            matches.push({ path: childPath, size: st.size, modifiedMs: st.mtimeMs });
          } catch {
            /* skip unreadable entry */
          }
        }
      }
    }

    try {
      await walk(resolvedRoot, DEFAULT_SEARCH_MAX_DEPTH);
      return {
        success: true,
        action: 'fs_search',
        message: `Found ${matches.length} match${matches.length === 1 ? '' : 'es'} under ${resolvedRoot}`,
        changes: {
          resolvedRoot,
          matches,
          truncated: matches.length >= maxResults,
        },
      };
    } catch (err) {
      return {
        success: false,
        action: 'fs_search',
        message: `Search failed under ${resolvedRoot}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

function buildNameMatcher(pattern: string): (name: string) => boolean {
  // Simple glob: * → .*, ? → ., else substring (case-insensitive).
  if (pattern.includes('*') || pattern.includes('?')) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp(`^${escaped}$`, 'i');
    return (name: string) => re.test(name);
  }
  const needle = pattern.toLowerCase();
  return (name: string) => name.toLowerCase().includes(needle);
}

// ---------------------------------------------------------------------------
// fs_write_file
// ---------------------------------------------------------------------------

export const fs_write_file: ToolDefinition = {
  name: 'fs_write_file',
  // S-392: a file write outside the project is the 'destructive' class (D-185); the modal below is unchanged.
  consentClass: 'destructive',
  cli: {
    command: 'fs write',
    examples: [
      'sas fs write --path ~/Desktop/todo.md --content "..."',
      'sas run fs_write_file -p path=~/notes.txt -p content=hello',
    ],
  },
  description: `Write text content to a file on the user's machine. Asks for consent; the dialog shows the full path, byte count, and (if the file exists) "WILL OVERWRITE" warning. Atomic write — produces .tmp sibling then renames.

WHEN TO USE: User asks the agent to create or update a file ("make me a todo file at X", "save these notes to Y", "append this to my setlist"). For audio output, use export_audio. For binary writes, this tool is text-only.
WHEN NOT TO USE: To delete a file (no fs_delete in v1 by design). For very large content (>10 MB), pass smaller chunks or use a different tool. The user must be present to click Allow.
INPUTS: path="~/Desktop/todo.md" (required — supports tilde). content="..." (required string). mode="overwrite" or "append" (optional, default "overwrite").
OUTPUTS: success → { changes: { resolvedPath, bytesWritten, mode, replacedSize? } }. Failure → { error: 'consent_denied' } when user cancels.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Destination file path. Supports ~ for home dir.' },
      content: { type: 'string', description: 'Text content to write.' },
      mode: { type: 'string', enum: ['overwrite', 'append'], description: 'Default "overwrite".' },
    },
    required: ['path', 'content'],
  },
  async handler(params): Promise<OperationResult> {
    const rawPath = params.path as string;
    const content = params.content;
    const mode = (params.mode as string) ?? 'overwrite';
    if (!rawPath || typeof rawPath !== 'string') {
      return { success: false, action: 'fs_write_file', message: 'path required', error: 'missing_path' };
    }
    if (typeof content !== 'string') {
      return {
        success: false,
        action: 'fs_write_file',
        message: 'content must be a string',
        error: 'invalid_content',
        suggestion: 'Pass content as a string. For binary writes use a different tool.',
      };
    }
    if (mode !== 'overwrite' && mode !== 'append') {
      return {
        success: false,
        action: 'fs_write_file',
        message: `mode must be "overwrite" or "append", got "${mode}"`,
        error: 'invalid_mode',
      };
    }
    const resolved = resolvePath(rawPath);
    const bytesWritten = Buffer.byteLength(content, 'utf-8');

    let replacedSize: number | undefined;
    let exists = false;
    try {
      const st = await fs.stat(resolved);
      if (st.isFile()) {
        exists = true;
        replacedSize = st.size;
      } else {
        return {
          success: false,
          action: 'fs_write_file',
          message: `${resolved} exists and is not a regular file`,
          error: 'not_a_file',
        };
      }
    } catch {
      /* doesn't exist — fine, we'll create it */
    }

    const isOverwrite = mode === 'overwrite' && exists;
    const { approved } = await requireConsent({
      consentClass: 'destructive',
      action: isOverwrite ? 'Overwrite file' : mode === 'append' && exists ? 'Append to file' : 'Write new file',
      reason:
        isOverwrite
          ? 'The chat-plugin agent wants to OVERWRITE an existing file on your machine. The current contents will be lost.'
          : mode === 'append' && exists
            ? 'The chat-plugin agent wants to append to an existing file on your machine.'
            : 'The chat-plugin agent wants to create a new file on your machine.',
      details: {
        path: resolved,
        bytesWritten,
        mode,
        ...(exists ? { existingSize: replacedSize } : {}),
      },
      destructive: true,
    });
    if (!approved) return consentDenied('fs_write_file', resolved);
    // S-487 (re-read N4): re-checked after the consent wait: a core project may have opened while the dialog was up.
    {
      const { corePackageWriteRefusal } = await import('../services/core-package-guard');
      const inside = corePackageWriteRefusal('fs_write_file', params);
      if (inside) return inside;
    }

    try {
      // Ensure parent dir exists for the new-file case.
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      if (mode === 'append') {
        await fs.appendFile(resolved, content, 'utf-8');
      } else {
        // Atomic: write to .tmp sibling, rename. Survives partial writes.
        const tmpPath = `${resolved}.sas-tmp-${process.pid}-${Date.now()}`;
        await fs.writeFile(tmpPath, content, 'utf-8');
        await retryOnBusy(() => fs.rename(tmpPath, resolved));
      }
      return {
        success: true,
        action: 'fs_write_file',
        message: `Wrote ${bytesWritten} bytes to ${resolved}${exists ? ' (replaced existing)' : ''}`,
        changes: {
          resolvedPath: resolved,
          bytesWritten,
          mode,
          ...(replacedSize !== undefined ? { replacedSize } : {}),
        },
      };
    } catch (err) {
      return {
        success: false,
        action: 'fs_write_file',
        message: `Failed to write ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
        suggestion: 'Check parent directory permissions and disk space.',
      };
    }
  },
};

// ---------------------------------------------------------------------------
// Helpers + exports
// ---------------------------------------------------------------------------

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

export const fsTools: ToolDefinition[] = [
  fs_list_directory,
  fs_read_file,
  fs_search,
  fs_write_file,
];
