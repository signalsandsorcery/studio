/**
 * Sample-scan tools — MIR-driven directory scanning and selective bulk import.
 *
 *   - scan_audio_directory     — analyze every audio file under a path; return
 *                                BPM (and optionally key) per file. No imports.
 *   - import_samples_by_criteria — same scan, plus filter by BPM/key/category,
 *                                  plus import matches into the sample library.
 *
 * Both compose existing primitives:
 *   - sas-audio-tool analyze / detect-key (via audio-feature-service.ts and
 *     a small inline detectKey spawn)
 *   - SampleIngestionService.importSingleFile for the import path
 *   - workflow-progress-bus for per-file `workflow_progress` events surfaced
 *     inside the chat panel under the owning ⚡ row
 *
 * Filesystem reads are gated by `requireConsent()` — one approval per tool
 * call covers the whole scan, matching the policy in fs-tools.ts.
 */

import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';

import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import type { WorkflowProgressItem } from '@signalsandsorcery/chat-plugin';

import { requireProjectAsync } from './lib/prerequisites';
import { requireConsent } from '../services/agent-consent';
import { mkRemediation } from '../services/next-steps-engine';
import { extractAudioFeatures } from '../services/audio-feature-service';
import { AudioToolInstallerService } from '../services/audio-tool-installer';
import { getSampleIngestionService } from '../services/sample-ingestion-service';
import { emitWorkflowProgress } from '../services/workflow-progress-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

