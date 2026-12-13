# Gate 0.5 — AI Transition Listening Test (2026-08-06)

**Status: SCORED 2026-08-07 (all 35 pairs). ACE-Step CLOSED; Stable Audio 3
inpainting is a qualified pass. No product work started — see the decision
section at the bottom.**

The listening gate from `ace-model-integration.md` (never run while parked),
widened to the 2026 field: ACE-Step 1.5 (local, acestep.cpp/Metal) vs
Stable Audio 3 Medium (local, official MLX runtime). Full strategic context,
decision rules, and legal notes: `~/.claude/plans/ok-if-im-to-snug-crane.md`.

## How to score

1. Open `~/sas-gate05/blind/index.html` in a browser (audio plays from disk).
2. Each pair is one **procedural crossfade baseline** vs one **model take**,
   order shuffled, all clips 48 kHz / −14 LUFS / identical length.
3. Fill `~/sas-gate05/blind/SCORESHEET.md` (better = X/Y/tie, then the model
   take's verdict: amazing / usable / worse-than-baseline).
4. Only THEN open `~/sas-gate05/blind/KEY.json` to de-blind.
5. Scoring any subset is useful; pairs are grouped by seam.

Decision rules (agreed in the plan, before generation):
- any shape "amazing" on ≥ half its seams → Phase 1 spike behind a kill switch;
- "usable" across the board → re-park, re-run this corpus when models move;
- worse than baseline → close for this model generation.
- Legal tiebreak at equal quality: SA3 (licensed training data) over ACE-Step.

## Corpus

Project **slow-dark-dnb** (164 BPM, F minor, dense DnB — deliberately the hard
case), rendered via the existing scene render path (`sas_render_preview`,
16-bar renders, decks idle; zero mutations to the live project). Per seam:
`[A bars 9–16] [gap] [B continuation]`; the **baseline** fills the gap with an
equal-power DJ blend (A loop-continuation out, B intro in — what an unauthored
transition effectively gets today); the **model input** has silence in the gap.

| variant | seam | window |
|---|---|---|
| s1_verse-emotiona_w4 | verse → emotiona | 4 bars (11.71–17.56 s) |
| s1_verse-emotiona_w8 | verse → emotiona | 8 bars (11.71–23.41 s) |
| s2_emotiona-agressiv_w4 | emotiona → agressiv | 4 bars |
| s3_agressiv-verse_w4 | agressiv → verse (loop) | 4 bars |

Assembly is pure sas-audio-tool (`trim-range`/`mix`/`concat`) driven by
`~/sas-gate05/scripts/assemble_corpus.py`. Missing vs the plan: jazz-funk
key-change seams (would have required switching Steve's live project — add in
a later session for a C-min↔Eb-maj data point).

## Candidates generated (M4 MacBook, 16 GB)

| lane | task/shape | settings | n | avg wall-clock |
|---|---|---|---|---|
| ACE-Step 1.5 2B-turbo Q4_K_M (acestep.cpp, Metal) | `repaint` (Shape B) | 8 steps, seeds 42/1337/7 | 12 | **31.1 s** |
| ACE-Step | `cover-nofsq` over baseline (Shape A) | strength 0.2/0.35/0.5 | 9 | 38.8 s |
| ACE-Step 2B-base Q4_K_M | `lego` glue layer (Shape A′) | track fx / synth, 50 steps | 2 | 66.2 s |
| SA3 Medium f16 (official MLX) | `--inpaint-range` (Shape B) | cfg 3.0, seeds 42/1337 | 8 | **29.5 s** |
| SA3 Medium | a2a `--init-noise-level` 0.5/0.7 over baseline (Shape A) | cfg 3.0 | 2 | 31.2 s |

All 33 generations succeeded; zero crashes in either runtime. ACE repaint
hard-splices untouched samples outside the window (context bit-faithful);
SA3 pads output to whole seconds (trimmed in blind prep).

## Setup facts worth keeping

- **ACE**: `acestep.cpp` needs its ggml **submodule** (shallow clone misses
  it). Repaint/cover need **no LM component** — the 0.6B LM download was
  unnecessary for these tasks. `--models` dir uses original HF GGUF filenames.
  `cover-nofsq` (clean-latent close remix) is the Shape-A analog; plain
  `cover` is far looser (FSQ roundtrip destroys transients). `lego` requires
  the base (non-turbo) DiT.
- **SA3**: the **MLX weights live in the UNGATED `stabilityai/
  stable-audio-3-optimized` repo** — no HF account/license click needed for
  local eval (the gated repo is only the PyTorch F32 path). Official runtime:
  `stable-audio-3/optimized/mlx` (`./install.sh -y`, then `./sa3`); supports
  t2a, a2a (`--init-noise-level`), inpaint (`--inpaint-range "S,E"`), CFG,
  negative prompts, LoRA. Medium f16 DiT 2.7 GB + SAME-L enc/dec 3.2 GB +
  T5Gemma 0.5 GB. License riders to re-read before any Phase 1: Stability AI
  Community License ($1M revenue threshold) + Gemma Terms of Use on the text
  encoder; hosted alternative exists (`fal-ai/stable-audio-3/medium/
  audio-inpainting`).
- Both models are ~**30 s per transition take on an M4** — retake-loop UX is
  viable locally for both; a gateway GPU would be seconds.
- macOS system python3 is 3.9 — no `X | Y` unions in eval scripts.

## Results — Steve scored all 35 pairs, 2026-08-07

Blind preference first (which of X/Y sounds better, model identity hidden),
then the model take's verdict after reveal. Raw export:
`~/Downloads/gate05-results.json`.

| shape | model | pairs | model preferred | tie | baseline preferred | amazing | usable | worse |
|---|---|---|---|---|---|---|---|---|
| B inpaint | **SA3 inpaint** | 8 | **4** | 4 | **0** | **3** | 5 | **0** |
| A style-transfer | **SA3 a2a** | 4 (2 unique) | 3 | 1 | **0** | 1 | 3 | **0** |
| A remix | ACE cover-nofsq | 9 | 1 | 2 | 6 | 0 | 5 | 4 |
| B inpaint | ACE repaint | 12 | 0 | 2 | 10 | 0 | 4 | 8 |
| A′ glue | ACE lego | 2 | 0 | 0 | 2 | 0 | 0 | 2 |

### Per-seam (SA3 inpaint — the surviving lane)

| seam | window | blind | verdicts |
|---|---|---|---|
| s1 verse→emotiona | 4 bars | 2 model | **amazing, amazing** |
| s2 emotiona→agressiv | 4 bars | 1 model, 1 tie | amazing, usable |
| s1 verse→emotiona | 8 bars | 1 model, 1 tie | usable, usable |
| s3 agressiv→verse | 4 bars | 2 tie | usable, usable |

### Verdict against the pre-agreed rules

- **ACE-Step 1.5 — CLOSED for this generation.** Across 23 takes and all three
  shapes, Steve preferred the procedural baseline 18 times, tied 4, preferred
  the model once; zero "amazing". `repaint` (the documented continuity-artifact
  weakness) was the worst: baseline preferred in 10/12. Local, zero-Python,
  MIT — and not good enough on dense DnB. Re-test only if v2 ships.
- **SA3 inpaint — QUALIFIED PASS, borderline on the letter of the rule.**
  It **never once lost to the baseline** (0/8 worse, 4 wins, 4 ties) and hit
  "amazing" on 2 of 4 seams. Strict reading of "amazing on ≥ half the corpus":
  3/8 pairs = below half; 2/4 seams = exactly half. Not the unambiguous
  greenlight the rule wanted, but categorically better than ACE.
- **SA3 a2a (style transfer) — promising, under-tested.** 1 amazing, never
  worse, but only **2 unique takes** (see caveat) — not enough to rule on.

### Signals worth acting on

1. **Shorter gaps are better.** The same seam scored amazing/amazing at 4 bars
   and usable/usable at 8. Less to invent, more anchor constraint. If this
   ships, bias toward short generated spans.
2. **Never-worse is the product-shaped result.** In the planned non-destructive
   lane (model take beside the procedural lanes, A/B by mute, 🎲 retake at ~30 s),
   "never worse + amazing 1-in-3" is a working UX — you keep the good retake and
   drop the rest. That is a much easier bar than "amazing every time".
3. **Scoring noise is ~1 notch.** A tooling bug duplicated the two a2a takes, so
   the same audio was scored twice, blind: prefs `model/model` and `model/tie`,
   verdicts `amazing/usable` and `usable/usable`. Honest calibration — single
   verdicts are ±1 notch, so the 3 "amazing" results are real but not precise.

### Caveat in the run

`assemble_blind.py` globbed `*0.wav` (ACE's batch-index suffix) **and**
`sa3_*.wav`, so `sa3_a2a_n50/n70` matched both and were paired twice. Effect:
a2a has n=2 unique, not 4 — and an accidental reliability check (above).
Fix the glob before any re-run.

## Follow-up analysis (2026-08-07) — why "my audio was crisper"

Steve reported he could identify the model take **every time** by crispness.
Measured, not guessed (`scripts/analyze_quality.py`):

1. **SA3 round-trips the WHOLE file through its autoencoder.** Context fidelity
   outside the mask measured **12.9 dB SNR (corr 0.973)** vs the source — so in
   every blind pair, even Steve's own untouched bars came back degraded. That,
   not the generated span alone, is what he was hearing. (ACE by contrast hard-
   splices: `[WAV-Splice] hard splice samples [...]` in its log.)
2. **Fixed in post, no model change:** `scripts/splice_fix.py` keeps the source
   bit-exact outside the mask and pastes in only the generated gap (12 ms
   equal-power crossfades, gain-matched from the context ratio, 24-bit out).
   Context fidelity **12.9 dB → ~43 dB average** across all 8 takes. This is a
   free quality win and belongs in any Phase 1 integration.
3. **The generated span is still genuinely duller.** HF energy >8 kHz: real
   audio **0.0068**, model's generated gap **0.0036** — about half. The
   autoencoder preserves HF *energy* on round-trip (0.0069 on the same region)
   but loses waveform detail; generated content is intrinsically softer in the
   top end. Splicing cannot fix the gap itself, only everything around it.
4. **Timing: measurement inconclusive.** Onset-to-grid deviation on dense DnB
   came out ~random for the *real* audio too (25.0 ms vs 22.9 ms chance at a
   16th-note grid), so the detector cannot discriminate here. What we do know:
   Steve's complaint was crispness, never timing, across 8 takes — and SA3 has
   no bar-grid awareness by construction (it infers tempo from context + prompt),
   so short spans + post-snap remain the right mitigation.

**Round 2 built, awaiting ears:** `~/sas-gate05/blind2/index.html` — the same 8
takes re-blinded in spliced form, plus an unblinded raw-vs-spliced-vs-yours
demo so the autoencoder degradation is directly audible.

## Recommended next step (NOT started — Steve's call)

A focused **SA3-only confirm round** would resolve the borderline cheaply
(~40 min compute, still zero product code): 4-bar windows only, more seeds per
seam, a real **a2a sample size**, plus the **key-change seams** from jazz-funk
that this corpus lacks (needs switching the bound project — ask first). Outcome
is then unambiguous against the rule, in either direction.

## Gate 0.75 — hybrid ear test (2026-08-07, built, AWAITING EARS)

The hybrid recipe from `ok-if-im-to-snug-crane.md` (real drums + SA3 bed),
assembled on **jazz-funk** (112 BPM, the C-min↔Eb-maj corpus Gate 0.5 lacked)
from draft `dd2d8d33`'s own Ableton export bundle — clips give frame-exact
"today's blend" material, including the real stutter-fill micro-clips.

- 3 seams × 2 seeds, 4-bar gaps, 8-bar contexts (16 bars total per clip).
- **Baseline** = today's blend verbatim (holds + fills + fade-less in/out
  clips re-enveloped equal-power). **Hybrid v2** = the non-drum layers run
  CONTINUOUSLY through the seam — real no-drum submix bit-exact outside the
  gap, the model's inpaint inside, 12 ms splices (splice_fix recipe; v1's
  1-bar bed fades read as stop-then-fade and were scrapped on Steve's first
  listen) — with the real drums + stutter fills overlaid across the whole
  window. Gain-matched ×0.94–0.97; uniform −6 dB headroom on both sides
  defeats the mix tool's whole-file clip rescale.
