# sas-fx-rack

Five effects of Studio on the Web: **Delay, Chorus, Filter, Drive and Tremolo**.

The Web app plays a song with Web Audio. Its EQ, compressor, limiter and reverb are made of the browser's own nodes.
These five are computed by a small program of our own. That program is this folder: Rust, built as one WebAssembly
module, run on the browser's sound thread by an AudioWorklet. A played song and an exported file go through the same
module.

The effects themselves are not written here. They come from [Cantrips](https://github.com/signalsandsorcery/cantrips-audio-dsp),
our library of sound parts, where each one names the published work it was written from. Cantrips has a *rack*: effects
in a row that can be added, removed, moved, switched off and turned while the sound runs, without a click. This folder
puts that rack behind plain functions that a worklet can call. It is glue, about 200 lines.

## Build it

In `sas-app`:

```sh
npm run build:web-modules
```

This builds the loop engine and this module. (`npm run build:loop-web` is the same command.) It needs the Rust
toolchain that the pin names, with its `wasm32-unknown-unknown` target. With rustup:

```sh
rustup toolchain install 1.100.1 --target wasm32-unknown-unknown
RUSTUP_TOOLCHAIN=1.100.1 npm run build:web-modules
```

The first build fetches Cantrips at the commit that `Cargo.lock` names.

The module is written to `sas-app/public/fx-rack/fx_rack.wasm`, with `fx_rack.json` beside it. Neither is in the
repository. The page is not built without the module, and its build says which command is missing.

To run this folder's own tests: `cargo test` here.

## How the page knows it has the right module

`sas-app/src/renderer/services/browserFxRack.pin.json` holds four things:

| | |
|---|---|
| `source` | a sum over `Cargo.toml`, `Cargo.lock` and `src/` of this folder |
| `rustc` | the compiler |
| `sha256` | the bytes of the module that is published with the page |
| `knobs` | for each effect, for each knob: lowest value, highest value, start, and whether it is a choice |

The build stops if the source, the compiler or a knob is not what the pin says. The same source and compiler can give
other bytes on another computer, so `fx_rack.json` says what this build is, the page is built with that digest, and the
browser refuses a module with any other.

After a deliberate change here, write a new pin:

```sh
node scripts/build-fx-rack.js --pin     # in sas-app
```

and commit the pin with the change.

## How it is used

One program serves a whole audio context. Every chain of effects, a track's or a panel's, is one rack in it, named by a
number. The worklet (`sas-app/public/fx-rack/worklet.js`) writes a block of sound into two buffers, calls `fx_process`,
and reads the block back.

| Function | What it does |
|---|---|
| `fx_start(rate)` | starts the program for a sample rate (8,000 to 192,000 Hz) |
| `fx_buffer(side)` | where a side's block is written and read: 0 left, 1 right |
| `fx_rack_new()`, `fx_rack_drop(rack)` | a new, empty rack (0: there is none), and its end |
| `fx_insert`, `fx_remove`, `fx_move` | an effect in, out, or to another place, each with a fade |
| `fx_bypass(rack, at, off)` | an effect off or on, with a fade |
| `fx_set(rack, at, knob, value)`, `fx_get` | a knob; a value outside its range is brought into it |
| `fx_process(rack, frames)` | up to 1,024 frames through a rack, in place |
| `fx_knobs(kind)`, `fx_knob(kind, knob, fact)` | what knobs an effect has: the build reads the pin's table from these |

An effect's kind is a number: 0 delay, 1 chorus, 2 filter, 3 drive, 4 tremolo.

**Memory.** A delay holds three seconds of sound for each side: 1.15 MB at 48 kHz. Asking the browser for that much
while a song plays can take longer than one block of sound. So `fx_start` takes the memory of four delays once and
keeps it: the whole program holds 5.6 MB from its start, at 48 kHz. A fifth delay at the same time asks the browser
for 1.15 MB more when it is made.

## Add a sixth effect

1. **Write it in Cantrips**, not here: the effect, its knobs, its tests and the work it is written from. Give it a kind
   in `cantrips::rack::effects`, at the **end** of `Kind::ALL`. The numbers of the five must stay as they are: songs
   and the page's table go by them.
2. **Here:** put the new Cantrips commit into `rev` in `Cargo.toml` and run `cargo update -p cantrips`. `src/lib.rs`
   needs no new code; add the number to the comment on `kind`.
3. **In `sas-app`:** `node scripts/build-fx-rack.js --pin`. The pin's `knobs` table now has a sixth entry.
4. **Give it a row** in `sas-app/src/shared/sasplay/panel-fx.ts`: an id that begins with `web-`, a name, `rack: 5`, and
   its knobs in the module's order with the module's ranges and starts. `browserPanelFxRack.test.ts` compares the rows
   with the pin and is red until they agree. The worklet and the code that builds a chain need no change.
5. **Name it** where the five are named: the notice in `browserFxRack.ts` for a module that could not be loaded, and
   the list of offered effects in `tests/e2e-web/panel-effects.spec.ts`. Add a case that hears it to
   `tests/e2e-web/rack-effects.spec.ts`.

A page that was built before the sixth effect keeps it in a song that has it, does not play it, and lists it as "not
available in this version".

Changing the *sound* of one of the five is another matter: old songs would sound different. Make a new kind instead.

## Not done

- A fifth delay at the same time asks the browser for memory on the sound thread.
- What the five cost is measured as wasm in Node, and not yet in a browser. The figures are of the Cantrips rack that
  this module wraps, from its `node tools/rack-cost.mjs` at the commit named in `Cargo.toml`, `7b56e3a`: medians of
  five runs on an Apple M1 with a load of 2.0 to 2.3. A block of 128 frames at 48 kHz takes 24 µs with all five in a
  chain, 0.9 % of the time a block has, and 74 µs with sixteen effects, 2.8 %. Making a delay takes 16 µs at most in
  memory that was taken at the start. In memory that is new to the program, which is the fifth delay above, the
  slowest took 1.6 ms, 58 % of a block.
- The sound of the five has not been judged by ear. Their ranges and starting values are first numbers.
- Nothing here is tied to a song's tempo: a delay's time is in milliseconds.

## Licence

MIT.
