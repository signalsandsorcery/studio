---
name: arranger
description: The arrangement system across repos. sas-arranger packages (contract ops engine + export contract + brain + arranger-ui timeline + web SPA), the desktop's two embeds (the local ArrangementPane over the engine core's arrangement document and transport, and the Cloud tab iframe with its sas-arranger:* postMessage protocol), the gateway sync API with its exact contract-version gate (409 update_required; the desktop no longer syncs), the three vendored bundles, the public export-contract mirror. Use when touching the contract, brain, arranger-ui, the web app, ArrangementPane/ArrangerPanel, arrangement tools, the core export, or before any contract version bump.
---

# The arranger: contract, brain, editor, cloud

Paths are relative to the Studio checkout. [sas-arranger](../../../sas-arranger/) uses npm workspaces.

## 1. Packages and the three versions

| Package | What | Version constant | Consumed by |
|---|---|---|---|
| `packages/contract` `@signalsandsorcery/arranger-contract` | wire types, block-time math, the `ArrangementDoc` ops engine, lowering, geometry, clipboard, takes; dual ESM+CJS dist | `CONTRACT_VERSION` `src/version.ts:11` = `package.json` version (0.11.0 today) | sas-app (`file:` dep), gateway (`vendor/contract.mjs`), web |
| `packages/contract/export` | the export contract: `SPEC.md`, `CHANGELOG.md`, JSON schemas (`schema/schemas.mjs` generates them), fixtures, the reader package `@signalsandsorcery/arrangement-export` (bin `sas-export`) | `EXPORT_VERSION` `src/export.ts:29` (1.2.0 today), `EXPORT_SCHEMA` `:26` | sas-app exporter, docs page, public mirror |
| `packages/generator` (the brain) | arrangement generation, remix, matrix prompts, duels; node-only CLI (`src/cli.ts`) | `BRAIN_VERSION` `src/generate.ts:30` | gateway (`vendor/generator.mjs`) |
| `packages/ui` `@signalsandsorcery/arranger-ui` | `ArrangerTimeline`, `ArrangementGrid`, `Waveform`, `WaveEditor`; host capability flags `ArrangerCapability` (`src/editor/ArrangerTimeline.tsx:171-200`: insert, library, move, copy, link, resize, delete, makeUnique, paint, fade, gain, label, newLayers, treatments (opt-in), mute, loop, restore, trim) | package version | sas-app `ArrangementPane`, web |
| `packages/web` | Vite + React SPA (Clerk, TanStack Query, Web Audio); routes `/`, `/p/:projectId`, `/p/:projectId/arrangement`, `/p/:projectId/a/:arrangementId`, public `/s/:token` (`src/App.tsx`); host-embed protocol `src/embed.ts` (`?embed=host`) | — | served by the gateway at `/arranger` |

Commands: `npm test` (vitest in all four packages; contract also `tsc -p export/reader`), `npm run typecheck`,
`npm run build` is the full gate. Export goldens regenerate with `UPDATE_GOLDEN=1` plus `node export/schema/schemas.mjs`.
The prod Clerk instance is domain-locked, so `vite dev` of the web app cannot sign in (`sas-arranger/README.md`).

## 2. Release coupling: a contract bump is one coordinated step

The gateway's sync API demands an EXACT contract version match (`sas-gateway/app/routes/arranger_sync.py:128-136`,
`_require_version`) and answers 409 `update_required` otherwise (the web app is its client today: the desktop's own
cloud sync was removed in S-591C, see §4). So never land a contract bump on the shared tree alone. The pin set:

1. `packages/contract/src/version.ts` = `packages/contract/package.json`.
2. gateway `KNOWN_OPS` (`app/services/arranger/sync_validation.py:62`) for new ops; `fly.toml` `ARRANGER_CONTRACT_VERSION`;
   `docs/deploy-local-arranger-sync.md`; `scripts/local_e2e_gateway.sh` `EXPECTED_CONTRACT` (guarded by
   `tests/test_deploy_config.py`).
3. app mirrors (hand-kept, parity-tested): `sas-app/src/main/services/arranger/arrangement-catalog.ts`, `stem-rhythm.ts`;
   the export sidecar's fields (`arrangement-export-sidecar.ts`, exportVersion 1.1.0; no app test pins the version string).
   The legacy Ableton exporter and its mirror were removed. Ableton hand-off is unavailable on Core.
4. Bundles: `bash sas-gateway/contract_cli/build.sh` → `vendor/contract.mjs`; the gateway Docker build refuses without it.
5. Keep the arranger, gateway and app pins in step. Qualify a compatible gateway before a dependent app release.
   Deployment and release follow separately maintained producer procedures.
6. Afterwards: docs page `signals-and-sorcery-docs/src/contract/arrangement-export` is GENERATED from `SPEC.md` (never
   hand-edit); public mirror republish via `scripts/mirror-export-contract.mjs` → github `signalsandsorcery/sas-arrangement-export-contract`
   with maintainer approval. Web ruler capabilities use the web app's edit flags.

