# rhythm-cycle: the drum-loop golden fixture (brain-0.20.0, S-010)

This fixture carries one arrangement with **measured percussion** through the whole cycle, so every stage is pinned to the same bytes. Plan: `sas-arranger/docs/plans/S-010-drum-loops.md`.

| File | Stage | Written by / asserted by |
|---|---|---|
| `manifest.json` | bounce + push (bundle/0 as the desktop emits it once S3 lands: sample stems carry `role`/`family` from their category, plus `rhythm` rf-1 features) | hand-written input |
| `matrix.json` | the LLM's response, which breaks the rules on purpose | hand-written input |
| `contract.json` | the brain's lowering: the cli rhythm fold, then the foundation floor, accent passes, peak fill, seams and seam hits | `generator/src/__tests__/rhythm-cycle.test.ts` |
| `clips.json` | the Ableton export plan | **pending S3**: written by sas-app's `ableton-mix-export-cycle` once it reads this fixture |

## The project

The project is at 120 bpm. Both scenes are 4-bar loops, and every section is 8 bars, which is two loop passes.

| Layer | Stem | Pushed role | Heard as |
|---|---|---|---|
| L01 `beat1` | drum loop (sample track) | `drums` | foundation, with a kick |
| L02 `fx1` | finger-cymbal loop | `fx` | fx_accent |
| L03 `bass1`, L04 `pad1` | MIDI | `bass`, `pads` | not analysed (harmonic) |
| L05 `kick1` | drum-plugin MIDI kick | `kick` | foundation; a kit piece, so its role is authoritative |
| L06 `top1` | ride loop (sample track) | `drums` | groove_top, arranged as `hats` |
| L07 `perc1` | perc loop (sample track) | `perc` | perc_texture |
| L08 `chord1` | MIDI | `chords` | not analysed |

## What the matrix breaks, and what the contract shows

| Section | What the LLM authored | What the contract shows |
|---|---|---|
| intro | no beat | allowed (the beat may rest) |
| verse | no beat | **floor repair**: `beat1` is on for the whole section |
| verse | accent on wall-to-wall | the accent plays the **first loop pass** only |
| build | beat bars 1-6, then a 2-bar dropout | the dropout is kept, because the next section is a drop; the beat's brain-0.19.0 `loop` (bars 3-4) is kept |
| drop | perc missing | peak fill switches it on |
| groove | kick missing | **floor repair** through the kick |
| breakdown | accent on the last pass | moved to the first pass |
| groove → breakdown seam | | kick and perc hold and stutter-roll, the top holds; the kick is the `fill_roll16` source |

## Consumers that only read this fixture

These are added by their owners:
- sas-app (S3): `ableton-mix-export-cycle`
- sas-gateway (S4): `test_arranger_rhythm_cycle.py`, which checks manifest validation, byte equality with the vendored brain, and the compiler against the clip plan
- sas-ableton-extension (S5): `plan-arrangement-cycle`

## Regenerating after an intentional change

Run these in order:

```bash
cd sas-arranger/packages/generator && UPDATE_GOLDEN=1 npx vitest run rhythm-cycle
cd sas-app && UPDATE_GOLDEN=1 npx jest --forceExit ableton-mix-export-cycle   # once S3 adds rhythm-cycle
```
