# Track External FX — third-party VST3/AU inserts on individual tracks

Status: SHIPPED (SDK 2.39.0; the ONLY per-track FX surface since SDK 3.0.0 —
the six built-in FX toggles were removed from the product, and the
engine strips legacy built-in nodes from projects on load)

The track-level sibling of the panel mix-bus FX chain (`docs/panel-bus.md`).
Every generator panel's track drawer FX tab is the **3RD-PARTY FX** section:
scanned VST3/AU effects as inserts on that one track, placed before its
Volume & Pan, with chips (bypass dot / name-opens-native-editor / remove) and
the same picker grid the bus strip uses.

## Architecture

```
TrackDrawer FX tab
  └─ TrackExternalFxSection (SDK, self-contained: host + trackId)
       └─ useTrackExternalFx (SDK hook: fetch/mutate/reload)
            └─ host.getTrackExternalFx / loadTrackExternalFx / …   (5 methods)
                 └─ plugin-host-mixins/track-fx.ts   (assertOwned + PluginError + save)
                      └─ track-external-fx-service.ts (ONE implementation)
                           └─ engine plugin.* RPCs (load/list/setEnabled/raw state/editor)
dsl_fx_* / fx_rack_* agent tools ────────────────┘ (same service for blob refresh)
```

- **No new engine RPCs.** `plugin.load` (inserts before Volume & Pan),
  `plugin.list`, `plugin.setEnabled`, `plugin.remove`,
  `plugin.getRawState`/`setRawState`, `plugin.showEditor` already cover
  everything; the panel-bus RPCs were bus-scoped wrappers over the same
  machinery.
- **Classification**: an entry in `plugin.list` is an *external FX* when its
  `type !== 'internal'`, it is not in the scan cache's instrument set
  (`pluginScanCache.getInstrumentPluginIdSet()`), and it is not an unknown
  external sitting at the chain head of an instrument-bearing (non-audio)
  track. Built-ins (FX toggles, Volume & Pan, Level Meter) are excluded by
  type; the picker offers `getAvailableFx()` (isSynth === false) only, and
  `loadTrackExternalFx` refuses instrument pluginIds outright.

## Persistence (the durable blob)

`plugin_data` row, neutral namespace `sas.track-fx` (the insert belongs to the
track, not to whichever panel renders it):

- scope `scene` / scope_id = the track's `scene_id` (project scope when null)
- key `track:<dbTrackId>:externalFx` — rides the `.sasproj` `track:<id>:*` key
  scheme (the legacy import that remapped it was removed in #591 C)
- value `{ version: 1, fx: [{ pluginId, name, enabled, rawState? }] }`

Sources-of-truth contract mirrors the bus (docs/panel-bus.md §3): the `.sas`
edit file owns chain STRUCTURE natively; the blob owns **raw plugin state
re-apply** and is the **rebuild source** after a `.sasproj` import.
`rawState` is the plugin's own `getStateInformation()` blob captured via the
raw path, because the engine's ValueTree route corrupts raw VST3 patches (the
Diva/Serum lesson — `apply-plugin-state.ts`).

Convergence rules (`ensureTrackExternalFx`, runs on every list read):

1. Once per session per track: pair blob entries to live inserts by pluginId
   in order → re-apply `rawState` to pairs (ADOPT); load blob entries the
   chain is missing, with state + enabled flag (REBUILD — `.sasproj` import
   or crash-before-save).
2. Every read + after every mutation: re-capture the blob from the live chain
   (`refreshTrackExternalFxBlob`) so native-editor tweaks persist and removed
   inserts never resurrect.
3. Tracks with no DB row (engine-only orphans) still work — persistence is
   simply skipped.

## Agent parity

No new tools. The existing rack tools are the twins, and every mutating one
now refreshes the same blob (`refreshTrackExternalFxBlobSafe`):

| Host method | Agent twin(s) |
|---|---|
| `getTrackExternalFx` | `fx_list_plugins` (full-rack superset) |
| `loadTrackExternalFx` | `fx_add_plugin` (builtIn=false) |
| `removeTrackExternalFx` | `fx_remove_plugin`, `dsl_fx_remove` |
| `setTrackExternalFxEnabled` | `fx_set_bypass`, `dsl_fx_set_bypass` |
| `showTrackExternalFxEditor` | excluded: `panel-ui` (ear/eye-driven; `fx_set_param` is the agent path) |

`dsl_fx_set_param` / `fx_set_param` also refresh the blob (param tweaks change
raw state). Ledger entries live in `plugin-host-coverage-ledger.ts`.

## Panel wiring

One prop: `externalFxHost={host}` on the SDK `TrackRow` (forwards to
`TrackDrawer` → renders the self-contained section). Feature-gated inside the
section (`typeof host.getTrackExternalFx === 'function'`), so panels pass it
unconditionally and stay compatible with pre-2.39 hosts.

- Shell panels (synth, bass): wired ONCE in `GeneratorPanelShell.buildRowProps`.
- Bespoke panels: drum, instrument, loops (TrackRow prop), stems
  (`AudioTrackRow` renders `TrackExternalFxSection` directly inside its own
  FX drawer), recorder (take rows).

## Tests

| Suite | Coverage |
|---|---|
| `src/main/services/__tests__/track-external-fx.test.ts` | classification, blob capture, ADOPT-once, REBUILD, mutation honesty, ownership, per-track scoping (real SQLite; engine + scan cache mocked) |
| `src/plugins/sdk/__tests__/TrackExternalFxSection.test.tsx` | section render/chips/picker/mutations + TrackDrawer integration (SDK source, mock host) |
| `src/main/__tests__/plugin-host-coverage.test.ts` | ledger classification of the 5 new host methods |

## Known limits (v1)

- Insert REORDERING is not exposed (chips render in chain order; rebuild
  order = blob order at the chain tail).
- Rebuild-after-import places inserts at the chain tail (before Volume & Pan)
  rather than their original slot among built-ins.
- Session adopt guard is in-memory; an engine crash-restart mid-session skips
  the raw-state re-replay until the next app launch (same semantics as the
  panel bus).
- Sample/audio-track blobs key off `sample_tracks`/`audio_tracks` row ids;
  the `.sasproj` import remap covers `tracks` ids, so loops/stems insert
  rebuild after import is best-effort.
