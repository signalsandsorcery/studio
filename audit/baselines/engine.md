# Baseline — sas-audio-engine

- Date: 2026-06-09  SHA: 0c62172a  Branch: fable-refactor
- Command: `cmake -B build-tests -DBUILD_TESTS=ON && cmake --build build-tests -j8 && (cd build-tests && ctest --output-on-failure)`
- Result: **GREEN** — 155/155 tests passed, 2.56s (stub-mode unit tests; incremental build). Exit 0.
- Note: integration tests (BUILD_INTEGRATION_TESTS) not run — require full OE build.
