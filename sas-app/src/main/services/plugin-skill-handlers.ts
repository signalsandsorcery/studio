/**
 * Plugin-skill handlers.
 *
 * A plugin declares its skills via `getSkills()` (schema + description).
 * The orchestration that fulfills each skill lives here, because:
 *   - It composes multiple PluginHost calls (createTrack + generateAudioTexture
 *     + writeAudioClip + setTrackVolume for the stems plugin) and the SDK has
 *     no in-plugin invokeSkill verb today.
 *   - Main has access to OperationResult / mkRemediation / domain-event
 *     types that should NOT leak into the public plugin SDK.
 *
 * PluginRegistry uses this module to materialize plugin skills as
 * deferred ToolRegistry tools on activate, and to unregister them on
 * deactivate. The dispatch key is `<pluginId>:<skillId>`; missing
 * handlers log a warning and the skill is silently skipped (declared but
 * not invokable — same observable behavior as a half-wired plugin).
 *
 * Skill visibility is per-skill (see SkillRegistration.deferLoading below).
 * Most skills are deferLoading:true — the chat-plugin's default surface stays
 * small and PI discovers them via `tool_search` (same progressive-disclosure
 * pattern that keeps deck_* / fx_* / audio_routing_* off the default list).
 * The drum/instrument *generation* skills opt in to the default surface
 * (deferLoading:false) so the agent reaches them without a tool_search detour,
 * on par with the already-visible Surge dsl_generate_* tools.
 */

import * as path from 'path';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type {
  PluginHost,
  MusicalContext,
  PluginMidiNote,
  MidiClipData,
} from '../../shared/types/plugin-sdk.types';
import { isSignedOut } from './ai-refusal';
import { mkRemediation } from './next-steps-engine';
import { servePluginSkill } from '../tools/tool-core-classification';

// Shared, pure orchestration helpers lifted from the drum + instrument plugin
// panels. Importing them (rather than re-implementing) guarantees the
// agent-driven generate/shuffle paths stay aligned with what a human gets
// clicking Generate / 🎲 in the panel. Each is type-only at the SDK boundary,
// so none pull SDK runtime into the main process.
// Drum generation primitives now come from the extracted plugin package (W9).
import {
  applyHatInterplay,
  applyTomInterplay,
  applyFillSoundFollow,
  buildDrumSystemPrompt,
  buildDrumUserPrompt,
  createKitResolver,
  deleteFill,
  fillMemberDbIds,
  generateAndMaterializeFill,
  hatArticulationForRole,
  hatSourceKey,
  parseFills,
  parseLLMDrumResponse,
  pickNextSample,
  regenerateFill,
  regroupAllFills,
  sampleNameForDisplay,
  tomDepthForRole,
  tomSourceKey,
  FillGenerationError,
  type FillSourceTrack,
  type HatSourceData,
  type MaterializeFillContext,
  type ParsedFill,
  type TomSourceData,
} from '@signalsandsorcery/drum-generator';
// Instrument generation primitives now come from the extracted plugin package (W9).
import {
  buildInstrumentSystemPrompt,
  loadLibraries,
  pickInstrument,
  pickNextInstrument,
  parseLLMInstrumentResponse,
  type ResolvedInstrument,
} from '@signalsandsorcery/instrument-generator';
import { DRUM_PACK, INSTRUMENT_PACK } from '../../shared/constants/sample-packs';
import { resolveSampleTrack } from '../tools/lib/sample-track-prereqs';
// Byte-identical copy of the SDK's formatter (main must not import SDK
// runtime) — gives the agent generate path the SAME sibling-track block the
// panels prepend, so agent-generated parts complement the mix too.
import { formatConcurrentTracks } from '../../shared/utils/format-concurrent-tracks';
import { readSoundHistory, withSound, type SavedSoundHistory } from '../../shared/utils/sound-history';
import { barsToQn, barsToSeconds } from '../../shared/utils/time-signature';
import { renderVocalLineSkill } from './plugin-skill-text2voice';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export type SkillHandler = (
  params: Record<string, unknown>,
  host: PluginHost,
) => Promise<OperationResult>;

// ---------------------------------------------------------------------------
// The sound history the panels keep (History tab, the back arrow, Shuffle)
// ---------------------------------------------------------------------------

const soundHistoryKey = (trackId: string): string => `track:${trackId}:soundHistory`;

async function readSavedSounds(host: PluginHost, sceneId: string | null, trackId: string): Promise<SavedSoundHistory> {
  return readSoundHistory(sceneId ? await host.getSceneData(sceneId, soundHistoryKey(trackId)) : null);
}

/** Write a sound that was just applied to the track's history. The sound stays when this fails. */
async function saveSound(
  host: PluginHost, sceneId: string | null, trackId: string, history: SavedSoundHistory, descriptor: unknown, label: string,
): Promise<void> {
  if (!sceneId) return;
  try {
    await host.setSceneData(sceneId, soundHistoryKey(trackId), withSound(history, descriptor, label));
  } catch (err) {
    console.warn('[plugin-skill] the sound history was not saved:', err instanceof Error ? err.message : String(err));
  }
}

const instrumentSound = (i: ResolvedInstrument): { displayName: string; instrumentId: string; zones: ResolvedInstrument['zones'] } =>
  ({ displayName: i.displayName, instrumentId: i.instrumentId, zones: i.zones });

/** Shuffle found nothing: the category has only the sound that plays (which stays), or none at all (null here). */
function onlyThisSound(action: string, what: string, trackName: string): OperationResult {
  return {
    success: false,
    action,
    message: `"${trackName}" already plays the only ${what}`,
    error: 'No other sound',
    remediation: mkRemediation('unsupported_value', {
      reason: `Shuffle never gives the sound that is playing, and there is no other ${what}.`,
      fix: 'Ask the user to import more sounds, or generate the track again with another role.',
    }),
  };
}

// ---------------------------------------------------------------------------
// stems: generate_texture
// ---------------------------------------------------------------------------

