# sas-arranger — the Arrange-half listening app

The web surface of the Arranger program (`sas-app/docs/arranger-blueprint.md`
Phase 2): browse your pushed projects, watch cloud drafts render, scrub a
frame-accurate block waveform, and play — on a phone, in a desktop webview, or
any browser. GOOD/BAD/LOCK + Remix arrive with Phase 4.

## Layout (npm workspaces)

| Package | Purpose |
|---|---|
| `packages/contract` | The contract shared by the desktop, the gateway and the web app. It holds:<br>• wire types for `arrangement/0` and the gateway API shapes;<br>• block-time math that EXACTLY mirrors the render worker's compiler (`js_round` frame boundaries);<br>• the local arranger's `ArrangementDoc` (`src/arrangement/`, sas-app/docs/local-arranger-plan.md §1.3): ops with exact inverses (`applyOps`), fractional order keys, literal lowering to blocks (`lowerLiteral`), the shared timeline geometry (`planGeometry`), user-placed treatments and their render jobs (`TREATMENTS.md`), exact run edges (`EDGES.md`), the selection clipboard (`clipboard.ts`: copy and paste regions and sections, so a paste plays exactly what was copied), alternatives groups that play one unit (a take) per section, by position or picked (`takes.ts`), and the legacy matrix converter;<br>• the arrangement export format (`export/`): SPEC.md, the JSON Schemas, the changelog and fixtures for the `<name> - export.json` an export writes, plus `exportTimingPayload` / `exportArrangementPayload` for its change-detection hashes.<br>It builds a dual `dist/` (ESM + CJS + types) for sas-app. In-repo consumers read `src/` through the `source` export condition. |
| `packages/ui` | The shared arrangement editor (plan §9, J17), used by the desktop and the web. It is built from pure, controlled, CSS-free React components:<br>• `ArrangerTimeline`: palette, instance strip and lanes. Every gesture becomes one contract op batch through `onOps`. Placed treatments are drawn always; placing, moving and editing them is opt-in (`capabilities.treatments`). The palette's treatment row (Roll, Stutter, Reverse… and the riser / hit chips) is hidden unless a host passes `showTreatmentPalette` (S-302); placed treatments still play and edit. It uses DAW-standard selection: the Select tool picks runs, a marquee selects regions, sections are selected in the strip, and ⌘C/⌘X/⌘V/⌥⌘V/⌘D/Delete/Esc work on either. The Draw tool (B) toggles and paints. Dragging a clip's start or end edge (the lower half of the row; a 44 px grip on the phone) extends or trims it in whole bars, revealing more of its source. Alt+⇧+←/→ moves a selected clip's start by a bar, and Alt+←/→ its end. The rows can be reordered: drag a scene group's header (its tracks move with it) or a track's name within its group, use Move up / Move down in the menus, or Alt+↑/↓ (⇧ for the group). On the phone, "Reorder rows…" turns on a drag mode. A section's menu has "Take ▸" when its scene has alternatives (a vocal reading's takes, a kit's fills): Auto (by position) or a picked take; the resting takes are drawn faint. The order is saved in the arrangement as view state; playback and the section letters ignore it.<br>• The read-only `ArrangementGrid` and `Waveform`.<br>It builds a dual `dist/`; React and the contract stay external. `npm run demo` opens a playground over the contract's fixtures. |
| `packages/web` | Vite + React SPA: Clerk auth, TanStack Query polling, canvas waveform (peaks.json + block spans + playhead), Media Session lock-screen transport. It has two halves:<br>• Cloud drafts: generate, remix and duel.<br>• Desktop arrangements (plan §5.5): each project lists them. `/p/:projectId/a/:arrangementId` plays the desktop's master, or else the server preview, labelled "no bus FX". It shows the arrangement in the shared editor, read-only until Edit. Light edits (toggles, reorder, fades) are compare-and-swapped onto the head (`src/lib/syncSession.ts`). Proposals are listed there and are never applied.<br>• `/s/:token`: the public, opt-in and revocable share page (J18), outside sign-in. |
| `packages/generator` | The seeded musical brain (cloud only), bundled into `sas-gateway/vendor/generator.mjs`. |

## Commands

```bash
npm install          # once, at this directory's root
npm test             # vitest across workspaces (contract, generator, ui, web)
npm run typecheck    # tsc across workspaces
npm run build        # the contract's and the ui's dual dists (+ their checks), then the web's typecheck + production bundle
npm run dev          # vite dev server on http://localhost:5173 (LAN-exposed)
```

The contract's golden fixtures, and how to regenerate them, are described in `packages/contract/fixtures/*/README.md`. The export fixtures (`packages/contract/export/fixtures/`) and the schemas regenerate with `UPDATE_GOLDEN=1` and `node export/schema/schemas.mjs`.

## Hosting + auth (production)

The production SPA is served BY the gateway at
**`https://signalsandsorceryapi.com/arranger`** — the apex is Clerk's
registered production domain (prod publishable keys are domain-locked to it
and its subdomains) and carries an issued cert on the Fly app, so the SPA,
the API, and Clerk all share one origin: zero CORS, no allowed-origins
configuration. Rebuild + restage with `npm run bundle:gateway` (web package)
before `fly deploy`.

One-time Clerk dashboard item: **JWT template `sas-api`** — Dashboard → JWT
Templates → New template (Blank), name `sas-api`, claims
`{"aud": "<the gateway's CLERK_AUDIENCE value>"}`. In production that value
is the desktop app's OAuth client id (`CLERK_CLIENT_ID` in
`sas-app/src/main/auth/clerk-oauth.ts`), NOT the template's name — the
gateway verifies every token's aud against its `CLERK_AUDIENCE` setting and
(since 2026-08-05) rejects tokens with no aud claim at all. With the
template missing or its aud wrong, sign-in succeeds but API calls 401 (the
UI surfaces a pointed hint). Note: `vite dev` on localhost cannot load prod
Clerk (domain lock) — UI work happens against the hosted origin or a Clerk
dev instance.

## Config

Defaults target production; override via `packages/web/.env` (see
`.env.example`): `VITE_CLERK_PUBLISHABLE_KEY`, `VITE_GATEWAY_URL`,
`VITE_CLERK_JWT_TEMPLATE`.