- Known source quirk: seam `382bed→e1dd0c` has 2 bars of REAL silence before
  the gap (the matrix LLM gated the build into the breakdown) — present in
  BOTH takes of those pairs; not an artifact.
- Seam `382bed→e1dd0c` is a near-hard-cut today (one keys lane fades in) —
  gap RMS 0.036 baseline vs 0.087 hybrid: the dropout case the bed exists for.
- SA3-Medium MLX: 6/6 OK, **~19 s per take** (34.3 s window), prompts carry
  detect-key of the incoming context (A#, A#, D#) + "jazz funk, 112 bpm".
- Variants (unblinded, seam 2): bass-out 2 bars; bed edge fades ½ bar.

### v3 (2026-08-08) — full-density scene seams, the scored corpus

Steve rejected testing on arrangement-picked seams ("useless to test a
transition when there is silence before it") — v2's seams came from draft
dd2d8d33's matrix arrangement, and one gated to real silence. v3 removes the
arrangement entirely: seams are built straight from the raw scene stem loops
at FULL density (every layer of X into every layer of Y): A→B, B→C, C→A —
two of them crossing the C-min↔Eb-maj change (detect-key: A#, G, D#).
Baseline = Gate 0.5's equal-power DJ blend recipe; hybrid = continuous
inpainted no-drum bed (12 ms splices) + real X drums through the gap, Y drums
at the downbeat after it. Verified: no silence within any window; hybrid RMS
continuous across both gap boundaries on all three seams (0.13–0.20 band).
Assembly: `scripts/hybrid2.py assemble|finalize` (+ `run_hybrid_sa3.py`).

**Score it:** `~/sas-gate05/hybrid/blind/index.html` → `SCORESHEET.md` →
`KEY.json`. Steve's verdict gates H2 (brain/worker integration). H1 was
re-planned 2026-08-08: Fly GPUs are OUT (Steve's R&D); `sas-sa3` will be a
GCP **Cloud Run + L4 GPU** web service (scale-to-zero, concurrency=1).

### Gate 0.75 v3 — SCORED 2026-08-08: **PASS**

| seam | blind preference | hybrid verdicts |
|---|---|---|
| A→B (16-bar → 8-bar, across the key change) | **2 hybrid** | **amazing, amazing** |
| B→C | **2 hybrid** | amazing, usable |
| C→A (the return) | 1 baseline, 1 tie | usable, usable |

ALL: hybrid preferred **4/6**, tie 1, baseline 1 — **3 amazing / 3 usable /
0 worse**. Against the pre-agreed rule ("amazing on ≥ half its seams → Phase 1
spike behind a kill switch"): amazing on **2 of 3 seams** — a clean pass, the
unambiguous result Gate 0.5's borderline lacked. The return seam (C→A) is the
weak case: never worse, but the plain DJ blend held its own.

**The SCORED recipe (binding for H2)**: in the generated span the bed is the
ONLY non-percussion voice — no real bass hold, no real color in/out lanes
(v2's 1-bar bed fades and the plan's additive-crossfade table are both dead;
the ear chose the continuous-splice construction). Blend blocks with a bed
carry bucket-0 holds + stutter fills + the bed, nothing else; boundary
continuity comes from conditioning, click-safety from ~12 ms edge fades.
Raw export: `~/Downloads/gate075-results.json`.

### CUDA parity check — SCORED 2026-08-08: **CLEARED, full parity**

The deployed Cloud Run service's beds (L4, `sa3-medium+same-l/cuda-fp16`,
~3.7 s wall / ~2.1 GPU-s per seam after warm-up) rebuilt through the exact
scored recipe vs the MLX takes from the passed gate: **6/6 blind ties,
6/6 "as good", 0 worse** (`~/Downloads/gate075cuda-results.json`; page
`~/sas-gate05/hybrid/blind_cuda/`). Note for integrators: the service
returns float32 WAVs — PCM-convert before wave-module readers.
`ARRANGER_AI_SEAMS=1` deployed on the gateway immediately after; first
production hybrid draft: jazz-funk `#29fed409` (seed 777001).

### H2 CLOSED — first fully hybrid production draft (2026-08-08)

Draft `#5b30c24a` (jazz-funk, seed 777004): **all four seams fulfilled** —
`bed:blk_03/06/09/11`, 8.571 s beds, unique deterministic seeds,
`sa3-medium+same-l/cuda-fp16`, pinned by content hash in `generated_refs`,
rendered into the 5:08 master. Three integration bugs were found and
regression-tested on the way (each shipped one draft earlier): cold-start
503s (worker now waits them out), a stale brain bundle (missing
`target_key`/`exclude_refs`), and float32/EXTENSIBLE WAV ingest (ffmpeg →
plain pcm_s16le before any read). The advisory key gate has already fired
correctly in organic use (bed in D vs target F minor → retry → C# → seam
shipped un-bedded). Remaining niceties → Phase 6: BAD-feedback bed reroll
(epoch-salted seed), "Powered by Stability AI" footer, bed quota.