const stemsGenerate: SkillHandler = async (params, host) => {
  const action = 'plugin:@signalsandsorcery/stems:generate_texture';
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
  if (prompt.length === 0) {
    return {
      success: false,
      action,
      message: 'generate_texture requires a non-empty prompt',
      error: 'Empty prompt',
      suggestion:
        'Pass prompt="ambient pad with shimmering high end" or similar. Multi-word phrasing helps the model match the user\'s vibe.',
    };
  }
  const durationSeconds =
    typeof params.durationSeconds === 'number' && params.durationSeconds > 0
      ? params.durationSeconds
      : undefined;
  const bpm = typeof params.bpm === 'number' && params.bpm > 0 ? params.bpm : undefined;
  const name =
    typeof params.name === 'string' && params.name.trim().length > 0
      ? params.name.trim()
      : `texture-${Date.now()}`;

  // Create the audio track first so we have a target to write the clip to.
  let handle;
  try {
    handle = await host.createTrack({ name });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: 'Failed to create audio track for the texture',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `Could not create a destination track (${msg}).`,
        fix: 'Check that a project is loaded and a scene is active. Try inspect_scene to verify state.',
      }),
    };
  }

  try {
    const result = await host.generateAudioTexture({ prompt, durationSeconds, bpm });
    await host.writeAudioClip(handle.id, result.filePath);
    await host.setTrackVolume(handle.id, 0.75);

    // Best-effort metadata persistence — failures here shouldn't fail the
    // whole skill (the texture is generated and audible; cue points only
    // drive the trim-editor UI).
    if (result.cuePoints) {
      try {
        await host.setCuePoints(handle.id, result.cuePoints);
      } catch (cueErr) {
        console.warn(
          '[plugin-skill] setCuePoints failed for stems plugin:',
          cueErr instanceof Error ? cueErr.message : String(cueErr),
        );
      }
    }

    const filename = path.basename(result.filePath);
    return {
      success: true,
      action,
      message: `Generated audio texture "${name}" (${result.durationSeconds.toFixed(1)}s) from prompt: "${prompt.slice(0, 60)}${prompt.length > 60 ? '…' : ''}"`,
      changes: {
        trackId: handle.id,
        trackName: name,
        filePath: result.filePath,
        filename,
        durationSeconds: result.durationSeconds,
        prompt,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Rollback the track we just created so we don't leave an empty
    // placeholder behind on failure (auth error, network blip, etc).
    try {
      await host.deleteTrack(handle.id);
    } catch (rollbackErr) {
      console.warn(
        '[plugin-skill] rollback deleteTrack failed:',
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      );
    }

    // Recognise the most common failure modes so PI gets a structured
    // remediation envelope rather than an opaque error string.
    if (isSignedOut(err)) {
      return {
        success: false,
        action,
        message: 'Audio texture generation requires sign-in',
        error: msg,
        remediation: mkRemediation('engine_unreachable', {
          reason:
            'The audio texture generator needs an authenticated session and there is no token available in this context.',
          fix: 'Tell the user the generator needs a sign-in. They can sign in via the chat panel header.',
        }),
      };
    }
    return {
      success: false,
      action,
      message: 'Failed to generate audio texture',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `Audio texture generation failed: ${msg}`,
        fix: 'Retry with a simpler prompt, or fall back to compose_scene if the user needs a synth-based texture.',
      }),
    };
  }
};

// ---------------------------------------------------------------------------
// Shared helpers (drum + instrument)
// ---------------------------------------------------------------------------

/** Build the engine clip envelope from the scene's musical context. */
function buildClip(ctx: MusicalContext, notes: PluginMidiNote[]): MidiClipData {
  return {
    startTime: 0,
    endTime: barsToSeconds(ctx.bars, ctx.bpm),
    tempo: ctx.bpm,
    notes,
  };
}

/**
 * True when the scene is a transition scene — hat interplay is skipped there
 * (crossfade/fade layers manage their own duplicated patterns, mirroring the
 * panel's sceneContext gate). `loop_sections.id` is the DB UUID primary key,
 * the one column safe to query without a project_id scope.
 */
async function isTransitionScene(sceneId: string): Promise<boolean> {
  // S-639 B6: on a core project the scene's kind is the document's (never the music DB).
  const { isCoreProjectOpen } = await import('./core-project-state');
  if (isCoreProjectOpen()) {
    const { activeCoreDocument } = await import('./core-document-runtime');
    const { findCoreScene } = await import('./core-document');
    const doc = activeCoreDocument()?.doc;
    return doc ? findCoreScene(doc.project, sceneId)?.scene.kind.type === 'transition' : false;
  }
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-skill-handlers: the music DB rows');
  } catch {
    return false;
  }
}

/** Where the panels look for sounds: the stock library, then every folder the musician has imported. */
async function drumRoots(host: PluginHost): Promise<string[]> {
  const stock = await host.getSamplePackRoot(DRUM_PACK.packId).catch(() => null);
  return [...(stock ? [stock] : []), ...((await host.getUserSampleRoots?.('drums').catch(() => [])) ?? [])];
}

async function instrumentRoots(host: PluginHost): Promise<{ path: string; origin: 'distributed' | 'user' }[]> {
  const stock = await host.getSamplePackRoot(INSTRUMENT_PACK.packId).catch(() => null);
  const own = (await host.getUserSampleRoots?.('instruments').catch(() => [])) ?? [];
  return [...(stock ? [{ path: stock, origin: 'distributed' as const }] : []), ...own.map((path) => ({ path, origin: 'user' as const }))];
}

// ---------------------------------------------------------------------------
// drum-generator: generate_drums
// ---------------------------------------------------------------------------

