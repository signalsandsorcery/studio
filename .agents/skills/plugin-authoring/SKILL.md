---
name: plugin-authoring
description: Write, port or extend S&S panel plugins and the plugin SDK. The 16-panel roster and its sibling repos, the GeneratorPlugin and PluginHost surfaces (host = core + 19 mixins), manifests and the SDK version gate, plugin_data scoping, secrets and presets tables, panel ordering, the security model, alt-tracks, and the add-a-track-role checklist. Use when working in any ../sas-*-plugin repo, sas-plugin-sdk, sas-plugin-template, or sas-app's plugin services.
---

# Plugin and SDK authoring

The always-loaded invariants live in `sas-app/CLAUDE.md` (§ Plugin SDK Architecture: sibling repos, rebuild-dist rule,
no back doors). Paths relative to `sas-app/` unless noted.

## The roster

`src/plugins/index.ts:52-304` registers 16 panels programmatically from each repo's `plugin.json` (chat and texture keep
it under `src/`): drum, instrument, synth, bass, ensemble, arpeggiator, pad, loops (`defaultEnabled: true`), animate,
mix-assets, stems, recorder, chat (id `chat-panel`; `/errantry/chat` needs it on), text2voice and freesound. Plugin availability follows
Settings → Plugins. Enabled = `plugin-enabled-store` row ?? `defaultEnabled`; order = `plugin_panel_order` row ??
`sortOrder`; one `PluginHostImpl` per plugin with its capabilities injected. `src/plugins/builtin/` is empty.

## Core concepts

- **GeneratorPlugin** (`sas-plugin-sdk/src/types/plugin-sdk.types.ts:588-610`): `activate(host)`, `deactivate`,
  `getUIComponent`, `getSettingsSchema`, optional `icon`, `minHostVersion`, `onSceneChanged`, `onContextChanged`;
  `generatorType` ∈ `midi | audio | sample | hybrid`.
- **PluginHost**: the scoped API handed to each plugin. Implementation = `PluginHostImplCore` + 19 mixins in
  `src/main/services/plugin-host-mixins/` (alt-tracks, animate, audio-clip, bus, credentials, external-app, freeze,
  host-services, instrument, midi, presets, progress-feedback, recording, samples, scene-context, scoped-data, stems,
  surge-gate, track-fx), composed in `src/main/services/plugin-host-impl.ts`. Plugins NEVER touch the engine, the DB or
  the renderer directly.
- **PluginRegistry** (`plugin-registry.ts`): lifecycle, ordering and the SDK compat gate
  `semver.gte(PLUGIN_SDK_VERSION, manifest.minHostVersion)` (`:137,268`); `DEFAULT_MAX_TRACKS_PER_PLUGIN = 16` (`:74`). Each
  plugin's `getSkills()` becomes deferred scene tools `plugin:<pluginId>:<skillId>` (meter-gated, `:150-166,214-240`).
- `plugin-loader.ts` discovers external plugins on disk; `plugin-installer.ts` clones them from GitHub. Shipped panels
  do not go through either.
- **SDK panel-core** (`sas-plugin-sdk/src/panel-core/`: `GeneratorPanelShell`, `useGeneratorPanelCore`, `useTransitionOps`,
  `alt-tracks`, `group-meta`, `fx-copy`, `surge-sound-adapter`) is the shared panel machinery (strip/bus, transition ops,
  Enter-to-generate): extend it rather than re-implementing per plugin. Start new plugins from `../sas-plugin-template`
  (a separate repo; pins the SDK one minor behind at times).

## Versions: one rule

- **The contract** is `PLUGIN_SDK_VERSION`, raised by hand for new or changed SDK surface. It stands in
  `sas-plugin-sdk/src/constants/sdk-version.ts` and, byte for byte the same, in `sas-app/src/shared/constants/sdk-version.ts`.