A brain change bumps `BRAIN_VERSION` and needs `npm run bundle` in
`packages/generator` → `sas-gateway/vendor/generator.mjs`; the web app needs `npm run bundle:gateway` in `packages/web` →
`sas-gateway/vendor/webapp` (`ARRANGER_BASE=/arranger/`). All three vendor artifacts are gitignored deploy inputs.

## 3. The desktop's two embeds

- **Arrangement row** (bottom row of `DeckRows`): `sas-app/src/renderer/components/arranger/ArrangementPane.tsx` mounts
  `ArrangerTimeline` from the `arranger-ui` `file:` package and passes `ARRANGER_CAPABILITIES` (and `_LIVE`). The document
  and its playback live in the ENGINE CORE: the core keeps the arrangement document (`arrangement.getDoc/applyOps/undo/
  redo/undoRemoteBatch` through `src/audio-engine/arrangement-doc-client.ts` + `arrangement-doc-rpc.ts`) and cues an
  arrangement of it by id (`arrangement.play/stop/setPosition/getState/setLoopRange/renderStart…`,
  `src/audio-engine/engine-mixins/arrangement.ts`); there is no plan in the core (ADR 0008 D3: `arrangement.build/patch/
  clear` and the plan mix-mirror methods are dropped). The main side: `src/main/services/core-arrangement-pane.ts` (the
  pane's IPC through `toolRunner`), `core-arrangement-ipc.ts`, `core-arrangement-store.ts` (`openCoreArrangementStore`, the
  edit tools' store), `core-arrangement-doc.ts`, `core-arrangement-transport.ts`, `core-arrangement-remote.ts`; tool handlers
  `src/main/tools/core/core-arrangement-handlers.ts`, `core-arrangement-edit-handlers.ts`, and `core-transport-handlers.ts`
  (play / export: `arrangement_export` writes the export contract through `arranger/arrangement-export-score.ts` +
  `arrangement-export-sidecar.ts`; `stempack-export.ts`). Sidecars: `useArrangementEditor.ts`, `levels-store.ts`,
  `playhead-store.ts` (~15 Hz levels), `useLanePeaks.ts`, `ArrangementExportDialog.tsx`, `AssignTakes.tsx`, `KickLevels.tsx`.
  Agent tools: `src/main/tools/arrangement-*.ts`, `arranger-tools.ts` (`arranger_push`, `arranger_create_draft`,
  `arranger_status` and `arranger_export_ableton` are refused on core projects: `no('arrangement')` in
  `tool-core-classification.ts`).
- **Removed in S-591C (2026-12-04):** the legacy music-DB arrangement path, which could not run once the music DB was
  retired (D-672): the arrangement runtime, controller, playback service, mix sync, planner, prep / stem pipeline / render
  jobs and live-state guard; the legacy exporter (final export, Ableton bundle, export jobs); the desktop cloud sync
  (`arranger/sync/` except `client-attribution`, `blob-uploader` and `sync-ops` `docHash`), its four tools (now
  `RETIRED_TOOLS`), IPC doors, the header sync chip and Settings → Arranger.
- **Cloud tab** of that row: `components/ArrangerPanel.tsx` is an iframe of the deployed SPA
  (`https://signalsandsorceryapi.com/arranger/`, `:64`; dev override in localStorage `sas.arranger.url`). The postMessage
  protocol `sas-arranger:*` (`token-request`, `token`, `refresh`, `project-context`, `sync-state`, `draft-selected`,
  `compose-transition`) lives only in that file and `packages/web/src/embed.ts`. Skew rule: the host must never depend on a
  new SPA message (`ArrangerPanel.tsx:49-56`); the desktop embeds the DEPLOYED SPA, so a new host message needs a gateway
  deploy before a desktop release.

## 4. Desktop ↔ gateway arranger API

Upload: `src/main/services/arranger/upload-client.ts:118-246` (`/v1/arranger/bundles`, `…/finalize`, `/projects`,
`/projects/{id}/drafts|snapshot`, `/drafts/{id}`, `/feedback`, `/remix`, `/stem-urls`; every call carries
`sync/client-attribution.ts` headers, blobs go through `sync/blob-uploader.ts`). **Sync: none on the desktop.** The
legacy sync client (CAS over the gateway ops log) was removed. Arranger cloud remains a
[desktop preview limitation](../../../sas-app/src/shared/preview/preview-limitations.ts). Restoring desktop sync for Core
projects requires a new implementation. The gateway's sync routes (`/v1/arranger/contract`, `ops`, `head`,
`versions`, `master`…) still serve the web app. Base URL `GATEWAY_URL`
(`src/shared/types/gateway-client.types.ts:145`); `SAS_GATEWAY_URL` overrides only embedding and arranger transport.
See the [architecture overview](../../../ARCHITECTURE.md) for the gateway boundary.

## 5. Gotchas

- Rebuild `packages/ui` and `packages/contract` after editing because sas-app consumes their dists. The linked UI dist
  hot-reloads a running dev app.
- Markers, section handles, takes and treatments are contract features; the engine has no marker RPC.
- The arranger has no CLAUDE.md of its own: this skill plus `sas-app/docs/arranger-blueprint.md` (design history) are the briefs.
