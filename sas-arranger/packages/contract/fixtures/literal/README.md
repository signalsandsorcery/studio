# literal: the local arranger's golden fixtures (S-053)

Each scenario is an op log over a fixture catalog, applied from an empty slot, then lowered literally (D15: what you paint is what plays). Every stage is pinned to the same bytes:

| File | Stage | Written by / asserted by |
|---|---|---|
| `catalog.json`, `catalog-113.json`, `catalog-fx.json`, `catalog-68.json` | the scene catalog (scenes: id, name, loopBars, meter; tracks: id, homeSceneId, panelId, role; `catalog-fx` adds a crash and two mix-assets stems with `assetKind`; `catalog-68` adds a 6/8 jig scene, `sc_d`, with its fiddle, for `beats-6-8`) | hand-written input |
| `<scenario>/ops.json` | the normalized op log (`applyOps(…).applied`) | `src/arrangement/__tests__/scenarios.ts` |
| `<scenario>/lowered.json` | `lowerLiteral`: section blocks, instance markers, stems, phase jumps | `lower.test.ts` |
| `<scenario>/contract.json` | `toContract`: a complete arrangement/0 contract (stem_refs carry `time_signature`; content hashes are sha256 placeholders) | `lower.test.ts` |
| `<scenario>/geometry.json` | `planGeometry` with J15 frames at the contract's tempo: runs, passes, envelopes, J14 run edges | `lower.test.ts` |
| `edges/exact.json`, `entry-passes/exact.json`, `one-pass/exact.json`, `span/exact.json`, `exit-only/exact.json`, `phase-segments/exact.json` | `planGeometry` with `edges: 'exact'` (S-063c): every lane run's edge marks and `segments`, and the deduplicated `edgeRenders` | `edges.test.ts` |
| `<scenario>/compiler.json` | the render compiler's plan of `contract.json` (S-056 compiler), read by read | `../geometry/compile_goldens.py --literal`; asserted by `geometry.test.ts` |

## The scenarios

