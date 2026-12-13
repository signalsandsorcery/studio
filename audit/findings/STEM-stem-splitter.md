# Findings — sas-stem-splitter (C++ demucs.cpp wrapper) — W7 completed S5b 2026-06-09

### STEM-001 Zero tests (seed) — refined by W7
- Severity: P2   Category: test-gap   Tier: A   Status: open
- W7's harness shape (weights can't live in CI): (1) missing-weights run → clear "download weights" error BEFORE audio load, (2) missing-input run → error BEFORE the ~320MB model load, (3) progress-bounds unit (percent clamped to [0,100]).

## W7 findings (calibrated)

### STEM-013 Input file validated only AFTER all four ~80MB models load
- Severity: P2 (UX: first-run failure burns the slowest step first)   Category: bug   Tier: B (batch B-007)   Status: open
- Files: src/cli.cpp:85-103 — add std::filesystem::exists(input) check before model load.

### STEM-010 Missing-weights error lacks setup guidance
- Severity: P2 (THE first-run contributor failure mode)   Category: docs/bug   Tier: B (B-007)   Status: open
- Files: src/inference.cpp:29-53 — error should name SAS_STEM_SPLITTER_MODEL_PATH, the expected htdemucs_ft_*.ggml layout, and the download source. Pairs with the Phase-5 README refresh.

### STEM-011 output_sample_rate: no upper bound after parse
- Severity: P2   Category: bug   Tier: B (B-007)   Status: open — cap at 384000.

### STEM-015 load_mp3 FILE* not RAII-wrapped
- Severity: P2 (paths currently all fclose; exception-unwind hole is speculative)   Category: smell   Tier: B   Status: open

### STEM-014 No OOM guard / progress during whole-file load (+600MB peak with models)
- Severity: P2   Category: perf   Tier: B   Status: open — catch bad_alloc → OUT_OF_MEMORY envelope; progress tick around audio load.

### STEM-012/016/017/018/019/020 minors
- progress percent unbounded if called directly; stb_vorbis.c include-guard hygiene; no post-write stem size validation (disk-full edge); hardcoded 4-stem name array (pin to demucs.cpp version); float-only stem output undocumented; progress-stage contract uncommented.
- Severity: P2→P3   Tier: B/C   Status: open