- **The package** (`sas-plugin-sdk/package.json`) has the same major and minor. Its patch runs ahead by design: the SDK
  repository's CI adds one on each publish. It refuses to publish while the changelog's first section is "Next".
- **The changelog's** newest numbered section is the contract's version. New surface goes under "Next" until it gets a number.
- **A bundled plugin's** `minHostVersion` is at most the contract's version. Raise it only when the plugin uses newer surface
  without a feature check.

Checked by `sas-app/src/shared/__tests__/sdk-version-rule.test.ts` and `sdk-copies.test.ts`. Recorder and chat declare the SDK
as `"*"` (file: in dev).

## Writing a plugin

```typescript
import type { GeneratorPlugin, PluginHost } from '@signalsandsorcery/plugin-sdk';

class MyPlugin implements GeneratorPlugin {
  readonly id = '@my/plugin'; readonly displayName = 'My Plugin'; readonly version = '1.0.0';
  readonly description = 'Example'; readonly generatorType = 'midi';
  private host: PluginHost | null = null;
  async activate(host: PluginHost) { this.host = host; /* host.createTrack(), host.writeMidiClip(), host.generateWithLLM(), host.getValidRoles() */ }
  async deactivate() { this.host = null; }
  getUIComponent() { return MyPanel; }
  getSettingsSchema() { return null; }
}
```

Real plugins import the published `@signalsandsorcery/plugin-sdk` (`../sas-plugin-sdk` via `file:`); the in-tree type
mirror is `src/shared/types/plugin-sdk.types.ts`. LLM calls name a ROLE (`LLM_MODEL.BEST` / `LIGHTWEIGHT`), never a model id.

## Key files (sas-app side)

| File | Purpose |
|---|---|
| `src/main/services/plugin-host-impl.ts` + `plugin-host-mixins/*` | the host |
| `src/main/services/plugin-registry.ts` | lifecycle, version gate, plugin skills |
| `src/main/services/plugin-data-service.ts` | scoped KV (`plugin_data`) |
| `src/main/services/plugin-preset-service.ts` | presets (`<userData>/plugin-presets`, one JSON file each) |
| `src/main/services/plugin-sort-order-store.ts` | panel order from `plugin_panel_order` (renderer fallback `DEFAULT_BUILTIN_PANEL_ORDER` in `LoopWorkstation.tsx`) |
| `src/main/ipc-plugin-management.ts` | enable/disable/order IPC |
| `src/renderer/components/PluginAccordionSection.tsx`, `PluginManagerPanel.tsx` | error boundary per panel; settings UI |
| `src/main/tools/plugin-host-coverage-ledger.ts` | every host method faces the agent or is excluded on purpose (guard test) |

## Plugin data storage

`plugin_data` scoped KV, `scope_id` uses `''` never NULL (SQLite treats NULLs as distinct in UNIQUE constraints):
`project` (`''`), `scene` (scene UUID), `global` (`''`). Tables: `plugins` (039; its `sort_order` is legacy, do not use),
`plugin_data` (045), `plugin_secrets` (046), `plugin_presets` (047), `plugin_panel_order` (076, the ONLY ordering source),
`track_alternatives` (080). Secrets and OAuth tokens are scoped per `plugin_id` (`plugin-host-mixins/scoped-data.ts`,
`credentials.ts`): plugin A cannot read plugin B's.

## Security model

Ownership: plugins modify only tracks they created (`assertOwned()`, `plugin-host-impl.ts:492-500`, `NOT_OWNED`; the
animate panel is the documented exception). Network needs `capabilities.network.allowedHosts` in the manifest (`:425-445`).
Track limit 16 per plugin per scene (`TRACK_LIMIT_EXCEEDED`). Reopen re-adopts tracks by `sasTrackId`
(`readoptTracksForActivePlugins`), never by name.

## Track roles