const drumGenerate: SkillHandler = async (params, host) => {
  const action = 'plugin:@signalsandsorcery/drum-generator:generate_drums';
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
  if (prompt.length === 0) {
    return {
      success: false,
      action,
      message: 'generate_drums requires a non-empty prompt',
      error: 'Empty prompt',
      remediation: mkRemediation('validation_failed', {
        reason: 'No drum-pattern description was provided.',
        fix: 'Pass prompt="four-on-the-floor house beat with offbeat hats" — describe feel, density, and the kit role you want.',
      }),
    };
  }
  const name =
    typeof params.name === 'string' && params.name.trim().length > 0
      ? params.name.trim()
      : `drum-${Date.now()}`;

  // Discover the on-disk role vocabulary (folder names under the drum pack).
  // Empty == pack not installed → bail before creating an orphan track.
  const kitResolver = createKitResolver(host, () => drumRoots(host));
  let availableRoles: string[] = [];
  try {
    availableRoles = await kitResolver.getDiscoveredRoles();
  } catch {
    availableRoles = [];
  }
  if (availableRoles.length === 0) {
    return {
      success: false,
      action,
      message: 'No drum samples are installed',
      error: 'Empty drum library',
      remediation: mkRemediation('sample_lib_not_indexed', {
        reason: `The drum sample pack ("${DRUM_PACK.packId}") isn't installed, so there are no drum roles to generate for.`,
        fix: 'Ask the user to install the drum sample pack from the Drums panel, then retry generate_drums.',
      }),
    };
  }

  let handle;
  try {
    handle = await host.createTrack({ name });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: 'Failed to create a track for the drum pattern',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `Could not create a destination track (${msg}).`,
        fix: 'Check that a project is loaded and a scene is active (try sas_inspect_scene), then retry.',
      }),
    };
  }

  try {
    const musicalContext = await host.getMusicalContext();
    // Sibling awareness — the same concurrent-tracks block the drum PANEL
    // prepends on Generate (key/BPM/chords/contract already ride the
    // generateWithLLM auto-prefix). Historically this handler was blind to
    // siblings, so agent-generated drums couldn't lock to the bassline.
    // Pin sibling drum layers as budget-exempt REFERENCE tracks — the
    // context budget drops whole low-priority drum tracks first in busy
    // scenes, which are exactly the layers this pattern must interlock
    // with (mirrors the panel's Generate path).
    const pinTrackDbIds = (await host.getPluginTracks())
      .filter((t) => t.dbId !== handle.dbId)
      .map((t) => t.dbId);
    const generationContext =
      pinTrackDbIds.length > 0
        ? await host.getGenerationContext(handle.id, { pinTrackDbIds })
        : await host.getGenerationContext(handle.id);
    const concurrentBlock = formatConcurrentTracks(generationContext);
    // Shared builder keeps this path byte-aligned with the panel. The agent
    // path never knows the target role up front (role is an LLM output),
    // so targetRole stays null → the builder emits the role-CHOICE line.
    const userPrompt = buildDrumUserPrompt({
      concurrentBlock,
      userRequest: prompt,
      targetRole: null,
    });
    const llmResult = await host.generateWithLLM({
      // Scene meter reshapes the rhythm-idiom lines (4/4 = legacy bytes) —
      // this path historically omitted it and always prompted in 4/4.
      system: buildDrumSystemPrompt(availableRoles, musicalContext.timeSignature),
      user: userPrompt,
      responseFormat: 'json',
    });

    const parsed = parseLLMDrumResponse(llmResult.content);
    if (!parsed || parsed.notes.length === 0) {
      throw new Error('LLM returned no valid drum notes');
    }

    // Drum sampler is one-sample-per-track keyed at 60 — flatten every pitch
    // to 60 so the sample plays at native pitch (mirrors the panel). Keep
    // removeOverlaps on, but never quantize: the LLM's micro-timing IS the groove.
    const flattened = parsed.notes.map((n) => ({ ...n, pitch: 60 }));
    const processed = await host.postProcessMidi(flattened, {
      quantize: false,
      removeOverlaps: true,
    });
    await host.writeMidiClip(handle.id, buildClip(musicalContext, processed));

    const role =
      parsed.role && availableRoles.includes(parsed.role) ? parsed.role : availableRoles[0];
    try {
      await host.setTrackRole(handle.id, role);
    } catch (roleErr) {
      console.warn(
        '[plugin-skill] drum setTrackRole failed:',
        roleErr instanceof Error ? roleErr.message : String(roleErr),
      );
    }

    let samplePath: string | null = null;
    // Bias the sample pick toward the desired timbre, matched against each
    // sample's StableAudio prompt. Prefer the LLM's sonic descriptor (which
    // translates "1950s" → "vintage warm analog tape"); fall back to the raw
    // request when absent. No sidecars / no token overlap → random.
    const picked = await kitResolver.pick(role, { query: parsed.sound ?? prompt });
    if (picked) {
      samplePath = picked;
      try {
        await host.setTrackDrumKit(handle.id, { samplePath: picked });
      } catch (kitErr) {
        console.warn(
          '[plugin-skill] setTrackDrumKit failed:',
          kitErr instanceof Error ? kitErr.message : String(kitErr),
        );
      }
    }

    // Hat interplay: persist this track's AUTHORED pattern and re-resolve the
    // scene's hat group — the SAME shared module the panel runs, so the two
    // paths can't drift. Colliding closed hits suppress (lossless — sources
    // are never mutated), open ring lengths compute to the next hat hit.
    let hatInterplay: { rewrittenTracks: number; suppressedHits: number } | undefined;
    const sceneId =
      hatArticulationForRole(role) !== null && typeof host.getActiveSceneId === 'function'
        ? host.getActiveSceneId()
        : null;
    if (sceneId && !(await isTransitionScene(sceneId))) {
      try {
        const source: HatSourceData = { version: 1, notes: processed, updatedAt: Date.now() };
        await host.setSceneData(sceneId, hatSourceKey(handle.dbId), source);
        const outcome = await applyHatInterplay(host, sceneId, {
          endTimeSeconds: barsToSeconds(musicalContext.bars, musicalContext.bpm, musicalContext.timeSignature),
          tempo: musicalContext.bpm,
          clipLengthBeats: barsToQn(musicalContext.bars, musicalContext.timeSignature),
        });
        hatInterplay = {
          rewrittenTracks: outcome.members.filter((m) => m.rewritten).length,
          suppressedHits: outcome.members.reduce((sum, m) => sum + m.suppressedCount, 0),
        };
      } catch (hatErr) {
        console.warn(
          '[plugin-skill] hat interplay failed (pattern written, interplay skipped):',
          hatErr instanceof Error ? hatErr.message : String(hatErr),
        );
      }
    }

    // Tom interplay: same lossless source/projection contract as hats — at
    // most two toms (the drummer's two hands) can sound at the same instant
    // across the scene's tom-hi/mid/low group. Same shared module the panel
    // runs, so the two paths can't drift.
    let tomInterplay: { rewrittenTracks: number; suppressedHits: number } | undefined;
    const tomSceneId =
      tomDepthForRole(role) !== null && typeof host.getActiveSceneId === 'function'
        ? host.getActiveSceneId()
        : null;
    if (tomSceneId && !(await isTransitionScene(tomSceneId))) {
      try {
        const source: TomSourceData = { version: 1, notes: processed, updatedAt: Date.now() };
        await host.setSceneData(tomSceneId, tomSourceKey(handle.dbId), source);
        const outcome = await applyTomInterplay(host, tomSceneId, {
          endTimeSeconds: barsToSeconds(musicalContext.bars, musicalContext.bpm, musicalContext.timeSignature),
          tempo: musicalContext.bpm,
          clipLengthBeats: barsToQn(musicalContext.bars, musicalContext.timeSignature),
        });
        tomInterplay = {
          rewrittenTracks: outcome.members.filter((m) => m.rewritten).length,
          suppressedHits: outcome.members.reduce((sum, m) => sum + m.suppressedCount, 0),
        };
      } catch (tomErr) {
        console.warn(
          '[plugin-skill] tom interplay failed (pattern written, interplay skipped):',
          tomErr instanceof Error ? tomErr.message : String(tomErr),
        );
      }
    }

    const hatNote = hatInterplay && hatInterplay.suppressedHits > 0
      ? ` Hat interplay: ${hatInterplay.suppressedHits} colliding closed-hat hit(s) are suppressed (hidden, not deleted — they restore if the open pattern changes) and open-hat rings choke at the next hat hit.`
      : '';
    const tomNote = tomInterplay && tomInterplay.suppressedHits > 0
      ? ` Tom interplay: ${tomInterplay.suppressedHits} over-limit simultaneous tom hit(s) are suppressed (hidden, not deleted — at most two toms sound at once; they restore if the tom layers change).`
      : '';

    return {
      success: true,
      action,
      message: `Generated a "${role}" drum pattern (${processed.length} hits) on track "${name}"${samplePath ? ` using ${path.basename(samplePath)}` : ''}.${hatNote}${tomNote}`,
      changes: {
        trackId: handle.id,
        trackName: name,
        role,
        samplePath,
        noteCount: processed.length,
        ...(hatInterplay ? { hatInterplay } : {}),
        ...(tomInterplay ? { tomInterplay } : {}),
      },
      nextSteps: [
        {
          description: 'Swap in a different drum sample (same role) if the user wants another sound',
          cli: `sas run plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample -p track="${name}"`,
          mcp: {
            tool: 'plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample',
            args: { track: name },
          },
        },
        {
          description: 'Add effects (reverb, delay, compression) to this track',
          cli: `sas run rack_apply_random_fx -p trackId="${name}"`,
          mcp: { tool: 'rack_apply_random_fx', args: { trackId: name } },
          priority: 'secondary',
        },
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await host.deleteTrack(handle.id);
    } catch (rollbackErr) {
      console.warn(
        '[plugin-skill] drum rollback deleteTrack failed:',
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      );
    }
    if (isSignedOut(err)) {
      return {
        success: false,
        action,
        message: 'Drum generation requires sign-in',
        error: msg,
        remediation: mkRemediation('engine_unreachable', {
          reason: 'The MIDI generator needs an authenticated session and none is available.',
          fix: 'Tell the user to sign in via the chat panel header, then retry.',
        }),
      };
    }
    return {
      success: false,
      action,
      message: 'Failed to generate drum pattern',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `Drum-pattern generation failed: ${msg}`,
        fix: 'Retry with a simpler prompt. If it persists, the audio engine or LLM gateway may be unreachable.',
      }),
    };
  }
};

