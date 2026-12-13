# geometry: render-compiler goldens for planGeometry (S-053)

`<fixture>.<bpm>bpm-<rate>.compiler.json` holds the plan that sas-gateway's `compile_render_plan` makes for `../<fixture>/contract.json`, re-tempo'd. The plan is written per block, with every mix input's:
- kind: lane pass, bar-loop repeat, blend body, stutter-roll slice, or another treatment;
- stem;
- source start and duration in beats;
- block-local landing frame;
- gain;
- envelope.

`geometry.test.ts` asserts that `planGeometry(contract, contract, {bpm, sampleRate}, {carve: 'all', frames: 'compiler'})` reproduces every non-treatment input. It checks the read, the landing frame, the gain and every envelope breakpoint.

Each golden also has a `treatments` key (S-063). For every treatment that renders its own audio, it records the tool steps and the mix inputs:
- steps: paths become job-local names, `'stem'` for the stem, `'out'` for `<tag>.wav`, `x` for `<tag>_x.wav`;
- inputs: source, block-local offset, gain and envelope.

`treatments.test.ts` asserts that every `TreatmentJob` matches them exactly (see `../../TREATMENTS.md`).

| Case | Why |
|---|---|
| loop-cycle @ 120 / 48000 | The fixture's own tempo, with 24000 frames per quarter note. |
| loop-cycle @ 93 / 44100 | Non-integer frames per quarter note, so every rounding is exercised. |
| rhythm-cycle @ 120 / 48000 | The fixture's own tempo. |
| rhythm-cycle @ 113 / 48000 | Non-integer frames per quarter note (J15's test tempo). |
| kitchen-sink @ 127 / 44100 | A snapshot of sas-gateway's kitchen-sink golden input (`../kitchen-sink/contract.json`). It has every treatment type carving its lane, stem gains and pans, 6/8 and 7/8 blocks, and a blend with a riser and a held hat longer than its stem, which loops. |
| kitchen-sink @ 113 / 48000 | The same, at non-integer frames per quarter note. |
| s078-edges @ 120 / 48000 | S-078 (D-045), a hand-written contract (`../s078-edges/contract.json`). It has offset-free lane fades that run across loop passes, a 1-bar hat fading in over 2 passes, a pad fading out across its seam, and a 3/4 hat over 3 passes; until S-078 they were clamped to the edge pass (J13). It also has a blend's stutter roll on a 1-bar kick, whose slice wraps to the loop's start instead of reading past its end. |
| s078-edges @ 113 / 44100 | The same, at non-integer frames per quarter note. |

These goldens were produced by the committed compiler (HEAD 5466b855, 2026-09-29). The S-056 working-tree compiler reproduces them byte for byte, since offset-free contracts stay identical.

Regenerate them with:

```bash
python3 compile_goldens.py [path/to/compiler.py]            # these eight
python3 compile_goldens.py --literal [path/to/compiler.py]  # ../literal/*/compiler.json (needs S-056)
python3 compile_goldens.py --check                          # what the current compiler would change
python3 compile_goldens.py --only=kitchen-sink.113bpm-48000 # rewrite just the named goldens
```

Regenerate only the goldens a compiler change is MEANT to move, and say why. For example, the compiler starting to loop a blend body longer than its stem (2026-09-29, D-045) moved exactly the two kitchen-sink goldens: blk_02's held hat.