Call `host.getValidRoles()` at runtime (returns `LLM_PROMPT_ROLES`, 21 plural tokens such as `kicks`, `pads`, `808s`); the
SDK ships no static list. Canonical file `src/music-engine/constants/instrument-classification.ts`: `InstrumentType`
(23 literals incl. `unclassified`), `INSTRUMENT_LABELS`, `INSTRUMENT_ICONS`, `LLM_PROMPT_ROLES`, `LLM_PROMPT_ROLES_TUPLE`
(for `z.enum`), `NEUTRAL_INSTRUMENT_TYPES`/`NEUTRAL_ROLES`, `HARMONIC_INSTRUMENT_TYPES`, `ARRANGEMENT_ROLES`,
`PRESET_CATEGORY_TO_INSTRUMENT`, `DRUM_ROLES`, `BASS_ROLES`, `KICK_ROLES`, `isBassRole`/`isKickRole`,
`NOTE_OFF_CHOKED_DRUM_ROLES`, `normalizePluginRole`, `classifyInstrumentFromPrompt`, `toInstrumentType`.

Adding a role: 1) the `InstrumentType` literal; 2) `INSTRUMENT_LABELS` + `INSTRUMENT_ICONS`; 3) the same literal in
`LLM_PROMPT_ROLES_TUPLE` (the consistency test catches drift); 4) percussive → `NEUTRAL_INSTRUMENT_TYPES`, harmonic →
`HARMONIC_INSTRUMENT_TYPES`; 5) a `PRESET_CATEGORY_TO_INSTRUMENT` entry if Surge presets exist; 6) nothing else: derived
constants follow. Migration 056 normalised legacy singular forms in the (now retired) music DB.

## Alt-tracks (alternatives that rotate instead of stacking)

Opt a panel in with `features: { altTracks: true }` (`sas-plugin-sdk/src/panel-core/adapter.types.ts:139`; synth is the
first consumer). Membership is host state on the track rows (`tracks.alt_group_id` / `alt_group_order`, Migration 080),
not scene `plugin_data`, so the arranger can consume it. Host methods (all optional, shell feature-gates on their presence):
`groupTrackAlternatives(members)` (2.66.0 flat ids; 3.10.0 also accepts units, `ReadonlyArray<string | readonly string[]>`),
`removeTrackAlternative(trackId, { unit? })`, `setAltGroupPinned(groupId, pinned)`, `getAltGroupPinStates()`. v1 groups are
same-panel only. UI comes from the shell (`AltTrackGroup` bracket row, `TrackAlternativesSection` in the FX drawer); the
audible-member dot derives from runtime mute state via `onTrackStateChange`. Playback side: skill `deck-playback`.

## Transition Designer

Lives in panel-core (`useGeneratorPanelCore.tsx:822-827`, `GeneratorPanelShell.tsx:579-581`); synth, bass and pad enable it
by the shell flag, drum, instrument and loops import `TransitionDesigner` directly, ensemble and arpeggiator opt out.
Details: skill `transitions`.

## Gotchas

- Stale dist: `npm run build` in the SDK or plugin repo after editing `src/`; sas-app consumes `dist/`.
- Review the app-facing PluginHost contract and affected panel callers before changing the SDK. See the
  [architecture overview](../../../ARCHITECTURE.md#plugin-boundary). Maintainers handle publication.
- One jest at a time across the monorepo (shared SQLite constraints).
- Never open a back door through the host: extend the SDK, report BLOCKED with the surface you need.
- Follow [docs/UI-STYLE-GUIDE.md](../../../docs/UI-STYLE-GUIDE.md) (skill `ui-style`) for panel and SDK text colors (`text-sas-text` White, `text-sas-muted` Grey, `text-sas-brass`/`text-sas-accent` Brass, `text-sas-jade` Green, `text-sas-danger` Red; dark `text-sas-bg` on solid accent fills; no raw Tailwind `text-white`/`text-gray-*`/`text-green-*`/`text-amber-*`/`text-red-*`).
