/**
 * Arranger tools (Phase 0 — docs/arranger-blueprint.md §7).
 *
 * `arranger_push` is Freeze & Push: render every layer of every non-transition
 * scene to a per-layer stem, build the bundle/0 manifest, and upload it to the
 * cloud arranger (gateway /v1/arranger). Renders hold the global render lock
 * for minutes, so the tool rides startAsyncJob like every long-running tool.
 *
 * This tool IS the invocation path (CLI `sas run arranger_push`, HTTP API,
 * chat agent) — there is no separate IPC/menu surface in Phase 0.
 *
 * S-591C (D-879): push, create_draft, status and export_ableton read the bound legacy project from the music DB. No
 * legacy project is ever bound (the DB is retired, D-672) and the four are refused on core projects (tool-core-
 * classification.ts, unsupported: arrangement), so their gate always answered; the bodies are gone and the gate's
 * answer stays. get_draft, feedback and remix (the gateway only) are unchanged.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';

export const arranger_push: ToolDefinition = {
  name: 'arranger_push',
  // S-591C: listed as an async job as before (its job-starting body is gone; the tool is refused before it either way).
  manifestAsyncJob: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'arranger push',
    examples: ['sas run arranger_push'],
  },
  description: `Freeze & Push the bound project to the cloud Arranger: renders EVERY layer of every scene to a per-layer audio stem (pan-neutral; muted layers and transition scenes excluded), then uploads a content-addressed bundle (stems + roles + chords/BPM metadata) to the user's arranger storage. Re-pushes are incremental — unchanged layers are skipped locally and remotely. Requires the user to be signed in.

DOWNTIME — WARN THE USER FIRST: pushing is a heavy engine operation (a first push renders EVERY layer back-to-back; minutes of engine load) and holds the global render lock, so starting deck playback is refused until it finishes. Only invoke this on the user's EXPLICIT request, and tell them playback will be unavailable while it runs. The tool refuses while a deck is playing/being prepared — stop playback first, or pass force:true only if the user explicitly accepts audio disruption.

WHEN TO USE: the user explicitly asks — "push this project to the arranger", "freeze and upload my project", "sync to the cloud".
INPUTS: force (boolean, optional) — start even though a deck is playing (user accepted the disruption).
OUTPUTS: async job → { changes: { documentId, bundleId, bundleHash, state, sceneCount, stemCount, renderedStems, cachedStems, uploadedFiles, skippedFiles, uploadedBytes } }. renderedStems/cachedStems report the incremental win (how many layers the engine actually re-rendered vs served from the stem cache).`,
  inputSchema: {
    type: 'object',
    properties: {
      force: {
        type: 'boolean',
        description: 'Push even while a deck is playing (user explicitly accepted the disruption)',
      },
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Job ids to wait for' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      documentId: { type: 'string' },
      bundleId: { type: 'string' },
      bundleHash: { type: 'string' },
      state: { type: 'string' },
      sceneCount: { type: 'number' },
      stemCount: { type: 'number' },
      renderedStems: { type: 'number' },
      cachedStems: { type: 'number' },
      uploadedFiles: { type: 'number' },
      skippedFiles: { type: 'number' },
      uploadedBytes: { type: 'number' },
    },
    required: ['documentId', 'bundleId', 'state', 'sceneCount', 'stemCount'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arranger_push';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C (D-879): no legacy project is ever bound and this tool is refused on core projects (unsupported:
    // arrangement), so the gate above always answered; its legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

function authFailure(action: string, message: string): OperationResult {
  const remediation = mkRemediation('unknown', {
    reason:
      'The cloud arranger needs a signed-in account. Have the user sign in from the app, then retry.',
  });
  return { success: false, action, message, error: message, remediation };
}

export const arranger_create_draft: ToolDefinition = {
  name: 'arranger_create_draft',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'arranger draft',
    examples: ['sas run arranger_create_draft', 'sas run arranger_create_draft -p seed=42'],
  },
  description: `Ask the cloud arranger to generate + render a new arrangement DRAFT from the bound project's latest pushed bundle. Returns immediately with a draftId; the render runs on the cloud worker (typically 10-60s) — poll with arranger_get_draft until status='ready'. Requires a prior arranger_push (sealed bundle) and a signed-in account.

WHEN TO USE: after arranger_push completes — "make an arrangement of this project", "render a cloud draft".
INPUTS: seed (optional integer — same seed + same bundle = same contract); style (optional string <=300 chars — whole-arrangement character directive the LLM arranger obeys, e.g. "mostly instrumental with sparse drums" or "hard beat heavy mix with dramatic drops").
OUTPUTS: { changes: { draftId, arrangementId, status } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      seed: { type: 'number', description: 'Generator seed (default 0)' },
      style: {
        type: 'string',
        description: 'Whole-arrangement style directive (<=300 chars)',
      },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      draftId: { type: 'string' },
      arrangementId: { type: 'string' },
      status: { type: 'string' },
    },
    required: ['draftId', 'status'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arranger_create_draft';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C (D-879): no legacy project is ever bound and this tool is refused on core projects (unsupported:
    // arrangement), so the gate above always answered; its legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const arranger_get_draft: ToolDefinition = {
  name: 'arranger_get_draft',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'arranger draft-status',
    examples: ['sas run arranger_get_draft -p draftId=<uuid>'],
  },
  description: `Fetch a cloud arrangement draft's status. While status is 'queued'/'rendering', poll every few seconds. When status='ready' the result carries a presigned audioUrl (AAC .m4a of the full arrangement, playable in any browser/phone) and peaksUrl (waveform overview JSON).

WHEN TO USE: after arranger_create_draft, until status='ready' (then hand the audioUrl to the user).
INPUTS: draftId (from arranger_create_draft).
OUTPUTS: { changes: { draftId, status, durationSeconds?, lufs?, audioUrl?, peaksUrl?, error? } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      draftId: { type: 'string', description: 'Draft id from arranger_create_draft' },
    },
    required: ['draftId'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      draftId: { type: 'string' },
      status: { type: 'string' },
      audioUrl: { type: 'string' },
      peaksUrl: { type: 'string' },
      durationSeconds: { type: 'number' },
    },
    required: ['draftId', 'status'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'arranger_get_draft';
    const draftId = typeof params.draftId === 'string' ? params.draftId : '';
    if (!draftId) {
      const remediation = mkRemediation('unsupported_value', {
        reason: 'draftId is required — use the id returned by arranger_create_draft.',
      });
      return {
        success: false,
        action,
        message: remediation.reason,
        error: 'missing_draft_id',
        remediation,
      };
    }
    const upload = await import('../services/arranger/upload-client');
    try {
      const draft = await upload.getDraft(draftId);
      return {
        success: true,
        action,
        message: `Draft ${draftId.slice(0, 8)} status=${draft.status}`,
        changes: {
          draftId,
          status: draft.status,
          durationSeconds: draft.duration_seconds ?? undefined,
          lufs: draft.lufs ?? undefined,
          audioUrl: draft.audio_url,
          peaksUrl: draft.peaks_url,
          error: draft.error ?? undefined,
        },
      };
    } catch (err) {
      if (err instanceof upload.ArrangerAuthError) return authFailure(action, err.message);
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, action, message: msg, error: msg };
    }
  },
};

export const arranger_status: ToolDefinition = {
  name: 'arranger_status',
  scope: 'project',
  deferLoading: true,
  // Pure freshness probe (DB-derived snapshot POST + gateway diff read) —
  // ArrangerPanel polls this every 60s; it must not trigger the
  // mutations:tool-executed reload cascade.
  readOnly: true,
  cli: {
    command: 'arranger status',
    examples: ['sas run arranger_status'],
  },
  description: `Report the bound project's cloud-arranger freshness: POSTs a metadata snapshot (per-layer render-recipe hashes computed from the DB — no rendering) and returns the gateway's diff against the latest pushed bundle. Tells you EXACTLY which layers changed since the last arranger_push, without touching audio.

WHEN TO USE: "is my arranger push up to date?", before creating drafts after edits, deciding whether to re-push.
INPUTS: none.
OUTPUTS: { changes: { state: in_sync|stale|never_pushed|unknown, changedLayers, addedLayers, removedLayers, lastSealedAt, unrenderableLayers } }. unrenderableLayers = DB tracks with NO engine track (zombie rows) — excluded from the cloud diff because no push can render them; they are not staleness, but the user may want to delete them.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: {
    type: 'object',
    properties: {
      state: { type: 'string' },
      changedLayers: { type: 'array' },
      addedLayers: { type: 'array' },
      removedLayers: { type: 'array' },
      lastSealedAt: { type: 'string' },
      unrenderableLayers: { type: 'array' },
    },
    required: ['state'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arranger_status';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C (D-879): no legacy project is ever bound and this tool is refused on core projects (unsupported:
    // arrangement), so the gate above always answered; its legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const arranger_feedback: ToolDefinition = {
  name: 'arranger_feedback',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'arranger feedback',
    examples: ["sas run arranger_feedback -p draftId=<uuid> -p blockId=blk_01 -p verdict=lock"],
  },
  description: `Record a GOOD / BAD / LOCK / UNLOCK signal on one block of a cloud arrangement draft. LOCK pins the block verbatim through future remixes; BAD marks it for reroll; GOOD marks it a keeper; UNLOCK releases a lock (an earlier BAD survives). Signals are append-only and fold into per-block dispositions.

WHEN TO USE: "lock the drop", "that intro is bad", before arranger_remix.
INPUTS: draftId, blockId (from the draft's contract blocks — or a seam id like seam_01 for the transition AFTER the Nth section; seams accept only good/bad), verdict (good|bad|lock|unlock), tapTimeSeconds (optional playhead position).
OUTPUTS: { changes: { accepted, dispositions } } — dispositions maps every block to lock|keep|reroll.`,
  inputSchema: {
    type: 'object',
    properties: {
      draftId: { type: 'string' },
      blockId: { type: 'string' },
      verdict: { type: 'string', enum: ['good', 'bad', 'lock', 'unlock'] },
      tapTimeSeconds: { type: 'number' },
    },
    required: ['draftId', 'blockId', 'verdict'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      accepted: { type: 'number' },
      dispositions: { type: 'object' },
    },
    required: ['accepted', 'dispositions'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'arranger_feedback';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const draftId = typeof params.draftId === 'string' ? params.draftId : '';
    const blockId = typeof params.blockId === 'string' ? params.blockId : '';
    const verdict = params.verdict as 'good' | 'bad' | 'lock' | 'unlock';
    if (!draftId || !blockId || !['good', 'bad', 'lock', 'unlock'].includes(verdict)) {
      const remediation = mkRemediation('unsupported_value', {
        reason: 'draftId, blockId, and verdict (good|bad|lock|unlock) are required.',
      });
      return {
        success: false, action, message: remediation.reason,
        error: 'invalid_params', remediation,
      };
    }
    const upload = await import('../services/arranger/upload-client');
    try {
      const result = await upload.postFeedback(draftId, [
        {
          block_id: blockId,
          verdict,
          ...(typeof params.tapTimeSeconds === 'number'
            ? { tap_time_seconds: params.tapTimeSeconds }
            : {}),
        },
      ]);
      return {
        success: true,
        action,
        message: `Recorded ${verdict} on ${blockId}`,
        changes: { accepted: result.accepted, dispositions: result.dispositions },
      };
    } catch (err) {
      if (err instanceof upload.ArrangerAuthError) return authFailure(action, err.message);
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, action, message: msg, error: msg };
    }
  },
};

export const arranger_remix: ToolDefinition = {
  name: 'arranger_remix',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'arranger remix',
    examples: ['sas run arranger_remix -p draftId=<uuid>'],
  },
  description: `Generate + queue a CHILD draft from an existing cloud draft, honoring its feedback: LOCKed and kept blocks return with IDENTICAL audio (renderer determinism); BAD blocks reroll with a different seeded variation. Poll the child with arranger_get_draft.

WHEN TO USE: after arranger_feedback signals — "remix it", "keep the drop, redo the intro".
INPUTS: draftId (the parent).
OUTPUTS: { changes: { draftId (child), parentDraftId, rerolledBlocks, lockedBlocks, status } }.`,
  inputSchema: {
    type: 'object',
    properties: { draftId: { type: 'string' } },
    required: ['draftId'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      draftId: { type: 'string' },
      parentDraftId: { type: 'string' },
      status: { type: 'string' },
    },
    required: ['draftId', 'status'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'arranger_remix';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const draftId = typeof params.draftId === 'string' ? params.draftId : '';
    if (!draftId) {
      const remediation = mkRemediation('unsupported_value', {
        reason: 'draftId is required — the parent draft to remix.',
      });
      return {
        success: false, action, message: remediation.reason,
        error: 'missing_draft_id', remediation,
      };
    }
    const upload = await import('../services/arranger/upload-client');
    try {
      const result = await upload.remixDraft(draftId);
      return {
        success: true,
        action,
        message:
          `Remix queued — ${result.rerolled_blocks.length} rerolled, ` +
          `${result.locked_blocks.length} locked`,
        changes: {
          draftId: result.draft_id,
          parentDraftId: result.parent_draft_id,
          rerolledBlocks: result.rerolled_blocks,
          lockedBlocks: result.locked_blocks,
          status: result.status,
        },
        nextSteps: [
          {
            description: 'Poll the child draft until status=ready',
            cli: `sas run arranger_get_draft -p draftId=${result.draft_id}`,
            mcp: { tool: 'arranger_get_draft', args: { draftId: result.draft_id } },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      if (err instanceof upload.ArrangerAuthError) return authFailure(action, err.message);
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, action, message: msg, error: msg };
    }
  },
};

export const arranger_export_ableton: ToolDefinition = {
  name: 'arranger_export_ableton',
  // S-591C: listed as an async job as before (its job-starting body is gone; the tool is refused before it either way).
  manifestAsyncJob: true,
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['ableton:export-completed'],
  cli: {
    command: 'arranger export-ableton',
    examples: ['sas run arranger_export_ableton -p draftId=<uuid>'],
  },
  description: `Export a READY cloud arranger draft (mix) as an Ableton ARRANGEMENT bundle: one Live track per layer with clean stems and exact clip placement from the contract, plus a muted "S&S Reference Mix" track carrying the rendered master. Stems come from the local layer cache when byte-identical, otherwise download from the cloud. The bundle lands in the sas-ableton-extension handoff dir; in Live 12, use the "Import S&S mix" context-menu action (extension >= 0.2.0). Bar loops are exact: each repeat is its own clip over the looped source bars. Fades/crossfade curves and stutter crescendos are NOT representable as Live clips — they are listed as warnings and audible on the reference track.

WHEN TO USE: the user is happy with a mix and wants to finish it in Ableton — "export this mix to Ableton", "send #7a6f0e20 to Live".
INPUTS: draftId (string, required — full UUID from arranger_get_draft / the web picker).
OUTPUTS: async job → { changes: { bundlePath, trackCount, clipCount, localStems, downloadedStems, warnings } }.`,
  inputSchema: {
    type: 'object',
    properties: { draftId: { type: 'string' } },
    required: ['draftId'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      bundlePath: { type: 'string' },
      trackCount: { type: 'number' },
      clipCount: { type: 'number' },
      warnings: { type: 'array' },
    },
    required: ['bundlePath'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arranger_export_ableton';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C (D-879): no legacy project is ever bound and this tool is refused on core projects (unsupported:
    // arrangement), so the gate above always answered; its legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const arrangerTools: ToolDefinition[] = [
  arranger_push,
  arranger_create_draft,
  arranger_get_draft,
  arranger_status,
  arranger_feedback,
  arranger_remix,
  arranger_export_ableton,
];
