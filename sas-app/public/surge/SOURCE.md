# surge-web 0.1.0

A headless WebAssembly build of Surge XT, modified by Signals & Sorcery, with the Surge XT factory presets.
Licence: GPL-3.0-or-later (see LICENSE). Copyright the Surge Synth Team and contributors.

- Source: https://github.com/signalsandsorcery/surge-wasm-headless/tree/d850f5b7c139c3e1bee56f9a9cf96096472caae3
- Commit: d850f5b7c139c3e1bee56f9a9cf96096472caae3
- Compiler: emcc (Emscripten gcc/clang-like replacement + linker emulating GNU ld) 7.0.5 (8a4769663e53a3b44b1da03809cb079b45e032a4)

Rebuild from that commit:

    ./scripts/init-wasm-submodules.sh
    ./scripts/build-wasm.sh
    ./scripts/package-web-release.sh 0.1.0