// ---------------------------------------------------------------------------
// drum-generator: shuffle_drum_sample
// ---------------------------------------------------------------------------

const drumShuffle: SkillHandler = async (params, host) => {
  const action = 'plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample';
  const selector = typeof params.track === 'string' ? params.track.trim() : '';
  if (selector.length === 0) {
    return {
      success: false,
      action,
      message: 'shuffle_drum_sample requires a track selector',
      error: 'Missing track',
      remediation: mkRemediation('validation_failed', {
        reason: 'No track was specified.',
        fix: 'Pass track="Kick" — a track name, or any natural selector like "the kick".',
      }),
    };
  }

  const resolved = await resolveSampleTrack(selector, action);
  if (!resolved.ok) return resolved.errorResult;

  const role = resolved.role;
  if (!role) {
    return {
      success: false,
      action,
      message: `Track "${resolved.trackName}" has no drum role to shuffle within`,
      error: 'No role',
      remediation: mkRemediation('unsupported_value', {
        reason:
          'Drum-sample shuffle needs a role (the drum folder) to pick a replacement from, and this track has none set.',
        fix: 'Run generate_drums on this track first, or point at a track that was created by the Drums plugin.',
      }),
    };
  }

  const kitResolver = createKitResolver(host, () => drumRoots(host));
  const history = await readSavedSounds(host, resolved.sceneId, resolved.trackId);
  const savedPath = resolved.sceneId ? await host.getSceneData(resolved.sceneId, `track:${resolved.trackId}:samplePath`) : null;
  const playing = typeof savedPath === 'string' && savedPath ? savedPath : null;
  const tried = new Set(history.entries.map((e) => e.descriptor).filter((d): d is string => typeof d === 'string'));
  const picked = (await pickNextSample(kitResolver, role, tried, playing))?.picked;
  if (!picked && (await kitResolver.pick(role))) return onlyThisSound(action, `"${role}" sample`, resolved.trackName);
  if (!picked) {
    return {
      success: false,
      action,
      message: `No drum samples are available for role "${role}"`,
      error: 'Empty pool',
      remediation: mkRemediation('sample_lib_not_indexed', {
        reason: `The drum pack has no samples under "${role}" (pack missing or folder empty).`,
        fix: 'Ask the user to (re)install the drum sample pack from the Drums panel.',
      }),
    };
  }

  try {
    await host.setTrackDrumKit(resolved.trackId, { samplePath: picked });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: 'Failed to load the new drum sample',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `The engine rejected the sample load (${msg}).`,
        fix: 'Retry; if it persists the audio engine may be unreachable.',
      }),
    };
  }

  // As the panel does, a first history starts with the sound that was playing.
  const before = playing ? withSound(history, playing, sampleNameForDisplay(playing)) : history;
  await saveSound(host, resolved.sceneId, resolved.trackId, before, picked, sampleNameForDisplay(picked));

  // Fills borrowing this track's sound follow the shuffle (the follow keys
  // on the groove track's DB uuid — resolved via the plugin's own handles).
  // Non-fatal AND fully guarded: the primary swap never fails on a fill.
  try {
    const followSceneId =
      typeof host.getActiveSceneId === 'function' ? host.getActiveSceneId() : null;
    if (followSceneId) {
      const handles = await host.getPluginTracks();
      const dbId = handles.find((h) => h.id === resolved.trackId)?.dbId;
      if (dbId) await applyFillSoundFollow(host, followSceneId, dbId, picked);
    }
  } catch {
    // non-fatal
  }

  return {
    success: true,
    action,
    message: `Loaded a different "${role}" sample (${path.basename(picked)}) on "${resolved.trackName}".`,
    changes: {
      trackId: resolved.trackId,
      trackName: resolved.trackName,
      role,
      samplePath: picked,
    },
    nextSteps: [
      {
        description: 'Shuffle again if the user wants yet another sample',
        cli: `sas run plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample -p track="${resolved.trackName}"`,
        mcp: {
          tool: 'plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample',
          args: { track: resolved.trackName },
        },
      },
    ],
  };
};