| Scenario | What it pins |
|---|---|
| `paint` | Masks, offs, fades and gains land exactly. The bass fades in over 12 beats, across a loop wrap. The lead's mask `11001100` gives one stem two lanes in one block. |
| `guest-run` | a's kick is painted across a → b → b′ → c as a guest. It forms one run, run-anchored and chained frame-exactly. b's kick and lead are home runs crossing b → b′, which re-anchor and make a phase jump. b's chords set `phase: 'run'`, so they don't jump. a's pad enters b mid-way as a guest. |
| `copies` | Linked vs independent copies, reorder, make unique, a label and a colour. |
| `resize` | A shrink truncates masks; a grow pads them with each lane's last state. |
| `mixed-meters` | The order is c (3/4), a (4/4), c. Cross-meter guests go both ways, and each stem loops by its own length. |
| `missing-scene` | Scene b is deleted after arranging. Its instance stays, silent and marked, and a's kick run breaks around it. |
| `long-113-one` | J15 at 113 BPM / 48 kHz: one 144-bar instance of a 4-bar loop, about 5:06. It is 36 passes in one run; the seams drift by at most 14 frames against the absolute grid. |
| `long-113-many` | 36 four-bar instances. The home lanes re-anchor on the absolute grid, and a 3-bar shaker guest is one chained source across all 36 blocks. |
| `edges` | Exact run edges (S-063c): the bass entering at bar 3 of its 4-bar loop (an entry render), the pad stopping after bar 6 (an exit render), a linked verse copy sharing both, a's kick entering the chorus as a guest (cold) and carried into chorus′, a's pad as a guest with phase `host` entering mid-loop, the chorus's home layers re-anchoring at chorus′ (6 of 8 bars: phase jumps that exit and re-enter), and a lead fading out mid-pass (`cut`, no render needed). |
| `exit-only` | Audio layers (`CatalogTrack.edgeRenders: 'exit-only'`, in the lowering catalog only): an 8-bar verse of a 4-bar loop. The bass, a recording, enters at bar 3 with a J14 entry (`cold[8…]`) and stops after bar 6 with an exact exit render (its FX tail). The pad, also a recording, plays bars 2–3 inside one pass: no span, just a J14 entry plus an exit render. The kick has full edge renders and plays the same bars: one span. |
| `phase-segments` | Phase segments (S-098, contract 0.5.0): an 8-bar verse of a 4-bar loop, then the chorus. The kick has bars 1–2 pasted over bars 7–8 (a segment at bar 7): its run splits there (a phase jump), and bars 7–8 play loop beats 0, 4 again; under exact edges the first part exits (`exitTail` at loop beat 8) and the second enters cold. The bass has a segment at bar 5 that continues its run: no split, byte-identical to no segment. a's pad carries on into the chorus as a guest and jumps to loop beat 12 at the chorus's bar 3. |
| `wave-edits` | Wave edits (S-102, contract 0.6.0; WAVE-EDITS.md): an 8-bar verse of a 4-bar loop, then the chorus. Fades only, with shapes (the per-span path): the kick fades in `linear`, the chorus lead out `exponential`, its chords in `sCurve`. The run model: the bass has a gain envelope crossing the loop seam (beat 12 → 20) under an `sCurve` fade out, with a stutter (bar 4) and a 2-bar high-pass sweep riding the ramp. The pad's default fade in has a stutter inside its run: a treatment in a faded run, with no gain points (J22). a's kick carries on into the chorus as a guest with its own envelope and an `exponential` fade out. |
| `span` | Inside one pass: a 16-bar chorus of an 8-bar loop. The lead plays bars 3–6, starting AND stopping inside one pass: one span render [8, 24), its window and then its own tail. The kick starts cold and exits at bar 5: a span [0, 16). The chords play bars 1–12 and exit in their second pass, keeping the steady-state exit render. |
| `one-pass` | A single pass's own tail (S-088): a 4-bar verse of a 4-bar loop, where every layer plays ONE pass from silence and ends on its seam, so it decays as that pass's own tail (an `entry` render at loop beat 0, named by `tailKey`). Then a 16-bar chorus of an 8-bar loop: two passes, so the steady-state TAIL sidecar. |
| `entry-passes` | After an entry (S-063c): a 12-bar verse of a 4-bar loop. The bass enters at bar 3: its entry window, then a COLD pass with the entry tail over it, then CYCLIC. The pad plays only its entry window, ending on the seam, so it decays as the window's own tail. The kick stops halfway through its cold pass: an exit render, while the entry tail still rings. |
| `beats` | Beat-resolution regions (S-373, contract 0.12.0), 4/4 at 113 BPM / 44.1 kHz: lanes keep their covering whole bars and gain `enter_inset_beats` / `exit_inset_beats`. In the chorus the lead ends on beat 2 of bar 4 (a span render [0, 14)), the kick enters on beat 3 of bar 2 (an entry render at loop beat 6) and ends on beat 3 of bar 8 (so the copy's kick enters cold, no carry-on), and the chords jump phase on beat 3 of bar 5 (a sub-bar phase segment: two lanes, the second inset). In the copy the lead loses beats 2–3 of bar 2 (two lanes around a partial bar) and has a clip start at 6.2 (no audio effect). An ordinary scenario: `lower.test.ts` pins its stages, `beat-goldens.test.ts` its `exact.json`, and its `compiler.json` comes from the render compiler with S-373 inset support (`compile_goldens.py --literal`). |
| `beats-6-8` | The same in 6/8, where a beat is an eighth (½ qn): two 4-bar jigs of a 2-bar loop; the fiddle enters on the 4th eighth of bar 2 and ends after the 4th eighth of bar 4, so the second jig's fiddle enters cold. Pinned like `beats`, with `catalog-68.json`. |
| `clip-fades` | Per-clip fades (S-381, contract 0.13.0), 4/4 at 113 BPM / 44.1 kHz. The verse kick plays two clips: the first on the lane's fades (in 2, out 1), the second on its own (`clips` entries: in ½ at bar 4, out 3 s-curve at the verse's end, bar 5). The verse bass is split at bar 3 with fades at the split (out 2, in 1): a real edge, two lanes, the second reading on from loop beat 8. The pad plays through into the chorus and fades in there (a section boundary it plays through, cut by its own fade). The chorus lead fades in linearly at a beat split (5.3); the chorus kick's clip names `equalPower` over the lane's s-curve (no curve on the wire); the chords' entry where no clip edge is stays inert. `compiler.json` from the render compiler as it is (no compiler change needed). |
| `clip-gains` | Per-clip gain (S-381), with the verse's scene gain at +1.5 dB on top: the verse kick at −3 dB with its second clip at its own +2 dB; the verse bass split at bar 3 with the second clip at −6 dB (a level change inside the audio: two lanes, phase carried on, no fades) and a stutter on bar 3 at its clip's −6 dB; the chorus lead's clip at an explicit 0 dB over its lane's −4 dB; the chorus kick's clips agree with its lane (no cut). |
| `pickup` | Pickup bars (S-385, contract 0.14.0), 4/4 at 113 BPM / 44.1 kHz: three pickup bars before an 8-bar chorus, then the verse. The lowering's `pickup` block (block_id `pickup`, the chorus's scene and meter) comes first in the contract: each chorus layer sounding at the downbeat enters at the song start from loop beat 20 (its bar 6) and carries on into the chorus; the kick's 2-beat fade-in sits at the song start, none at bar 1; the chords keep their first clip's −4 dB, with the chorus's +1 dB scene gain; the lead enters at bar 2 (silent in the pickup); the verse pad, a guest with offset 2, carries back in its own phase (loop beat 6). `compiler.json` from the render compiler as it is (no compiler change needed). |
| `treatments` | Every user-placed treatment type (Phase 6), at 113 BPM / 44.1 kHz: fills, a stutter, reverse, gaps (one a whole bar), sweeps (one across the pad's loop seam, one clamped at the chorus end), a tape stop, a bar loop, a crash on a lane that is off, an impact on a guest lane, an asset hit, a riser into the chorus, a −2 dB lane gain riding on its treatments, a linked copy playing them too, and one left past the bridge's end by a resize (`deferred`). |

## The frame convention (J15)

This is what the geometry, and so the engine, follows:
- fpb = 60 · sampleRate / bpm.
- frame(beat) = jsRound(beat × fpb), from the song start. That applies to run starts and ends, block edges and fade points.
- A stem is N = jsRound(loopBeats × fpb) frames.
- A run plays ONE looped source: source(t) = (sourceOffsetFrames + t − startFrame) mod N.
- Pass seams therefore land at startFrame − sourceOffsetFrames + k·N.
- A run carried on mid-loop from the previous block chains the source (no re-rounding). A home lane re-anchors at each instance downbeat.

The render compiler keeps its own rounding for old cloud drafts: blocks butt-join at the sum of rounded block lengths. `planGeometry(…, { frames: 'compiler' })` reproduces it, and `compiler.json` pins it.

## Regenerate after an intentional change

Run these in order:

```bash
cd sas-arranger/packages/contract && UPDATE_GOLDEN=1 npx vitest run lower
python3 fixtures/geometry/compile_goldens.py --literal ../../../sas-gateway/app/worker/compiler.py
npx vitest run   # geometry.test.ts must still match the compiler read for read
```
