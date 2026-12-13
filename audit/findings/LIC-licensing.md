# Findings — licensing

### LIC-001 Missing LICENSE files; sas-cli says UNLICENSED
- Severity: P1   Category: licensing
- Tier: B (mechanical, but submodule commits need ask)   Status: open (Phase 4)
- Files: ../sas-plugin-sdk, ../sas-loops-plugin, ../sas-stems-plugin, ../sas-synth-plugin (declare MIT in package.json, no LICENSE file); sas-cli/package.json (`"license": "UNLICENSED"`); sas-gateway pyproject/requirements (no license field)
- Proposed fix: add MIT LICENSE files (copy sas-drum-plugin's text); sas-cli → GPL-3.0-or-later (in-tree); gateway license field. Phase 4.
- Decision: in-tree half DONE S9 (sas-cli UNLICENSED→GPL-3.0-or-later; push-bridge + ableton-extension license fields added). Submodule LICENSE files ride in B-008. Gateway license notation lands with its README pass (Phase 5).
- Fixed-in: (S9 commit) — submodule half pending B-008

### LIC-002 No THIRD_PARTY_NOTICES; weights + preset provenance unverified
- Severity: P1   Category: licensing
- Tier: A (new doc)   Status: open (Phase 4)
- Files: (new) THIRD_PARTY_NOTICES.md at root
- Evidence: C++ vendored set known (OE GPL3/commercial, OF via OE, demucs.cpp MIT, libsamplerate BSD-2, libebur128 MIT, signalsmith-stretch/linear MIT, dr_libs PD/MIT-0, minimp3 CC0, stb PD, Eigen MPL-2.0, nlohmann/json MIT). UNVERIFIED: htdemucs_ft ggml weight license; Surge XT preset JSONs provenance (47 files in sas-app/resources/OE-presets/SurgeXT/).
- Proposed fix: write notices file + verify the two unknowns; npm/pip sections generated via license-checker / pip-licenses. Phase 4.
- Decision: THIRD_PARTY_NOTICES.md + PLUGIN-LICENSING.md written S9. demucs.cpp MIT verified from its LICENSE file; weights flagged with the upstream discussion link (facebookresearch/demucs#327) as a verify-before-release TODO; Surge preset provenance TODO remains (user knows the presets' origin — ask at Phase 5).
- Fixed-in: (S9 commit) — two provenance TODOs remain in the notices file by design
