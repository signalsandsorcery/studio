# Neural timbre pass for Text2Voice (Tier 3) — design + licensing spike

**Status: research/design only. Nothing here is implemented; no weights are
shipped or pinned.** Written 2026-08 alongside the vox spec-v3 expression
engine, which is the prerequisite for this being worth doing at all.

## Why

WORLD (2016) is a source-filter vocoder: our pitch/timing control through it
is total and sample-accurate, but its buzzy artifact floor is audible and is
now the ceiling on realism — the expression engine (scoops, vibrato, drift,
formant shaping) fixes *behavior*, not *texture*. The industry-standard fix is
a neural pass that re-renders the timbre while preserving F0 and timing:
voice conversion (VC) applied AFTER our pipeline, per rendered lane.

Key property that makes this compose with everything we built: VC models in
this family are **F0-conditioned** — they keep the input's pitch curve (our
locked/expressed curve) and replace only the voice. The expression engine's
scoops, vibrato and glides pass straight through.

## Candidates (as of 2026-08)

| System | Code license | Voice source | Singing? | Notes |
|---|---|---|---|---|
| **kNN-VC** | MIT (WavLM + HiFi-GAN, both MIT) | **Reference AUDIO of the target voice** — no trained per-voice model at all | yes (any-to-any) | The licensing silver bullet: the "voice" is just WAVs the user supplies. |
| **RVC** | MIT (code) | Community-trained `.pth`/ONNX models — **license varies per model, usually none** | yes | Highest quality ceiling; ONNX exports exist (see rvc-base-onnx on HF, on-device ONNX/CoreML ports). |
| Seed-VC | GPL-family (VERIFY before any use) | zero-shot from short reference | yes | Real-time capable; license likely disqualifying for us. |
| OpenVoice V2 | MIT | zero-shot | speech-first | Singing quality unproven; keep an eye on it. |

## Recommendation

**Spike kNN-VC first.** Reasons:

1. **Zero model-licensing exposure.** The entire stack (WavLM encoder, kNN
   matching, HiFi-GAN vocoder) is MIT with published weights. The *voice*
   is 1–5 minutes of target-speaker audio the USER provides — Steve singing,
   a licensed session vocalist, a public-domain recording. We never
   distribute a voice; we distribute a converter.
2. **Fits the existing install pattern exactly**: the three base checkpoints
   are a downloadable "model" in the `vocal-model-installer` sense (pinned
   sha256, atomic install); the reference audio is BYO, like credentials.
3. **Simple runtime**: encoder + vocoder are exportable to ONNX; the kNN
   step is plain matrix math we can do in the main process or a tiny
   sidecar. No Python at runtime (policy: reuse bundled binaries).

**RVC second**, as a power-user path: support user-installed RVC ONNX models
(BYO-model — we provide the runtime, the user provides the model and owns its
license). Do not curate or mirror community models; most carry no license and
many clone real artists.

## Hard rules (carry into any implementation)

- **Never ship, mirror, or link curated voice models of identifiable
  singers.** BYO only, with an in-panel notice that cloning a real person's
  voice requires their permission. This is the sample-libs download-only
  policy plus a consent dimension.
- The pass is OFF by default and per-lane opt-in (a "Timbre" picker next to
  the voice picker: `WORLD (default) | kNN voice… | RVC model…`).
- Kill switch env var like the other risky subsystems.
- The converted WAV replaces the lane WAV BEFORE `writeAudioClip`, so
  freeze, deep export, and the arranger see nothing new.

## Sizing (estimate, unvalidated)

- Downloads: WavLM-Large ~1.2 GB (there are distilled ~300 MB variants worth
  qualifying first), HiFi-GAN ~55 MB. Piper/Kokoro precedent says the
  installer UX handles this fine, but qualify the distilled encoder first.
- Latency: reported ~0.5–2× realtime on Apple-silicon CPU for the full
  kNN-VC chain; a 15 s lane lands in the tens of seconds. Acceptable for an
  offline per-generate pass; NOT acceptable inside the play path (it never
  runs there).
- Integration surface: one new `vocal-timbre-service.ts` + installer manifest
  entries + a panel picker + spec plumbing for a `timbre` request field.
  No engine (C++) changes at all.

## Open questions for the spike

1. Does kNN-VC hold pitch EXACTLY (it should — F0 comes from the source
   features) — verify with `check_vox_pitch.py` through the full chain.
2. Distilled WavLM quality on our WORLD-rendered input (robotic input is
   out-of-distribution for these encoders; RVC anecdotally handles synthetic
   input well, kNN-VC needs testing).
3. Whether the kNN step wants the reference matched in register — if so,
   pre-shift reference audio once at import with the existing tooling.

Sources: [seed-vc](https://github.com/Plachtaa/seed-vc) ·
[rvc-base-onnx](https://huggingface.co/ohnoitsaninja/rvc-base-onnx) ·
[RVC overview](https://en.wikipedia.org/wiki/Retrieval-based_Voice_Conversion) ·
[on-device RVC via ONNX/CoreML](https://web.navan.dev/posts/2025-10-26-vocal-separation-and-rvc-onnx-coreml.html)