// ---------------------------------------------------------------------------
// instrument-generator: generate_instrument
// ---------------------------------------------------------------------------
// drum-generator: drum_fills
// ---------------------------------------------------------------------------

/** Resolve a `fill` selector (1-based number or name) against the scene's fills. */
function resolveFillSelector(
  fills: readonly ParsedFill[],
  selector: string,
): ParsedFill | { error: string } {
  const trimmed = selector.trim();
  const asNumber = Number.parseInt(trimmed, 10);
  if (!Number.isNaN(asNumber) && String(asNumber) === trimmed) {
    const byNumber = fills[asNumber - 1];
    return byNumber ?? { error: `No fill #${asNumber} — the scene has ${fills.length} fill(s).` };
  }
  const lower = trimmed.toLowerCase();
  const exact = fills.filter((f) => f.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = fills.filter((f) => f.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    return { error: `"${selector}" matches ${partial.length} fills — use the fill number instead (see action=list).` };
  }
  return { error: `No fill named "${selector}" — see action=list for the scene's fills.` };
}

const drumFills: SkillHandler = async (params, host) => {
  const action = 'plugin:@signalsandsorcery/drum-generator:drum_fills';
  const fillAction = typeof params.action === 'string' ? params.action : '';
  const sceneId = host.getActiveSceneId();
  if (!sceneId) {
    return {
      success: false,
      action,
      message: 'No active scene',
      error: 'No scene',
      remediation: mkRemediation('validation_failed', {
        reason: 'Drum fills live per scene and no scene is active.',
        fix: 'Activate a scene first (activate_scene), then retry.',
      }),
    };
  }
  const promptParam =
    typeof params.prompt === 'string' && params.prompt.trim().length > 0
      ? params.prompt.trim()
      : null;

  // Scene census: fills from scene data, groove = plugin tracks minus fill
  // members (same split the panel's loadTracks performs).
  const sceneData = (await host.getAllSceneData(sceneId)) as Record<string, unknown>;
  const fillsNow = parseFills(sceneData);
  const handles = await host.getPluginTracks();
  const fillDbIds = fillMemberDbIds(fillsNow);
  const engineByDb = new Map(handles.map((h) => [h.dbId, h.id]));

  const describeFills = (fills: readonly ParsedFill[]): Array<Record<string, unknown>> =>
    fills.map((f, i) => ({
      number: i + 1,
      name: f.name,
      sounds: f.members.map((m) => m.meta.role),
      prompt: f.prompt,
      memberTrackDbIds: f.members.map((m) => m.dbId),
    }));

  if (fillAction === 'list') {
    return {
      success: true,
      action,
      message:
        fillsNow.length === 0
          ? 'No fills in the active scene — action=generate creates some.'
          : `${fillsNow.length} fill(s) rotate one-per-loop on top of the groove.`,
      changes: { fills: describeFills(fillsNow) },
    };
  }

  const grooveTracks: FillSourceTrack[] = handles
    .filter((h) => !fillDbIds.has(h.dbId) && typeof h.role === 'string' && h.role.length > 0)
    .map((h) => {
      const samplePathRaw = sceneData[`track:${h.dbId}:samplePath`];
      return {
        dbId: h.dbId,
        engineTrackId: h.id,
        role: h.role as string,
        samplePath: typeof samplePathRaw === 'string' ? samplePathRaw : null,
      };
    });

  const buildCtx = async (): Promise<MaterializeFillContext> => {
    const mc = await host.getMusicalContext();
    const pinTrackDbIds = grooveTracks.map((t) => t.dbId);
    const generationContext =
      pinTrackDbIds.length > 0
        ? await host.getGenerationContext(undefined, { pinTrackDbIds })
        : await host.getGenerationContext();
    // Fresh reads per call: fills + track count grow as a generate loop runs.
    const freshSceneData = (await host.getAllSceneData(sceneId)) as Record<string, unknown>;
    const ownedNow = await host.getPluginTracks();
    return {
      sceneId,
      mc,
      grooveTracks,
      concurrentBlock: formatConcurrentTracks(generationContext),
      existingFills: parseFills(freshSceneData),
      prompt: promptParam,
      currentTrackCount: ownedNow.length,
      maxTracks: 16,
    };
  };

  const regroupFromScene = async (): Promise<void> => {
    const freshSceneData = (await host.getAllSceneData(sceneId)) as Record<string, unknown>;
    const parsed = parseFills(freshSceneData);
    const ownedNow = await host.getPluginTracks();
    const byDb = new Map(ownedNow.map((h) => [h.dbId, h.id]));
    await regroupAllFills(
      host,
      parsed.map((f) => ({
        memberEngineIds: f.members
          .map((m) => byDb.get(m.dbId))
          .filter((id): id is string => typeof id === 'string'),
      })),
    );
  };

  try {
    if (fillAction === 'generate') {
      if (grooveTracks.length === 0) {
        return {
          success: false,
          action,
          message: 'No drum groove to build fills from',
          error: 'No groove tracks',
          remediation: mkRemediation('validation_failed', {
            reason:
              'Fills borrow the kit sounds the groove already uses, and this scene has no sampled-drum tracks with roles.',
            fix: 'Generate a groove first with generate_drums, then retry drum_fills.',
          }),
        };
      }
      const rawCount = typeof params.count === 'number' ? Math.round(params.count) : 3;
      const count = Math.max(1, Math.min(4, rawCount));
      let generated = 0;
      const failures: string[] = [];
      for (let i = 0; i < count; i++) {
        try {
          const ctx = await buildCtx();
          await generateAndMaterializeFill(host, ctx);
          generated += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failures.push(msg);
          // Out of track slots — retrying cannot succeed.
          if (err instanceof FillGenerationError && msg.includes('track slots')) break;
        }
      }
      if (generated > 0) {
        await regroupFromScene();
      }
      if (generated === 0) {
        return {
          success: false,
          action,
          message: 'Fill generation failed',
          error: failures[failures.length - 1] ?? 'Unknown failure',
          remediation: mkRemediation('engine_unreachable', {
            reason: `No fill could be generated: ${failures.join(' | ')}`,
            fix: 'Check the groove has MIDI + roles, free a track slot if the scene is full, then retry.',
          }),
        };
      }
      const afterData = (await host.getAllSceneData(sceneId)) as Record<string, unknown>;
      const after = parseFills(afterData);
      return {
        success: true,
        action,
        message:
          `Generated ${generated} fill(s)` +
          (failures.length > 0 ? ` (${failures.length} failed — earlier fills stand)` : '') +
          '. One fill plays per loop pass, rotating; the groove always plays.',
        changes: { generated, failures, fills: describeFills(after) },
        nextSteps: [
          {
            description: 'Hear the rotation: play the scene and let it loop a few times',
            cli: 'sas run play_scene',
            mcp: { tool: 'play_scene', args: {} },
            priority: 'primary',
          },
          {
            description: 'List or manage the fills',
            cli: `sas run ${action} -p action=list`,
            mcp: { tool: action, args: { action: 'list' } },
            priority: 'secondary',
          },
        ],
      };
    }

    if (fillAction === 'regenerate' || fillAction === 'remove') {
      const selector = typeof params.fill === 'string' ? params.fill : '';
      if (selector.trim().length === 0) {
        return {
          success: false,
          action,
          message: `action=${fillAction} needs fill=<name or number>`,
          error: 'Missing fill selector',
          remediation: mkRemediation('validation_failed', {
            reason: 'No fill was specified.',
            fix: `Pass fill="2" or fill="Snare rush" — action=list shows the scene's fills.`,
          }),
        };
      }
      const resolved = resolveFillSelector(fillsNow, selector);
      if ('error' in resolved) {
        return {
          success: false,
          action,
          message: resolved.error,
          error: 'Fill not found',
          remediation: mkRemediation('unsupported_value', {
            reason: resolved.error,
            cli: `sas run ${action} -p action=list`,
            mcp: { tool: action, args: { action: 'list' } },
          }),
        };
      }

      if (fillAction === 'remove') {
        await deleteFill(
          host,
          sceneId,
          resolved.members
            .map((m) => ({ dbId: m.dbId, engineTrackId: engineByDb.get(m.dbId) ?? '' }))
            .filter((m) => m.engineTrackId.length > 0),
        );
        return {
          success: true,
          action,
          message: `Removed fill "${resolved.name}".`,
          changes: { removed: resolved.name },
        };
      }

      // regenerate
      const ctx = await buildCtx();
      const fresh = ctx.existingFills.find((f) => f.fillId === resolved.fillId) ?? resolved;
      const result = await regenerateFill(host, ctx, fresh, engineByDb);
      await regroupFromScene();
      return {
        success: true,
        action,
        message: `Regenerated fill "${result.name}" (${result.members.map((m) => m.role).join(' + ')}).`,
        changes: {
          name: result.name,
          sounds: result.members.map((m) => m.role),
        },
      };
    }

    return {
      success: false,
      action,
      message: `Unknown action "${fillAction}"`,
      error: 'Bad action',
      remediation: mkRemediation('unsupported_value', {
        reason: 'action must be one of generate | list | regenerate | remove.',
      }),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: 'Drum-fill operation failed',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `The fill operation failed: ${msg}`,
        fix: 'Retry; if it persists the audio engine or LLM gateway may be unreachable.',
      }),
    };
  }
};

