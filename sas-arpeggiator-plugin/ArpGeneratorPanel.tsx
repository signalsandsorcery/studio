/**
 * Arp panel — a thin GeneratorPanelAdapter over the SDK panel-core (the
 * ensemble plugin's container with a different brain). One voice-group per
 * arp: the anchor (voice 0) carries the prompt; the group header adds the
 * three explicit intent controls — voice count (1-4), rate (1/4, 1/8, 1/16)
 * and split (vertical / horizontal) — persisted in scene-data under the
 * anchor (`track:<anchorDbId>:arpConfig`).
 *
 * Per-voice sound choice stays mechanical: every voice carries the 'arp'
 * role and its actual register drives shufflePreset's category pick,
 * exactly like every other generator.
 */

import React, { useMemo, useState } from 'react';
import type {
  PluginUIProps,
  PluginHost,
  PluginTrackHandle,
  GeneratorPanelAdapter,
  GeneratorTrackState,
  GroupRenderContext,
  ResolvedTrackGroup,
} from '@signalsandsorcery/plugin-sdk';
import {
  StopGeneratingButton,
  GeneratorPanelShell,
  useGeneratorPanelCore,
  createSurgeSoundAdapter,
  ConfirmDialog,
  GroupCollapseChevron,
  parseLLMNoteResponse,
  promptEnterToGenerate,
  useRegenerateGuard,
  useSceneRecord,
  inOneEdit,
} from '@signalsandsorcery/plugin-sdk';
import {
  ARP_RATES,
  ARP_SPLITS,
  ARP_MIN_VOICES,
  ARP_MAX_VOICES,
  buildArpSystemPrompt,
  type ArpRate,
  type ArpSplit,
} from './src/arp-core';
import {
  ARP_CONFIG_KEY,
  ARP_VOICE_META_KEY,
  asArpConfig,
  arpGroupIsComplete,
  arpVoiceGroupSpec,
  normalizeRate,
  normalizeSplit,
  stampArpAnchor,
  type ArpVoiceMeta,
} from './src/arp-voice-meta';
import {
  generateArp,
  ARP_MAX_TRACKS,
  DEFAULT_VOICE_COUNT,
  DEFAULT_RATE,
  DEFAULT_SPLIT,
} from './src/arp-generation';
import { prepareVoiceRemoval } from './src/remove-voice';

const ESTIMATED_GENERATION_MS = 15000; // one small cell call + a possible retry

/** What the group's controls show before anything is stored, and how they show what is. */
const FIRST_CONFIG = { voiceCount: DEFAULT_VOICE_COUNT, rate: DEFAULT_RATE as ArpRate, split: DEFAULT_SPLIT as ArpSplit, linkSounds: false };
function headerConfig(stored: unknown): typeof FIRST_CONFIG | null {
  const cfg = asArpConfig(stored);
  return cfg && {
    voiceCount: Math.max(ARP_MIN_VOICES, Math.min(ARP_MAX_VOICES, cfg.voiceCount)),
    rate: normalizeRate(cfg.rate, DEFAULT_RATE),
    split: normalizeSplit(cfg.split, DEFAULT_SPLIT),
    linkSounds: cfg.linkSounds === true,
  };
}

// ============================================================================
// Group row — header (prompt + voices + rate + split + Generate + M/S/✕),
// voice rows
// ============================================================================

