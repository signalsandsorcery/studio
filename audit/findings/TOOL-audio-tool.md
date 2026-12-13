# Findings — sas-audio-tool (C++ DSP CLI) — W7 completed S5b 2026-06-09

### TOOL-001 No C++ unit tests (seed) — refined by W7
- Severity: P2   Category: test-gap   Tier: A   Status: open
- W7's top candidates: (1) normalize-on-silence (peak==0 guard + LUFS 0-gain), (2) detect-key on noise/constant signal (NaN rejection), (3) smoke with hostile numeric args (`--db abc`, `--q 0.0001`, `--stutter-repeats -1`) asserting error envelopes not crashes.

### TOOL-002 Broken parity gate — FIXED (1700bf32): self-contained tests/smoke.sh (19 checks). Follow-up for W7+: no `--help` (UNKNOWN_COMMAND envelope) — agent/contributor legibility gap, pairs with porting sas-cli ergonomics into the embedded CLI.

## W7 findings (calibrated)

### TOOL-010 std::stod/stoi without try/catch in several commands → crash instead of error envelope
- Severity: P1 (CLI contract: garbage args must produce the JSON error envelope)   Category: bug   Tier: B (batch B-007)   Status: open
- Files: src/cmd_effects.cpp:180, cmd_trim_range.cpp:48-59, cmd_compress.cpp:45-48, cmd_reverb.cpp:83-85 (cmd_convert.cpp:45-50 shows the correct guarded pattern)

### TOOL-012 meter unvalidated; stutter_repeats has no upper bound
- Severity: P2   Category: bug   Tier: B (B-007)   Status: open — memory-exhaustion vector via huge repeats.

### TOOL-013 frames×channels multiplication can overflow size_t cast on >2GB files
- Severity: P2 (edge: needs multi-GB WAV)   Category: bug   Tier: B (B-007)   Status: open
- Files: src/wav_io.cpp:44, cmd_convert.cpp:59, cmd_pitch_shift.cpp:334

### TOOL-015 eq/filter q accepted unbounded → NaN biquad coefficients at extreme q
- Severity: P2   Category: bug   Tier: B (B-007)   Status: open — clamp q to (0, 100].

### TOOL-016/017 detect-key: -inf confidence serialized on zero-variance chroma; missing zero-channel guard
- Severity: P2   Category: bug   Tier: B (B-007)   Status: open — emit INSUFFICIENT_SIGNAL instead.

### TOOL-011/014/018 numeric-edge trio: limit threshold denorms (needs runtime confirmation), loudness -inf JSON on silence, analyze silently empty under FRAME_SIZE
- Severity: P2/P3   Category: smell   Tier: B   Status: open

### TOOL-020/021 minors: resample +8-frame over-alloc comment; tmp-file suffix uses bare pid
- Severity: P3   Tier: C   Status: open

### Checked-OK (do not re-report)
- TOOL-019 multi-channel deinterleave: guarded upstream (channels validated 1|2) — agent self-resolved.