// ---------------------------------------------------------------------------

const instrumentGenerate: SkillHandler = async (params, host) => {
  const action = 'plugin:@signalsandsorcery/instrument-generator:generate_instrument';
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
  if (prompt.length === 0) {
    return {
      success: false,
      action,
      message: 'generate_instrument requires a non-empty prompt',
      error: 'Empty prompt',
      remediation: mkRemediation('validation_failed', {
        reason: 'No instrument-part description was provided.',
        fix: 'Pass prompt="warm electric piano chords with gentle swing" — describe the instrument and the part.',
      }),
    };
  }
  const name =
    typeof params.name === 'string' && params.name.trim().length > 0
      ? params.name.trim()
      : `instrument-${Date.now()}`;

  // Resolve the library up-front. Missing pack / empty library → bail before
  // creating an orphan track (mirrors the panel's empty-library guard).
  const roots = await instrumentRoots(host);
  if (roots.length === 0) {
    return {
      success: false,
      action,
      message: 'No instrument samples are installed',
      error: 'Instrument pack missing',
      remediation: mkRemediation('sample_lib_not_indexed', {
        reason: `The instrument sample pack ("${INSTRUMENT_PACK.packId}") isn't installed.`,
        fix: 'Ask the user to install the instrument sample pack from the Instruments panel, then retry.',
      }),
    };
  }
  const library = await loadLibraries(host, roots);
  if (library.categories.length === 0) {
    return {
      success: false,
      action,
      message: 'The instrument library is empty',
      error: 'No categories',
      remediation: mkRemediation('sample_lib_not_indexed', {
        reason: 'The instrument pack is installed but contains no playable categories.',
        fix: 'Ask the user to reinstall the instrument sample pack from the Instruments panel.',
      }),
    };
  }

  let handle;
  try {
    handle = await host.createTrack({ name });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: 'Failed to create a track for the instrument part',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `Could not create a destination track (${msg}).`,
        fix: 'Check that a project is loaded and a scene is active (try sas_inspect_scene), then retry.',
      }),
    };
  }

  try {
    const musicalContext = await host.getMusicalContext();
    // Sibling awareness — mirrors the instrument PANEL's Generate wiring so
    // the system prompt's "compose to COMPLEMENT them" clause actually has
    // concurrent tracks to act on (this handler was historically blind).
    const generationContext = await host.getGenerationContext(handle.id);
    const concurrentBlock = formatConcurrentTracks(generationContext);
    const userPrompt = `${concurrentBlock ? `${concurrentBlock}\n\n` : ''}User request: "${prompt}"\n\nGenerate a pitched MIDI clip for a sample-based instrument that fits this context.`;
    const llmResult = await host.generateWithLLM({
      system: buildInstrumentSystemPrompt(library.categories),
      user: userPrompt,
      responseFormat: 'json',
    });

    const parsed = parseLLMInstrumentResponse(llmResult.content);
    if (!parsed || parsed.notes.length === 0) {
      throw new Error('LLM returned no valid notes');
    }

    // Pitched + polyphonic — no flatten, and keep overlaps (chords/dyads are
    // intentional; the sampler voice-allocates per note).
    const processed = await host.postProcessMidi(parsed.notes, {
      quantize: false,
      removeOverlaps: false,
    });
    await host.writeMidiClip(handle.id, buildClip(musicalContext, processed));

    const requested = parsed.category ?? '';
    const category = library.categories.includes(requested) ? requested : library.categories[0];
    try {
      await host.setTrackRole(handle.id, category);
    } catch (roleErr) {
      console.warn(
        '[plugin-skill] instrument setTrackRole failed:',
        roleErr instanceof Error ? roleErr.message : String(roleErr),
      );
    }

    let instrumentName: string | null = null;
    // Bias the instrument pick toward the desired timbre, matched against each
    // instrument's StableAudio prompt. Prefer the LLM's sonic descriptor; fall
    // back to the raw request. Empty prompts (legacy packs) / no overlap → random.
    const picked = pickInstrument(library, category, { query: parsed.sound ?? prompt });
    if (picked) {
      instrumentName = picked.displayName;
      try {
        await host.setTrackInstrumentSampler(handle.id, {
          name: picked.displayName,
          zones: picked.zones,
        });
        // The history is the only record of which instrument plays: Shuffle and the panel read it.
        await saveSound(host, host.getActiveSceneId(), handle.dbId, readSoundHistory(null), instrumentSound(picked), picked.displayName);
      } catch (samplerErr) {
        console.warn(
          '[plugin-skill] setTrackInstrumentSampler failed:',
          samplerErr instanceof Error ? samplerErr.message : String(samplerErr),
        );
      }
    }

    return {
      success: true,
      action,
      message: `Generated a "${category}" part (${processed.length} notes) on track "${name}"${instrumentName ? ` using "${instrumentName}"` : ''}.`,
      changes: {
        trackId: handle.id,
        trackName: name,
        category,
        instrument: instrumentName,
        noteCount: processed.length,
      },
      nextSteps: [
        {
          description: 'Swap in a different instrument (same category) if the user wants another sound',
          cli: `sas run plugin:@signalsandsorcery/instrument-generator:shuffle_instrument -p track="${name}"`,
          mcp: {
            tool: 'plugin:@signalsandsorcery/instrument-generator:shuffle_instrument',
            args: { track: name },
          },
        },
        {
          description: 'Add effects (reverb, delay, compression) to this track',
          cli: `sas run rack_apply_random_fx -p trackId="${name}"`,
          mcp: { tool: 'rack_apply_random_fx', args: { trackId: name } },
          priority: 'secondary',
        },
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await host.deleteTrack(handle.id);
    } catch (rollbackErr) {
      console.warn(
        '[plugin-skill] instrument rollback deleteTrack failed:',
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      );
    }
    if (isSignedOut(err)) {
      return {
        success: false,
        action,
        message: 'Instrument generation requires sign-in',
        error: msg,
        remediation: mkRemediation('engine_unreachable', {
          reason: 'The MIDI generator needs an authenticated session and none is available.',
          fix: 'Tell the user to sign in via the chat panel header, then retry.',
        }),
      };
    }
    return {
      success: false,
      action,
      message: 'Failed to generate instrument part',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `Instrument generation failed: ${msg}`,
        fix: 'Retry with a simpler prompt. If it persists, the audio engine or LLM gateway may be unreachable.',
      }),
    };
  }
};