const DEFAULT_EXTENSIONS = ['.wav', '.mp3', '.aiff', '.aif', '.flac', '.ogg'];
const DEFAULT_MAX_FILES = 500;
const HARD_MAX_FILES = 5000;
const DEFAULT_BPM_TOLERANCE = 2;

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function resolveTilde(p: string): string {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function normalizeExtensions(input: unknown): string[] {
  if (!Array.isArray(input)) return DEFAULT_EXTENSIONS;
  const exts = input
    .filter((e): e is string => typeof e === 'string' && e.length > 0)
    .map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`));
  return exts.length > 0 ? exts : DEFAULT_EXTENSIONS;
}

function clampInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = typeof value === 'number' ? Math.floor(value) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Recursive walk capped at `maxFiles` total matches. Skips hidden
 * directories (dotfiles). Permission-denied subtrees are logged and
 * skipped — they don't abort the walk.
 */
export async function walkAudioFiles(
  rootPath: string,
  extensions: string[],
  maxFiles: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const lowered = new Set(extensions);
  const out: string[] = [];

  async function visit(dir: string): Promise<void> {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await visit(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (lowered.has(ext)) out.push(full);
      }
    }
  }

  await visit(rootPath);
  return { files: out, truncated: out.length >= maxFiles };
}

/**
 * Spawn `sas-audio-tool detect-key` and parse its JSON output. Inline because
 * the call shape mirrors extractAudioFeatures exactly; if more callers appear
 * we'll promote this to its own service entry.
 */
interface DetectKeyResult {
  success: boolean;
  key?: string;
  mode?: 'major' | 'minor';
  keyLabel?: string;
  confidence?: number;
  error?: string;
}
async function detectKey(inputPath: string, timeoutMs = 30000): Promise<DetectKeyResult> {
  return new Promise((resolve) => {
    const binary = AudioToolInstallerService.getBinaryPath();
    if (!fsSync.existsSync(binary)) {
      resolve({ success: false, error: 'Audio tool binary not found' });
      return;
    }
    if (!fsSync.existsSync(inputPath)) {
      resolve({ success: false, error: `Input file not found: ${inputPath}` });
      return;
    }
    const cleanEnv = { ...process.env };
    delete cleanEnv.PYTHONPATH;
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.PYTHONDONTWRITEBYTECODE;
    const proc = spawn(binary, ['detect-key', '--input', inputPath], {
      timeout: timeoutMs,
      env: cleanEnv,
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on('close', (code: number | null) => {
      if (code !== 0) {
        resolve({ success: false, error: stderr.trim() || `exit code ${code}` });
        return;
      }
      try {
        const lines = stdout.trim().split('\n');
        const json: unknown = JSON.parse(lines[lines.length - 1]);
        if (
          typeof json === 'object' &&
          json !== null &&
          'success' in json &&
          (json as { success: unknown }).success === true
        ) {
          const o = json as Record<string, unknown>;
          resolve({
            success: true,
            key: typeof o.key === 'string' ? o.key : undefined,
            mode:
              o.mode === 'major' || o.mode === 'minor' ? (o.mode as 'major' | 'minor') : undefined,
            keyLabel: typeof o.key_label === 'string' ? o.key_label : undefined,
            confidence: typeof o.confidence === 'number' ? o.confidence : undefined,
          });
        } else {
          resolve({ success: false, error: 'Unexpected detect-key response' });
        }
      } catch (err) {
        resolve({
          success: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    proc.on('error', (err) => {
      resolve({ success: false, error: err.message });
    });
  });
}

export interface ScanFileResult {
  path: string;
  bpm: number | null;
  durationSeconds: number | null;
  sampleRate: number | null;
  key: string | null;
  keyMode: 'major' | 'minor' | null;
  keyConfidence: number | null;
  error: string | null;
}

export interface ScanCriteria {
  bpm?: number;
  bpmTolerance?: number;
  keyTonic?: string;
  keyMode?: 'major' | 'minor';
}

function matchesCriteria(file: ScanFileResult, crit: ScanCriteria): boolean {
  if (file.error || file.bpm === null) return false;
  if (typeof crit.bpm === 'number') {
    const tol = crit.bpmTolerance ?? DEFAULT_BPM_TOLERANCE;
    if (Math.abs(file.bpm - crit.bpm) > tol) return false;
  }
  if (crit.keyTonic) {
    if (!file.key) return false;
    if (file.key.toUpperCase() !== crit.keyTonic.toUpperCase()) return false;
  }
  if (crit.keyMode) {
    if (file.keyMode !== crit.keyMode) return false;
  }
  return true;
}

// -----------------------------------------------------------------------------
// scan_audio_directory
// -----------------------------------------------------------------------------

export const scan_audio_directory: ToolDefinition = {
  name: 'scan_audio_directory',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  deferLoading: true,
  cli: {
    command: 'samples scan',
    examples: [
      'sas run scan_audio_directory -p rootPath=~/Music',
      'sas run scan_audio_directory --json-body \'{"rootPath":"~/Music","includeKey":true,"maxFiles":200}\'',
    ],
  },
  description: `Scan a directory for audio files and report BPM (and optionally key) per file. Read-only — does not import or modify anything. Asks the user for one consent before reading the filesystem.

WHEN TO USE: User asks "what 120bpm loops do I have in ~/Music?", "show me the tempos in this folder", or before calling import_samples_by_criteria when they want to preview matches first.
WHEN NOT TO USE: To actually copy matches into the library, use import_samples_by_criteria. To list a directory's structure without analyzing audio, use fs_list_directory. To import a known list of paths, use import_samples.
INPUTS: rootPath="~/Music" (required, supports ~). extensions=[".wav",".mp3"] (optional, default ${DEFAULT_EXTENSIONS.join(',')}). maxFiles=${DEFAULT_MAX_FILES} (optional, hard cap ${HARD_MAX_FILES}). includeKey=false (optional, adds ~150ms per file for Krumhansl key detection).
OUTPUTS: success → { changes: { resolvedPath, scanned, truncated, files: [{path, bpm, durationSeconds, sampleRate, key?, keyMode?}] } }. Failure → { error: 'consent_denied' | 'no_project_bound' | ... } + suggestion.`,
  inputSchema: {
    type: 'object',
    properties: {
      rootPath: {
        type: 'string',
        description: 'Directory to scan. Supports ~ for home dir.',
      },
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description: `Audio extensions to match. Default: ${DEFAULT_EXTENSIONS.join(', ')}.`,
      },
      maxFiles: {
        type: 'number',
        description: `Max files to analyze (1-${HARD_MAX_FILES}). Default ${DEFAULT_MAX_FILES}.`,
      },
      includeKey: {
        type: 'boolean',
        description: 'Run Krumhansl key detection too (slower). Default false.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this scan depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['rootPath'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('scan_audio_directory');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const rawPath = params.rootPath;
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      return {
        success: false,
        action: 'scan_audio_directory',
        message: 'scan_audio_directory requires a string rootPath',
        error: 'missing_rootPath',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Pass rootPath="~/Music" (or any absolute path).',
        }),
        suggestion: 'Pass rootPath="~/Music" (or any absolute path).',
      };
    }
    const resolved = resolveTilde(rawPath);
    const extensions = normalizeExtensions(params.extensions);
    const maxFiles = clampInt(params.maxFiles, 1, HARD_MAX_FILES, DEFAULT_MAX_FILES);
    const includeKey = params.includeKey === true;

    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch (err) {
      return {
        success: false,
        action: 'scan_audio_directory',
        message: `Cannot read ${resolved}`,
        error: err instanceof Error ? err.message : 'stat_failed',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Check the path exists and is readable. Try fs_list_directory to verify.',
        }),
        suggestion: 'Check the path exists and is readable. Try fs_list_directory to verify.',
      };
    }
    if (!stat.isDirectory()) {
      return {
        success: false,
        action: 'scan_audio_directory',
        message: `${resolved} is not a directory`,
        error: 'not_a_directory',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Pass a directory path. For a single file, use process_audio or import_samples.',
        }),
        suggestion: 'Pass a directory path. For a single file, use process_audio or import_samples.',
      };
    }

    const { approved } = await requireConsent({
      action: 'Scan directory',
      reason: `The chat-plugin agent wants to scan ${resolved} and analyze every audio file's BPM${
        includeKey ? ' and key' : ''
      }.`,
      details: { path: resolved, extensions, maxFiles, includeKey },
    });
    if (!approved) {
      return {
        success: false,
        action: 'scan_audio_directory',
        message: 'User denied consent for scan_audio_directory',
        error: 'consent_denied',
        changes: { path: resolved },
        suggestion:
          'The user clicked Cancel on the consent dialog. Ask what they want to do instead.',
      };
    }

    // (Async) — every-file BPM (and optionally key) analysis can take a while.
    // Wrap so the agent gets a jobId immediately and can wait_for_job.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'scan_audio_directory',
        metadata: { projectId: project?.id, resolvedPath: resolved, includeKey, maxFiles },
        etaSeconds: { min: 5, max: 120 },
        blockingDownstream: [],
        resultLabel: 'directory scan',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(5, `Walking ${resolved}…`);
        const { files: audioFiles, truncated } = await walkAudioFiles(
          resolved,
          extensions,
          maxFiles,
        );

        if (audioFiles.length === 0) {
          return {
            ok: true,
            data: {
              success: true,
              action: 'scan_audio_directory',
              message: `No audio files found under ${resolved} (extensions: ${extensions.join(', ')})`,
              changes: { resolvedPath: resolved, scanned: 0, truncated: false, files: [] },
            },
          };
        }

        const workflowId = `scan_audio_directory:${randomUUID()}`;
        const items: WorkflowProgressItem[] = audioFiles.map((p) => ({
          name: path.basename(p),
          status: 'planned',
        }));
        emitWorkflowProgress({
          workflowId,
          label: `Scanning ${audioFiles.length} audio file${audioFiles.length === 1 ? '' : 's'}`,
          items,
        });

        const results: ScanFileResult[] = [];
        for (let i = 0; i < audioFiles.length; i++) {
          const filePath = audioFiles[i];
          items[i] = { ...items[i], status: 'running' };
          emitWorkflowProgress({ workflowId, items });
          reportProgress(
            Math.round(10 + ((i + 1) / audioFiles.length) * 85),
            `Analyzing ${i + 1}/${audioFiles.length}: ${path.basename(filePath)}`,
          );

          const analysis = await extractAudioFeatures(filePath);
          let bpm: number | null = null;
          let durationSeconds: number | null = null;
          let sampleRate: number | null = null;
          let errorMsg: string | null = null;
          if (analysis.success && analysis.features) {
            bpm = analysis.features.bpm;
            durationSeconds = analysis.features.durationSeconds;
            sampleRate = analysis.features.sampleRate;
          } else {
            errorMsg = analysis.error ?? 'analyze failed';
          }

          let key: string | null = null;
          let keyMode: 'major' | 'minor' | null = null;
          let keyConfidence: number | null = null;
          if (includeKey && bpm !== null) {
            const k = await detectKey(filePath);
            if (k.success) {
              key = k.key ?? null;
              keyMode = k.mode ?? null;
              keyConfidence = k.confidence ?? null;
            }
          }

          const fileResult: ScanFileResult = {
            path: filePath,
            bpm,
            durationSeconds,
            sampleRate,
            key,
            keyMode,
            keyConfidence,
            error: errorMsg,
          };
          results.push(fileResult);

          const status: WorkflowProgressItem['status'] = errorMsg ? 'failed' : 'completed';
          const summary =
            errorMsg !== null
              ? `${path.basename(filePath)} — ${errorMsg}`
              : `${path.basename(filePath)} — ${bpm?.toFixed(1) ?? '?'} bpm${
                  key ? `, ${key} ${keyMode ?? ''}`.trim() : ''
                }`;
          items[i] = {
            name: summary,
            status,
            error: errorMsg ?? undefined,
          };
          emitWorkflowProgress({ workflowId, items });
        }

        const succeeded = results.filter((r) => r.error === null).length;
        return {
          ok: true,
          data: {
            success: true,
            action: 'scan_audio_directory',
            message: `Scanned ${results.length} file${results.length === 1 ? '' : 's'} (${succeeded} analyzed)${
              truncated ? `, stopped at maxFiles=${maxFiles}` : ''
            }`,
            changes: {
              resolvedPath: resolved,
              scanned: results.length,
              truncated,
              files: results.map((r) => ({
                path: r.path,
                bpm: r.bpm,
                durationSeconds: r.durationSeconds,
                sampleRate: r.sampleRate,
                ...(r.key ? { key: r.key, keyMode: r.keyMode, keyConfidence: r.keyConfidence } : {}),
                ...(r.error ? { error: r.error } : {}),
              })),
            },
            ...(truncated
              ? {
                  suggestion: `Hit the maxFiles cap. Narrow rootPath, raise maxFiles (max ${HARD_MAX_FILES}), or use import_samples_by_criteria with stricter filters.`,
                }
              : {}),
          },
        };
      },
    );
  },
};

// -----------------------------------------------------------------------------
// import_samples_by_criteria
// -----------------------------------------------------------------------------

/** What a validated, consented import_samples_by_criteria call scans (shared by the legacy and the core handler). */
export interface CriteriaImportPlan {
  resolved: string;
  criteria: ScanCriteria;
  extensions: string[];
  maxFiles: number;
  needKey: boolean;
  dependsOn?: string[];
}

/**
 * J6 (S-871): the input checks and the one consent of import_samples_by_criteria, for both engines. `destination` only
 * changes the consent's words: the legacy import copies into the sample library, the core one imports into the open
 * project (D-488).
 */
export async function prepareCriteriaImport(
  action: string,
  params: Record<string, unknown>,
  destination: 'library' | 'project',
): Promise<{ ok: true; plan: CriteriaImportPlan } | { ok: false; result: OperationResult }> {
  const rawPath = params.rootPath;
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return {
      ok: false,
      result: {
        success: false,
        action,
        message: `${action} requires a string rootPath`,
        error: 'missing_rootPath',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Pass rootPath="~/Music" (or any absolute path).',
        }),
        suggestion: 'Pass rootPath="~/Music" (or any absolute path).',
      },
    };
  }

  const criteria: ScanCriteria = {};
  if (typeof params.bpm === 'number') criteria.bpm = params.bpm;
  if (typeof params.bpmTolerance === 'number') criteria.bpmTolerance = params.bpmTolerance;
  if (typeof params.keyTonic === 'string') criteria.keyTonic = params.keyTonic;
  if (params.keyMode === 'major' || params.keyMode === 'minor') criteria.keyMode = params.keyMode;

  // At least one criterion is required — otherwise the user should call
  // import_samples directly. Surface this as a typed unsupported_value
  // instead of silently importing everything.
  if (
    criteria.bpm === undefined &&
    criteria.keyTonic === undefined &&
    criteria.keyMode === undefined
  ) {
    return {
      ok: false,
      result: {
        success: false,
        action,
        message: `${action} requires at least one of bpm, keyTonic, or keyMode`,
        error: 'missing_criteria',
        remediation: mkRemediation('unsupported_value', {
          fix: 'To import everything in a directory, use import_samples({paths:["..."]}) instead. To filter, set bpm=120 or keyTonic="C" etc.',
        }),
        suggestion:
          'To import everything in a directory, use import_samples({paths:["..."]}) instead. To filter, set bpm=120 or keyTonic="C" etc.',
      },
    };
  }

  const resolved = resolveTilde(rawPath);
  const extensions = normalizeExtensions(params.extensions);
  const maxFiles = clampInt(params.maxFiles, 1, HARD_MAX_FILES, DEFAULT_MAX_FILES);
  const needKey = criteria.keyTonic !== undefined || criteria.keyMode !== undefined;

  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch (err) {
    return {
      ok: false,
      result: {
        success: false,
        action,
        message: `Cannot read ${resolved}`,
        error: err instanceof Error ? err.message : 'stat_failed',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Check the path exists and is readable.',
        }),
        suggestion: 'Check the path exists and is readable.',
      },
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      result: {
        success: false,
        action,
        message: `${resolved} is not a directory`,
        error: 'not_a_directory',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Pass a directory path.',
        }),
        suggestion: 'Pass a directory path.',
      },
    };
  }

  const { approved } = await requireConsent({
    action: 'Scan and import samples',
    reason: `The chat-plugin agent wants to scan ${resolved}, analyze BPM${
      needKey ? ' and key' : ''
    }, and import files matching the filters into ${destination === 'project' ? 'this project' : 'your sample library'}.`,
    details: { path: resolved, criteria, extensions, maxFiles },
  });
  if (!approved) {
    return {
      ok: false,
      result: {
        success: false,
        action,
        message: `User denied consent for ${action}`,
        error: 'consent_denied',
        changes: { path: resolved },
        suggestion: 'Try a narrower path, or use scan_audio_directory first to preview matches.',
      },
    };
  }

  const depsRaw = params.dependsOn;
  const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
    ? (depsRaw as string[])
    : undefined;
  return { ok: true, plan: { resolved, criteria, extensions, maxFiles, needKey, ...(dependsOn ? { dependsOn } : {}) } };
}

/** J6 (S-871): one file's tempo (and key, when the criteria name one) from the bundled audio tool, and the verdict. */
export async function analyseForCriteria(
  filePath: string,
  criteria: ScanCriteria,
  needKey: boolean,
): Promise<{ ok: true; file: ScanFileResult; match: boolean } | { ok: false; error: string }> {
  const analysis = await extractAudioFeatures(filePath);
  if (!analysis.success || !analysis.features) return { ok: false, error: analysis.error ?? 'analyze failed' };
  const file: ScanFileResult = {
    path: filePath,
    bpm: analysis.features.bpm,
    durationSeconds: analysis.features.durationSeconds,
    sampleRate: analysis.features.sampleRate,
    key: null,
    keyMode: null,
    keyConfidence: null,
    error: null,
  };
  if (needKey) {
    const k = await detectKey(filePath);
    if (k.success) {
      file.key = k.key ?? null;
      file.keyMode = k.mode ?? null;
      file.keyConfidence = k.confidence ?? null;
    }
  }
  return { ok: true, file, match: matchesCriteria(file, criteria) };
}

export const import_samples_by_criteria: ToolDefinition = {
  name: 'import_samples_by_criteria',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  deferLoading: true,
  cli: {
    command: 'samples import-by-criteria',
    examples: [
      'sas run import_samples_by_criteria --json-body \'{"rootPath":"~/Music","bpm":120,"bpmTolerance":2}\'',
      'sas run import_samples_by_criteria --json-body \'{"rootPath":"~/loops","keyTonic":"A","keyMode":"minor"}\'',
    ],
  },
  description: `Scan a directory, filter audio files by BPM and/or key, and import the matches into the sample library. Files are copied into ~/sas-app/samples/<category>/ (same as import_samples). Asks the user for one consent before reading the filesystem.
On a project made with the new engine the matches are imported INTO THE PROJECT instead (as import_samples does there), never into the sample library: sampleIds are project sample ids (core-sample:...), a file the project already holds is counted in skipped and keeps its id; place one with add_sample_track sampleId=<id>.

WHEN TO USE: User asks "find all 120bpm loops in ~/Music and import them", "import every C minor sample from this folder", or any selective bulk-import. Uses bundled sas-audio-tool for BPM (and optionally key) detection — no external dependencies.
WHEN NOT TO USE: To import an explicit list of files / a whole directory without filtering, use import_samples. To preview matches without committing to import, use scan_audio_directory first.
INPUTS: rootPath="~/Music" (required, supports ~). bpm=120 (optional). bpmTolerance=2 (optional, default 2 bpm). keyTonic="A" (optional, single letter A-G with optional # or b). keyMode="minor" (optional, "major" or "minor"). extensions, maxFiles same as scan_audio_directory.
OUTPUTS: success → { changes: { resolvedPath, scanned, matched, imported, skipped, failed: [{file, error}], sampleIds }, events: ['sample:imported'] }. Failure → typed remediation.`,
  inputSchema: {
    type: 'object',
    properties: {
      rootPath: { type: 'string', description: 'Directory to scan. Supports ~ for home dir.' },
      bpm: { type: 'number', description: 'Target BPM. Matches files within bpmTolerance.' },
      bpmTolerance: {
        type: 'number',
        description: `BPM tolerance (default ${DEFAULT_BPM_TOLERANCE}). Ignored if bpm is not set.`,
      },
      keyTonic: { type: 'string', description: 'Target key tonic, e.g. "C" or "F#".' },
      keyMode: {
        type: 'string',
        enum: ['major', 'minor'],
        description: 'Target mode. If omitted, both modes match the tonic.',
      },
      extensions: { type: 'array', items: { type: 'string' } },
      maxFiles: { type: 'number' },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this import depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['rootPath'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('import_samples_by_criteria');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const prepared = await prepareCriteriaImport('import_samples_by_criteria', params, 'library');
    if (!prepared.ok) return prepared.result;
    const { resolved, criteria, extensions, maxFiles, needKey, dependsOn } = prepared.plan;

    // (Async) — every-file BPM (+ optional key) analysis + per-match import
    // can take a while on a big directory. Wrap so the agent gets a jobId
    // immediately and can wait_for_job.
    const project = projectBindingService.getCurrentProject();

    return startAsyncJob(
      {
        toolName: 'import_samples_by_criteria',
        metadata: { projectId: project?.id, resolvedPath: resolved, criteria, maxFiles },
        etaSeconds: { min: 5, max: 300 },
        blockingDownstream: [],
        resultLabel: 'sample import',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(5, `Walking ${resolved}…`);
        const { files: audioFiles, truncated } = await walkAudioFiles(
          resolved,
          extensions,
          maxFiles,
        );

        if (audioFiles.length === 0) {
          return {
            ok: true,
            data: {
              success: true,
              action: 'import_samples_by_criteria',
              message: `No audio files found under ${resolved}`,
              changes: {
                resolvedPath: resolved,
                scanned: 0,
                matched: 0,
                imported: 0,
                skipped: 0,
                failed: [],
                sampleIds: [],
              },
            },
          };
        }

        const workflowId = `import_samples_by_criteria:${randomUUID()}`;
        const items: WorkflowProgressItem[] = audioFiles.map((p) => ({
          name: path.basename(p),
          status: 'planned',
        }));
        const summary = `Scanning ${audioFiles.length} file${audioFiles.length === 1 ? '' : 's'}${
          criteria.bpm !== undefined ? `, target ${criteria.bpm} bpm` : ''
        }${criteria.keyTonic ? `, key ${criteria.keyTonic}` : ''}${
          criteria.keyMode ? ` ${criteria.keyMode}` : ''
        }`;
        emitWorkflowProgress({ workflowId, label: summary, items });

        const ingestion = getSampleIngestionService();
        let imported = 0;
        let skipped = 0;
        let matched = 0;
        const failed: Array<{ file: string; error: string }> = [];
        const sampleIds: string[] = [];

        for (let i = 0; i < audioFiles.length; i++) {
          const filePath = audioFiles[i];
          items[i] = { ...items[i], status: 'running' };
          emitWorkflowProgress({ workflowId, items });
          reportProgress(
            Math.round(10 + ((i + 1) / audioFiles.length) * 85),
            `Processing ${i + 1}/${audioFiles.length}: ${path.basename(filePath)}`,
          );

          const analysed = await analyseForCriteria(filePath, criteria, needKey);
          if (!analysed.ok) {
            const err = analysed.error;
            items[i] = { name: `${path.basename(filePath)} — ${err}`, status: 'failed', error: err };
            emitWorkflowProgress({ workflowId, items });
            failed.push({ file: filePath, error: err });
            continue;
          }
          const file = analysed.file;

          if (!analysed.match) {
            items[i] = {
              name: `${path.basename(filePath)} — ${file.bpm?.toFixed(1)} bpm (skipped)`,
              status: 'completed',
            };
            emitWorkflowProgress({ workflowId, items });
            continue;
          }
          matched++;

          try {
            const sample = await ingestion.importSingleFile(filePath);
            if (sample === null) {
              // Duplicate (already in library by md5) — count as skipped not failed.
              skipped++;
              items[i] = {
                name: `${path.basename(filePath)} — already in library`,
                status: 'completed',
              };
            } else {
              imported++;
              sampleIds.push(sample.id);
              items[i] = {
                name: `${path.basename(filePath)} — imported (${sample.bpm ?? '?'} bpm)`,
                status: 'completed',
              };
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            failed.push({ file: filePath, error: msg });
            items[i] = { name: `${path.basename(filePath)} — ${msg}`, status: 'failed', error: msg };
          }
          emitWorkflowProgress({ workflowId, items });
        }

        return {
          ok: true,
          data: {
            success: true,
            action: 'import_samples_by_criteria',
            message: `Scanned ${audioFiles.length}, matched ${matched}, imported ${imported}${
              skipped > 0 ? `, ${skipped} duplicate(s) skipped` : ''
            }${failed.length > 0 ? `, ${failed.length} failed` : ''}${
              truncated ? ` (stopped at maxFiles=${maxFiles})` : ''
            }`,
            changes: {
              resolvedPath: resolved,
              scanned: audioFiles.length,
              matched,
              imported,
              skipped,
              failed,
              sampleIds,
              truncated,
            },
            events:
              imported > 0
                ? [makeDomainEvent('sample:imported', { sampleIds })]
                : [],
          },
        };
      },
    );
  },
};

export const sampleScanTools: ToolDefinition[] = [
  scan_audio_directory,
  import_samples_by_criteria,
];
