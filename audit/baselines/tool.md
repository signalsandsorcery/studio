# Baseline — sas-audio-tool

- Date: 2026-06-09  SHA: 0c62172a  Branch: fable-refactor
- Command: `cmake -B build && cmake --build build -j8 && ./tests/parity_smoke.sh`
- Result: build **GREEN** (binary built + auto-staged to sas-app/resources/audio-tool/arm64, byte-identical — tree stayed clean). parity_smoke.sh **BLOCKED**: requires retired Python sas-processor reference → finding TOOL-002.
- Effective gate until TOOL-002 resolves: build succeeds.