function ArpVoiceGroupRow({
  group,
  ctx,
}: {
  group: ResolvedTrackGroup<ArpVoiceMeta, GeneratorTrackState>;
  ctx: GroupRenderContext;
}): React.ReactElement {
  const anchor = group.members.find((m) => m.meta.voiceIndex === 0) ?? group.members[0];
  const anchorTrack = anchor.track;
  const scene = ctx.services.activeSceneId;
  const host = ctx.services.host;
  const configKey = ctx.services.trackDataKey(anchor.dbId, ARP_CONFIG_KEY);

  const [confirmDelete, setConfirmDelete] = useState(false);

  // A generation can rewrite the stored settings (hints on the first run): they are read again when the group changes.
  const [{ voiceCount, rate, split, linkSounds }, changeConfig] = useSceneRecord(host, scene, configKey, headerConfig, FIRST_CONFIG, group.members.length);

  const memberEngineIds = group.members.map((m) => m.track.handle.id);
  const allMuted = group.members.every((m) => m.track.runtimeState.muted);
  const anySolo = group.members.some((m) => m.track.runtimeState.solo);
  const isGenerating = group.members.some((m) => m.track.isGenerating);
  const generateDisabled = isGenerating || !anchorTrack.prompt.trim();

  // The group Generate drives the anchor directly (never through TrackRow), so
  // it carries its own overwrite guard: one press rewrites EVERY voice.
  const regenerate = useRegenerateGuard({
    hasMidi: anchorTrack.hasMidi,
    onGenerate: () => ctx.handlers.generate(anchorTrack.handle.id),
    subject: 'The arp',
    detail: `All ${group.members.length} ${
      group.members.length === 1 ? 'voice is' : 'voices are'
    } rewritten from the new pattern.`,
    testIdPrefix: `arp-group-regenerate-confirm-${group.groupId}`,
  });

  // Per-voice delete (TrackRow's own ConfirmDialog gates the click): scene-data
  // surgery first — config shrink, anchor handoff when voice 0 goes — then the
  // track + key scrub. Abort on surgery failure so the group is never left
  // half-re-pointed with the voice already gone.
  const handleVoiceDelete = (member: (typeof group.members)[number]): void => {
    void inOneEdit(host, async (edit) => {
      try {
        if (scene) {
          await prepareVoiceRemoval({
            host,
            edit,
            sceneId: scene,
            keyFor: ctx.services.trackDataKey,
            members: group.members.map((gm) => ({ dbId: gm.dbId, meta: gm.meta })),
            deletedDbId: member.dbId,
          });
        }
      } catch (err) {
        host.showToast('error', 'Failed to delete voice', err instanceof Error ? err.message : String(err));
        return;
      }
      await ctx.deleteGroup(
        [{ engineId: member.track.handle.id, dbId: member.dbId }],
        [ARP_VOICE_META_KEY, ARP_CONFIG_KEY, 'prompt', 'soundHistory', 'role', 'groupUi'],
        edit,
      );
    });
  };

  return (
    <div
      data-testid={`arp-group-${group.groupId}`}
      className="rounded-sm border border-sas-border bg-sas-panel-alt overflow-hidden"
      style={{ borderLeftColor: '#06B6D4', borderLeftWidth: '3px' }}
    >
      <div data-group-head className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 px-2 py-1.5 border-b border-sas-border">
        <GroupCollapseChevron collapsed={ctx.collapsed} onToggle={ctx.onToggleCollapse} what="arp" />
        <span className="text-[9px] uppercase tracking-wide text-sas-muted whitespace-nowrap">
          Arp · {group.members.length} {group.members.length === 1 ? 'voice' : 'voices'}
        </span>
        <input
          data-group-prompt
          enterKeyHint="go"
          type="text"
          value={anchorTrack.prompt}
          placeholder="Describe the arp…"
          onChange={(e) => ctx.handlers.promptChange(anchorTrack.handle.id, e.target.value)}
          onKeyDown={promptEnterToGenerate(regenerate.request, generateDisabled)}
          className="flex-1 min-w-[140px] sm:min-w-0 bg-sas-panel border border-sas-border rounded-sm px-2 py-0.5 text-xs text-sas-text placeholder:text-sas-muted/60 focus:border-sas-accent focus:outline-none"
          data-testid="arp-group-prompt"
        />
        <select
          value={voiceCount}
          onChange={(e) => {
            const next = parseInt(e.target.value, 10);
            changeConfig({ voiceCount: next });
          }}
          title="Voices"
          className="text-xs bg-sas-panel border border-sas-border rounded-sm px-1 py-0.5 text-sas-text"
          data-testid="arp-voice-count"
        >
          {Array.from({ length: ARP_MAX_VOICES - ARP_MIN_VOICES + 1 }, (_, i) => ARP_MIN_VOICES + i).map((n) => (
            <option key={n} value={n}>{n} {n === 1 ? 'voice' : 'voices'}</option>
          ))}
        </select>
        <select
          value={rate}
          onChange={(e) => {
            const next = e.target.value as ArpRate;
            changeConfig({ rate: next });
          }}
          title="Rate"
          className="text-xs bg-sas-panel border border-sas-border rounded-sm px-1 py-0.5 text-sas-text"
          data-testid="arp-rate"
        >
          {ARP_RATES.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
        <select
          value={split}
          onChange={(e) => {
            const next = e.target.value as ArpSplit;
            changeConfig({ split: next });
          }}
          title="Split — vertical: pitch bands per voice; horizontal: alternating bars per voice"
          className="text-xs bg-sas-panel border border-sas-border rounded-sm px-1 py-0.5 text-sas-text"
          data-testid="arp-split"
        >
          {ARP_SPLITS.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <button
          onClick={() => {
            const next = !linkSounds;
            changeConfig({ linkSounds: next });
          }}
          title={
            linkSounds
              ? 'Apply All is ON — Shuffle, History restore and Import on any voice apply the same sound to every voice'
              : 'Apply All — apply sound changes (Shuffle / History / Import) on any voice to all voices together'
          }
          className={`px-1.5 py-0.5 text-[10px] font-bold rounded-sm border transition-colors whitespace-nowrap ${
            linkSounds
              ? 'bg-sas-accent/20 border-sas-accent text-sas-accent'
              : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent'
          }`}
          data-testid="arp-link-sounds"
        >
          🔗 All
        </button>
        {isGenerating ? (
          <StopGeneratingButton onStop={() => ctx.handlers.stopGenerating(anchorTrack.handle.id)} />
        ) : (
          <button
            data-group-make
            onClick={regenerate.request}
            disabled={generateDisabled}
            title={
              anchorTrack.hasMidi
                ? 'Regenerate the whole arp — replaces the current MIDI'
                : 'Generate the whole arp'
            }
            className={`px-2 py-0.5 text-[10px] font-medium rounded-sm border transition-colors ${
              generateDisabled
                ? 'bg-sas-panel border-sas-border text-sas-muted/50 cursor-not-allowed'
                : 'bg-sas-accent/10 border-sas-accent/30 text-sas-accent hover:bg-sas-accent/20'
            }`}
            data-testid="arp-generate"
          >
            Generate
          </button>
        )}
        <button
          data-group-tool
          onClick={() => ctx.setGroupMute(memberEngineIds, !allMuted)}
          title="Mute group"
          aria-pressed={allMuted}
          className={`px-1.5 py-0.5 text-[10px] font-bold rounded-sm border transition-colors ${
            allMuted
              ? 'bg-sas-danger/20 border-sas-danger/40 text-sas-danger'
              : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent'
          }`}
        >
          M
        </button>
        <button
          data-group-tool
          onClick={() => ctx.setGroupSolo(memberEngineIds, !anySolo)}
          title="Solo group"
          aria-pressed={anySolo}
          className={`px-1.5 py-0.5 text-[10px] font-bold rounded-sm border transition-colors ${
            anySolo
              ? 'bg-sas-brass/20 border-sas-brass/40 text-sas-brass'
              : 'bg-sas-panel border-sas-border text-sas-muted hover:border-sas-accent'
          }`}
        >
          S
        </button>
        <button
          data-group-tool
          onClick={() => setConfirmDelete(true)}
          title="Delete arp"
          className="px-1.5 py-0.5 text-[10px] rounded-sm border border-sas-border text-sas-muted hover:border-sas-danger/60 hover:text-sas-danger transition-colors"
        >
          ✕
        </button>
      </div>

      {!ctx.collapsed && (
        <div className="p-1 space-y-1">
          {group.members.map((m) =>
            ctx.renderDefaultTrackRow(m.track, {
              // The prompt field shows the MECHANICAL voice label ("top band",
              // "even bars"); the arp intent lives on the group header (the
              // anchor's prompt key). Per-voice generate/copy are off (the
              // group owns those). Delete IS per-voice: it shrinks the group
              // (and the stored voice count) instead of regenerating.
              prompt: m.meta.label || 'arp voice',
              onPromptChange: undefined,
              onGenerate: undefined,
              onCopy: undefined,
              onDelete: () => handleVoiceDelete(m),
              linkedSoundHint:
                linkSounds && group.members.length > 1
                  ? `🔗 Sound changes apply to all ${group.members.length} parts`
                  : undefined,
              // One-shot sync — the only propagation control that works for
              // patches picked inside a custom plugin's own editor.
              onSyncSoundToGroup:
                linkSounds && group.members.length > 1
                  ? () => ctx.handlers.syncSoundToGroup(m.track.handle.id)
                  : undefined,
            }),
          )}
        </div>
      )}

      {confirmDelete && (
        <ConfirmDialog
          open={confirmDelete}
          title="Delete arp?"
          message={`Removes all ${group.members.length} voice tracks of this arp.`}
          confirmLabel="Delete"
          onConfirm={() => {
            setConfirmDelete(false);
            void ctx.deleteGroup(
              group.members.map((m) => ({ engineId: m.track.handle.id, dbId: m.dbId })),
              [ARP_VOICE_META_KEY, ARP_CONFIG_KEY, 'prompt', 'soundHistory', 'role', 'groupUi'],
            );
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
      {regenerate.dialog}
    </div>
  );
}

// ============================================================================
// Adapter + panel
// ============================================================================

function createArpGeneratorAdapter(host: PluginHost): GeneratorPanelAdapter<ArpVoiceMeta> {
  const surgeSound = createSurgeSoundAdapter(host);
  return {
    identity: {
      familyKey: 'arp',
      familyLabel: 'Arp',
      trackNamePrefix: 'arp',
      logTag: 'ArpGeneratorPanel',
      accentColor: '#06B6D4',
      transitionAccentColor: '#0E7490',
      placeholderAccentColor: '#67E8F9',
      maxTracks: ARP_MAX_TRACKS,
      estimatedGenerationMs: ESTIMATED_GENERATION_MS,
      addTrackLabel: 'Add Arp',
    },
    features: {
      instrumentPicker: true,
      bulkComposePlaceholders: false,
      exportMidi: true,
      transitionDesigner: false,
      importTracks: false,
      // Bus-strip DSP clusters (DUCK + WOB): kick-derived sidechain pump
      // (ghost grids work with no kicks) and tempo-locked motion — filter
      // wobble, amp gate/tremolo, auto-pan. Rendered per-sample in the
      // engine, identical live and bounced.
      busSidechain: true,
      busMotion: true,
    },
    createTrackOptions: () => ({ loadSynth: true }), // the host's built-in synth
    applyPortedTrackSound: async (handle: PluginTrackHandle, _role, _source, edit = host) => {
      try {
        await edit.shufflePreset(handle.id);
      } catch {
        /* non-fatal */
      }
    },
    // Every newborn track is anchored as a voice-group of ONE so the header
    // controls (voices / rate / split) are visible BEFORE the first generation.
    onTrackCreated: async (handle, ctx) => {
      await stampArpAnchor(ctx.host, ctx.activeSceneId, ctx.trackDataKey, handle.dbId);
    },
    // The core's generic path wants a system prompt; the real generation goes
    // through generateArp (schema-forced tools call), so this is only a sane
    // fallback shape.
    buildSystemPrompt: () =>
      buildArpSystemPrompt({
        voiceCount: DEFAULT_VOICE_COUNT,
        rate: DEFAULT_RATE,
        split: DEFAULT_SPLIT,
        bars: 4,
      }),
    parseNotesResponse: parseLLMNoteResponse,
    sound: {
      ...surgeSound,
      // 🔗 Apply All: ALL linked siblings of a voice, or null when the
      // group's toggle is OFF / the track is loose. The core filters per
      // broadcast kind (preset blobs go only to same-instrument siblings;
      // Pick-tab instrument swaps go to everyone).
      broadcastTargets: async (track, services) => {
        const scene = services.activeSceneId;
        if (!scene) return null;
        const groups = services.resolvedGroups<ArpVoiceMeta>(ARP_VOICE_META_KEY);
        const group = groups.find((g) => g.members.some((m) => m.dbId === track.handle.dbId));
        if (!group || group.members.length < 2) return null;
        const anchor = group.members.find((m) => m.meta.voiceIndex === 0) ?? group.members[0];
        const raw = await host
          .getSceneData(scene, services.trackDataKey(anchor.dbId, ARP_CONFIG_KEY))
          .catch(() => null);
        if (asArpConfig(raw)?.linkSounds !== true) return null;
        return group.members.map((m) => ({
          engineId: m.track.handle.id,
          dbId: m.dbId,
          label: m.meta.label || m.track.handle.name,
        }));
      },
    },
    shuffle: {
      shuffle: async (track, excludeNames) => {
        const result = await host.shufflePreset(track.handle.id, excludeNames, {
          description: track.prompt,
        });
        return { appliedName: result.presetName };
      },
      shuffleSimilar: async (track, excludeNames) => {
        const result = await host.shufflePreset(track.handle.id, excludeNames, {
          description: track.prompt,
          mode: 'similar',
        });
        return { appliedName: result.presetName };
      },
      isExhaustedError: (err) =>
        /no presets available/i.test(err instanceof Error ? err.message : String(err)),
    },
    generation: { generate: generateArp },
    groupExtensions: [
      {
        ...arpVoiceGroupSpec,
        isComplete: arpGroupIsComplete,
        renderGroup: (group, ctx) => <ArpVoiceGroupRow group={group} ctx={ctx} />,
      },
    ],
  };
}

export function ArpGeneratorPanel(props: PluginUIProps): React.ReactElement {
  const adapter = useMemo(() => createArpGeneratorAdapter(props.host), [props.host]);
  const core = useGeneratorPanelCore({ ui: props, adapter: adapter as GeneratorPanelAdapter });
  return <GeneratorPanelShell core={core} />;
}

export default ArpGeneratorPanel;