// ---------------------------------------------------------------------------
// instrument-generator: shuffle_instrument
// ---------------------------------------------------------------------------

const instrumentShuffle: SkillHandler = async (params, host) => {
  const action = 'plugin:@signalsandsorcery/instrument-generator:shuffle_instrument';
  const selector = typeof params.track === 'string' ? params.track.trim() : '';
  if (selector.length === 0) {
    return {
      success: false,
      action,
      message: 'shuffle_instrument requires a track selector',
      error: 'Missing track',
      remediation: mkRemediation('validation_failed', {
        reason: 'No track was specified.',
        fix: 'Pass track="Keys" — a track name, or any natural selector like "the piano".',
      }),
    };
  }

  const resolved = await resolveSampleTrack(selector, action);
  if (!resolved.ok) return resolved.errorResult;

  const category = resolved.role;
  if (!category) {
    return {
      success: false,
      action,
      message: `Track "${resolved.trackName}" has no instrument category to shuffle within`,
      error: 'No category',
      remediation: mkRemediation('unsupported_value', {
        reason:
          'Instrument shuffle needs a category to pick a replacement from, and this track has none set.',
        fix: 'Run generate_instrument on this track first, or point at a track that was created by the Instruments plugin.',
      }),
    };
  }

  const roots = await instrumentRoots(host);
  if (roots.length === 0) {
    return {
      success: false,
      action,
      message: 'No instrument samples are installed',
      error: 'Instrument pack missing',
      remediation: mkRemediation('sample_lib_not_indexed', {
        reason: `The instrument sample pack ("${INSTRUMENT_PACK.packId}") isn't installed.`,
        fix: 'Ask the user to install the instrument sample pack from the Instruments panel.',
      }),
    };
  }
  const library = await loadLibraries(host, roots);
  const history = await readSavedSounds(host, resolved.sceneId, resolved.trackId);
  const idOf = (sound: { descriptor: unknown } | undefined): string | null => {
    const id = (sound?.descriptor as { instrumentId?: unknown } | null | undefined)?.instrumentId;
    return typeof id === 'string' ? id : null;
  };
  const tried = new Set(history.entries.map(idOf).filter((id): id is string => id !== null));
  const picked = pickNextInstrument(library, category, tried, idOf(history.entries[history.cursor]))?.picked;
  if (!picked && pickInstrument(library, category)) return onlyThisSound(action, `"${category}" instrument`, resolved.trackName);
  if (!picked) {
    return {
      success: false,
      action,
      message: `No instruments are available in category "${category}"`,
      error: 'Empty pool',
      remediation: mkRemediation('sample_lib_not_indexed', {
        reason: `The instrument pack has no instruments under "${category}".`,
        fix: 'Ask the user to (re)install the instrument sample pack from the Instruments panel.',
      }),
    };
  }

  try {
    await host.setTrackInstrumentSampler(resolved.trackId, {
      name: picked.displayName,
      zones: picked.zones,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: 'Failed to load the new instrument',
      error: msg,
      remediation: mkRemediation('engine_unreachable', {
        reason: `The engine rejected the instrument load (${msg}).`,
        fix: 'Retry; if it persists the audio engine may be unreachable.',
      }),
    };
  }

  await saveSound(host, resolved.sceneId, resolved.trackId, history, instrumentSound(picked), picked.displayName);

  return {
    success: true,
    action,
    message: `Loaded "${picked.displayName}" (${category}) on "${resolved.trackName}".`,
    changes: {
      trackId: resolved.trackId,
      trackName: resolved.trackName,
      category,
      instrument: picked.displayName,
    },
    nextSteps: [
      {
        description: 'Shuffle again if the user wants yet another instrument',
        cli: `sas run plugin:@signalsandsorcery/instrument-generator:shuffle_instrument -p track="${resolved.trackName}"`,
        mcp: {
          tool: 'plugin:@signalsandsorcery/instrument-generator:shuffle_instrument',
          args: { track: resolved.trackName },
        },
      },
    ],
  };
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * A skill's main-side registration: the orchestration handler plus its
 * default-surface visibility. `deferLoading` defaults to true (progressive
 * disclosure — reached via tool_search) to match stems/deck/fx; generation
 * skills opt in to the default surface with `deferLoading: false`.
 */
export interface SkillRegistration {
  handler: SkillHandler;
  /** When false, the skill is surfaced on the default tool list. Default true. */
  deferLoading?: boolean;
}

/**
 * (pluginId, skillId) → registration. Add an entry here when a plugin declares
 * a new skill via getSkills() and you want it reachable as a ToolRegistry tool.
 */
const HANDLERS: Record<string, SkillRegistration> = {
  '@signalsandsorcery/stems:generate_texture': { handler: stemsGenerate },
  '@signalsandsorcery/drum-generator:generate_drums': {
    handler: drumGenerate,
    deferLoading: false,
  },
  '@signalsandsorcery/drum-generator:shuffle_drum_sample': { handler: drumShuffle },
  '@signalsandsorcery/drum-generator:drum_fills': { handler: drumFills },
  '@signalsandsorcery/instrument-generator:generate_instrument': {
    handler: instrumentGenerate,
    deferLoading: false,
  },
  '@signalsandsorcery/instrument-generator:shuffle_instrument': { handler: instrumentShuffle },
  // J-t2v (S-871, D-499): Text2Voice's Sing, headless (the plugin's own singTextFromParams, feature-detected).
  '@signalsandsorcery/text2voice-generator:render_vocal_line': { handler: renderVocalLineSkill },
};

/** An action that comes with a panel that is being tried (main/trial-panels.ts). Called before the panels start. */
export function serveSkill(pluginId: string, skillId: string, registration: SkillRegistration): void {
  HANDLERS[`${pluginId}:${skillId}`] = registration;
  servePluginSkill(`plugin:${pluginId}:${skillId}`);
}

export function getSkillRegistration(
  pluginId: string,
  skillId: string,
): SkillRegistration | undefined {
  return HANDLERS[`${pluginId}:${skillId}`];
}
