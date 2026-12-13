# ACE-Step Model Integration — AI-Inpainted Transitions

**Status: investigation refreshed 2026-07-26. Documented and PARKED — Gate 0 not run,
no implementation scheduled (Steve's call, 2026-07-26).**

Investigation into using an open-weights music generation model to inpaint or refine
scene-to-scene transitions, layered on top of (not replacing) the existing procedural
Transition Designer. Qwen-Music was evaluated first and ruled out; **ACE-Step v1.5**
is the recommended candidate.

**What changed since the 2026-07-18 pass:** the original blocker — "no C++ port
exists, local inference means a Python/PyTorch sidecar" — is obsolete. A mature MIT
C++/GGML runtime (**acestep.cpp**, below) now exists with native repaint + cover
tasks, pre-built Windows binaries, and pre-quantized GGUF weights (~2.5 GB minimal
set). The whole pipeline — including the eventual quality experiment — can run with
**zero Python**. The quality risk (repaint continuity artifacts) is unchanged and
still gates everything.

---

## Why not Qwen-Music

The [Qwen-Music technical report](https://arxiv.org/abs/2607.11699) (July 2026) was
evaluated and rejected on three independent grounds:

| Criterion | Qwen-Music |
|---|---|
| Open weights | ❌ Report only. No GitHub / HF / ModelScope release, no API endpoint. Competed pseudonymously as "JazzCat" on the Artificial Analysis leaderboard. |
| License | Moot — nothing released. Qwen licensing varies per model even when they do release. |
| Local inference | ❌ 0.6B tokenizer + **33B dense autoregressive LLM** + 1.3B diffusion renderer. Datacenter-class; ~10–30× slower than realtime on CPU, ~20GB VRAM even at 4-bit. |
| Inpainting | ❌ Only text-to-music (full songs w/ vocals) and cover-song generation. No editing, inpainting, or continuation. |
| Shape fit | Full-mix song-with-vocals generator — opposite of the per-layer transition model. |

Watch the [QwenLM org](https://github.com/QwenLM) in case weights ever drop, but do not
plan around it.

---

## ACE-Step: the candidate

- **v1 (3.5B)** — [GitHub](https://github.com/ace-step/ACE-Step) ·
  [HF model card](https://huggingface.co/ACE-Step/ACE-Step-v1-3.5B) ·
  [paper](https://arxiv.org/html/2506.00045v1). ACE Studio + StepFun.
  **Apache 2.0, code AND weights.**
- **v1.5** (2026-01-28) — [GitHub](https://github.com/ace-step/ACE-Step-1.5) ·
  [HF weights](https://huggingface.co/ACE-Step/Ace-Step1.5) ·
  [release page](https://ace-step.github.io/ace-step-v1.5.github.io/).
  **MIT.** This is the version to use.

### License

MIT (v1.5) / Apache 2.0 (v1). No copyleft, no revenue caps (contrast: Stable Audio
Open's community license), no research-only restrictions. Bundling, redistribution,
and commercial use all fine. The native runtime and the quantized weights below are
MIT as well — the whole stack is license-clean.

### Architecture & variants (v1.5)

- Hybrid: optional Qwen3-based **LM planner** (0.6B / 1.7B / 4B — disabled by default
  on low-resource configs in the Python pipeline) + **DiT decoder**.
- DiT variants: **2B** base / sft / **turbo** and **4B XL** base / sft / turbo.
- **Recommended for S&S: 2B turbo** — 8 diffusion steps (vs 50).
- Generation range **10s–600s** — transition-sized clips are in-distribution, BUT the
  10s floor matters: a 2-bar transition at 120 BPM is ~4s, so short transitions must
  ride inside a stitched context window and be cropped after (see blueprint below).

### Reference hardware / performance (Python pipeline)

| Platform | Support | Notes |
|---|---|---|
| Apple Silicon | ✅ | MLX backend in the official repo (moot for us — acestep.cpp's Metal backend replaces it) |
| NVIDIA CUDA | ✅ | A100 <2s/song, RTX 3090 <10s/song (v1.5); CUDA 12.8 wheels on Windows/Linux |
| AMD ROCm / Intel XPU | ✅ | ROCm on Windows needs Win11 + RX 6000+/7000+ + Python 3.12 |
| Plain CPU | ✅ but slow | ~minute-scale per transition clip; viable offline |

v1 measured benchmark: **M2 Max = 2.27× realtime @ 27 steps** (26.4s per minute of
audio) → a 15s transition ≈ seconds of compute. v1.5 turbo (8 steps) should beat
that. These numbers are the Python/PyTorch pipeline; acestep.cpp publishes no
benchmarks — measuring Metal/Vulkan wall-clock is a Gate 0 task.

---

## Native runtime: acestep.cpp (zero Python) — discovered 2026-07-20

**[ServeurpersoCom/acestep.cpp](https://github.com/ServeurpersoCom/acestep.cpp)** —
independent, portable C++17 implementation of ACE-Step 1.5 on GGML. MIT. Active and
non-trivial (~549 commits, ~371 stars as of July 2026). This kills the Python-sidecar
requirement that was this doc's biggest tension with the platform's zero-Python rule.

- **Tasks:** `text2music, cover, repaint, lego, extract, complete`. **`repaint` is
  Shape A** (inpaint a window of source audio) and **`cover` is the Shape B analog**
  (reference-audio-conditioned regeneration, ≈ the Python pipeline's audio2audio).
  Both accept source audio / pre-encoded latents.
- **Interfaces:** dual — an HTTP server (`server.sh` / `server.cmd`, default
  `127.0.0.1:8080`) exposing `POST /lm`, `/synth`, `/understand`, `/vae` and
  `GET /health`, `/props`; plus piped-JSON CLI tools **`ace-lm`** and **`ace-synth`**
  for scripting without server overhead. Either shape fits the existing sidecar
  patterns (see blueprint). `/understand` is the reverse pipeline (audio in →
  metadata + lyrics + codes out) — usable for auto-deriving prompts from renders.
- **Backends:** CUDA, Metal, Vulkan, CPU (runtime-selectable; `buildall.sh` compiles
  all). macOS auto-enables **Metal + Accelerate BLAS**. **Pre-built Windows binaries
  are published.** Output: stereo 48 kHz WAV/MP3. LoRA loading supported.
- **Weights:** [Serveurperso/ACE-Step-1.5-GGUF](https://huggingface.co/Serveurperso/ACE-Step-1.5-GGUF)
  (MIT) ships pre-quantized GGUFs (BF16 / Q8_0 / Q6_K / Q5_K_M / Q4_K_M) for every
  component. **Minimal 2B-turbo set ≈ 2.5 GB**: Qwen3-Embedding-0.6B text encoder
  Q8_0 (748 MB) + DiT 2B turbo Q4_K_M (1.4 GB) + VAE BF16 (322 MB). Q8_0 DiT is
  2.4 GB for a quality step-up. Qwen3 LM components (0.6B/1.7B/4B) are also provided.
  Downloadable with plain `curl -L` on HF resolve URLs — no Python tooling needed.
- **Ecosystem signals:** the ace-step org itself publishes
  [acestep.vst3](https://github.com/ace-step/acestep.vst3), a VST3 plugin built ON
  acestep.cpp (CPU/CUDA/Metal/Vulkan), and community "0% python" bundles exist
  ([acestep-cpp-ui](https://github.com/audiohacking/acestep-cpp-ui)). The cpp port is
  becoming the de-facto local runtime, not a fringe experiment. (The VST3 is a
  text2music instrument — not our integration shape, since we need programmatic
  repaint over bounced audio — but S&S could host it for kicks; we sandbox VST3s.)

**Open questions to resolve at Gate 0** (an afternoon with `/props` + the repo docs):

1. Is the **LM component required** in the cpp pipeline, or optional as in Python's
   low-resource config? (The GGUF card's "essentials" bundle includes a 4B LM; if
   required for repaint, the 0.6B is the one to use — adds ~0.6–1 GB.)
2. Exact **param surface for repaint window / variance and cover strength** — the
   Python API's `repaint_start/end`, `retake_variance`, `ref_audio_strength`
   semantics need mapping onto the cpp API.
3. **cpp ↔ Python quality parity** — the port + quantization are two new quality
   variables on top of the model's own repaint weakness.

---

## The two integration shapes — both are native tasks

The Python pipeline's task semantics (kept as the reference spec; cpp task names in
parentheses):

### Shape A — inpaint a transition layer (`repaint`)

- `src_audio_path` = stitched clip: **scene A tail + gap + scene B head**
  (gap = silence, or the current procedural crossfade as scaffold)
- `repaint_start` / `repaint_end` = the gap span (seconds)
- `prompt` = style tags (can derive from the target scene's contract)
- `retake_variance` (0–1) = how adventurous the fill is

Masking is principled: untouched regions are pinned to source latents at every ODE
step (`torch.where(repaint_mask == 1.0, target_latents, zt_src)`) — A's tail and B's
head come back bit-faithful; only the seam is generated, conditioned on both sides.

### Shape B — refine the procedural transition (`cover`, or whole-span low-variance `repaint`)

1. `task="audio2audio"` with `ref_audio_input` = the procedural transition render and
   `ref_audio_strength` ≈ 0.5–0.8 (img2img-style; higher preserves more of the
   source). In acestep.cpp this is the `cover` task.
2. Whole-span `repaint` at low `retake_variance`.

The procedural output becomes the structural prior — it already encodes the right bar
count, target-key anchor, and energy contour.

### v1.5 features that matter for transitions

- **Structured metadata control: BPM, key/scale, time signature, duration** — matches
  the transition-in-TARGET-key rule (v1 only had loose tag adherence).
- **Audio understanding** (extract BPM / key / caption from input audio — the cpp
  server's `/understand`) — could auto-derive the prompt from the two scenes' renders.
- Also listed: track separation, **multi-track generation**, Vocal2BGM. Multi-track
  gen is worth watching — full-mix output is this approach's main mismatch with the
  per-layer model.

### Other API params of note (Python reference)

`retake_seeds`, `guidance_scale` (default 15), `infer_step`, `scheduler_type`
(euler/heun/pingpong), `edit_target_prompt`/`edit_target_lyrics` + `edit_n_min/max`
(flow-edit), `extend` task (left/right lengths), LoRA loading
(`lora_name_or_path` — Text2Samples LoRA exists for instrumental sample gen).

---

## Bundling / distribution

Two hard constraints from S&S history, both now cleanly satisfiable:

1. **Never in `extraResources`.** Weights are multi-GB — DMG-poison and a repeat of
   the codesign failure that got sample libs banned from the bundle. The **binary**
   is small and rides in `resources/<component>/{arm64,x86_64,win32-x64}/` like the
   other three natives, installed to the user-data bin dir via the
   `stem-splitter-installer.ts` pattern (SHA-256 drift detection → reinstall). The
   **weights** (~2.5 GB minimal) go download-on-demand as a versioned pack:
   a new entry in `src/shared/constants/sample-packs.ts` served by
   `PackDownloadService` (streamed download + progress IPC, size/sha256 verify,
   atomic staging install into `<userData>/sample-packs/<subdir>/`,
   `_pack-version.json` as install marker). Precedent for model-derived binary
   assets in a pack: the 44 MB CLAP `sas-patch-index-pack`. Hosting is an open
   trade-off: GCP `docs-assets` (consistent with every other pack; egress cost) vs
   pointing `downloadUrl` at HF resolve URLs (free bandwidth; zip-marker layout
   would need rework) — decide at Phase 2.

2. **Zero Python.** Previously this section required a Python/PyTorch/MLX sidecar
   and flagged the tension with the platform rule; **acestep.cpp resolves it**.
   Vendor it as a git submodule (precedent:
   `sas-stem-splitter/third_party/demucs.cpp`), build it with the existing
   per-OS native pipeline, and drive it as a sidecar process. Nobody — dev or user —
   installs Python at any step, including Gate 0.

**Alternative that avoids local compute entirely:** host GPU-side behind sas-gateway
([Replicate already serves ace-step](https://replicate.com/lucataco/ace-step);
per-render cost is pennies; slots into the existing quota system). Decide
local-vs-gateway **after** the quality gate, not before.

---

## Integration blueprint (code-path mapping, explored 2026-07-20)

Everything below exists today unless marked new. A transition IS a scene
(`loop_sections.scene_type='transition'`, Migration 073), which is why the render
path comes for free.

### 1. Bounce the material

- **Transition mixdown** (the procedural crossfade, playback-faithful):
  `render-cache-service.ts` → `ensureSceneRenderCached()` →
  `engine.sceneRenderOnly(sceneId, { loopBars, bpm, sampleRate,
  restorePluginState, endAllowanceSeconds: 1.0 })`, under the global render lock
  (`transition-render-lock.ts` — same stop-the-world UX as mastering/freeze/Ableton
  export). Caches in the `renders` table.
- **Repaint context** (Shape A input): from-scene + to-scene mixdowns via the same
  call, then stitch **A-tail + transition-span + B-head** with `wav-concat.ts`
  (`concatenateWavs`, formerly used by the retired `export_arrangement`). Tail/head slicing and
  final bar-snap/stretch via the bundled **sas-audio-tool** (the
  `renderSampleEffect` machinery — deliberately does not take the render lock).
- Renders anchor to the engine's negotiated device rate; ACE outputs 48 kHz —
  `engine.addAudioClip` auto-resamples on ingest (`ensureFileMatchesSampleRate`),
  so rate mismatch is a non-issue.

### 2. Build the prompt

`transition-designer-service.ts` → `buildTransitionMusicalContext(db, projectId,
dbSceneId)` already assembles the exact "Musical Context:" block (key/mode, BPM,
time-sig, bars, genre, chord summary, scene contract) for a transition scene;
`getSceneKeyLabel(fromSceneId/toSceneId)` gives the endpoint keys. Optionally run
the bounce through `/understand` for an auto-caption. v1.5 metadata control carries
BPM/key/duration structurally.

### 3. Call the sidecar

Two proven shapes; the spike picks one:

- **CLI per render** — the `stem-split-service.ts` pattern: `spawn(binary, args)`
  with line-delimited JSON progress on stdout and a hard timeout. Simplest; pays
  model-load per invocation.
- **Managed localhost server** — the audio-engine pattern: spawn `acestep.cpp`'s
  server on a local port, health-check `/health`, POST `/synth`. Keeps weights warm
  for the 🎲 retake loop; needs lifecycle management (kill on quit, port collision
  handling à la ERRANTRY 9998 lesson).

### 4. Host the result

Copy the **`placeLoopInTransition()`** template verbatim (it already does this for
stutter/chopped loop effects): rendered WAV → register in the sample library →
`createSampleTrackInScene()` → `engine.addAudioClip(engineTrackId, path, 0)` → the
ACE render appears as a **loop card in the transition's loops lane**, sitting beside
(not replacing) the procedural crossfade lanes. A/B = lane mutes; 🎲 retake = new
seed, new card; discard = delete the card. Fully non-destructive; the procedural
transition remains the fallback at all times. LOOP-B playback needs nothing new
(SimpleLoopPlayer plays whatever the scene renders to).

### 5. Post-processing

Crop repaint output back to the transition span; verify bar-tightness and, if
drifted, snap with sas-audio-tool stretch (authoritative tempo = project BPM).
Respect the 10s generation floor by always generating inside a stitched context
window for short transitions.

---

## Risks (ranked)

1. **Repaint seam quality is the whole ballgame.** v1's #1 documented limitation:
   *"Continuity Artifacts: unnatural transitions in repainting/extend operations"* —
   the exact failure mode a transition cannot have. v1.5 claims large gains
   (SongEval 8.12 vs Suno v5 7.87) but those are full-song **vocal** benchmarks, and
   its own page still admits repaint/extend can be unnatural. Dense electronic
   instrumental short clips are not what the leaderboards measure. → Gate 0;
   Steve's ear is the gate.
2. **Two new quality variables stack on top:** (a) **quantization** — Q4_K_M vs
   Q8_0 vs BF16 is untested for this use; (b) **cpp-port parity** — a community
   reimplementation can lag the reference pipeline in subtle ways. Gate 0 A/Bs the
   quants and validates the port itself, not just the model.
3. **Full-mix stereo output, not stems.** An ACE transition is a loops-lane rendered
   layer alongside (or replacing) the procedural lanes — it cannot produce per-track
   MIDI fades. Acceptable: it slots in as an additional lane in the Transition
   Designer.
4. **Bar-tightness unverified.** Even with metadata control, assume post-processing:
   trim / stretch / snap with existing sas-audio-tool machinery so the clip is
   exactly N bars at scene BPM.
5. **Seed sensitivity.** Mitigated by cheap retakes — maps onto the existing 🎲
   shuffle idiom.

---

## Windows

Answered 2026-07-26: **yes.**

- acestep.cpp publishes **pre-built Windows binaries**; backends on win-x64 are
  CUDA (NVIDIA), **Vulkan** (covers AMD/Intel/NVIDIA without the CUDA toolkit), and
  CPU. GPU-less boxes are minute-scale per clip — tolerable behind the existing
  render-lock offline UX, or served via the gateway fallback.
- Ship-time: add the vendored acestep.cpp to the per-OS native build
  (`scripts/build-native.js` Windows branch → `resources/<component>/win32-x64/`),
  exactly like audio-engine / audio-tool / stem-splitter (all three already build
  and run on MSVC 2022). Weights pack is OS-agnostic. Validate on the Windows box
  during a normal staggered release cycle.

---

## Roadmap (gated; NOT scheduled as of 2026-07-26)

Documented so the work is turnkey whenever it's picked up. Nothing below is agreed
to run yet.

- **Gate 0 — quality experiment (an afternoon, zero app code, zero Python):**
  build acestep.cpp on the dev Mac (`cmake`, Metal auto); `curl` the minimal GGUF
  set (+ Q8_0 DiT for the quant A/B, + 0.6B LM only if `/props` says it's
  required); bounce a real project's crossfade transition + neighbor scenes via the
  existing render path; run the matrix — Shape A repaint at 2–3 variance values,
  Shape B cover at 2–3 strengths, Q4 vs Q8, short (2-bar) vs long (8-bar)
  transition; crop outputs to the transition span for like-for-like A/B against the
  procedural render; record wall-clock + memory. **STOP: Steve's ear is the gate.**
- **Phase 1 (pass only) — spike behind a kill switch** (`SAS_ACE_TRANSITIONS=0`):
  "AI Alternative" control in the Transition Designer loops lane wired per the
  blueprint above; sidecar lifecycle managed like the stem splitter.
- **Phase 2 — distribution:** vendor submodule + resources staging + installer;
  weights pack entry + hosting decision (GCP vs HF); consent-gated first-use
  download with pack progress UI.
- **Phase 3 — Windows validation** on the release box; local-vs-gateway shipping
  decision for the GPU-less tail.
