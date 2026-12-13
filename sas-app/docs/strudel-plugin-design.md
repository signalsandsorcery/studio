# Strudel Live Coding Plugin — Design Document

**Status**: IMPLEMENTED, THEN UNSHIPPED (2026-07-25) — built as the **"Code"
panel** in [`sas-livecode-plugin`](https://github.com/shiehn/sas-livecode-plugin)
(`@signalsandsorcery/livecode-generator`), then removed from the default
builtin set after hands-on evaluation. The plugin repo and the full sas-app
integration are preserved (integration commit `48fb06a7`; the follow-up unship
commit reverts only the registration) — reviving it is a single revert. The
SDK 2.45.0 Surge XT gate methods it introduced remain part of the host surface.

The implementation went further than this document proposed: the mini-notation
parser + evaluator are **our own TypeScript implementation** (no `@strudel/*`
dependencies at all), which makes the Licensing section below obsolete — no
AGPL code enters the codebase, and the plugin ships as a normal `builtIn: true`
sibling package (MIT) rather than an external AGPL-isolated repo. The core
architecture insight (evaluate patterns → write MIDI via the host → the engine
plays; never run Strudel's audio engine) is exactly what shipped. Key deltas
from this doc: one code document per scene with named layers (layer name =
stable track identity); `d()` chord degrees re-rooted per-beat as the
conformance flagship; drum names split into per-voice tracks; panel gates on
Surge XT + the drum library. See the plugin repo's README for the v1 language.

---

**Original status**: Exploration / Future Work (post core plugin stabilization)

---

## Vision

A plugin for the Signals & Sorcery Loop-A workstation that lets users write **Strudel mini-notation** patterns which are converted to MIDI and played through **Surge XT** (or any synth) tracks in the engine. This combines the expressive power of live coding syntax with the rendering and mixing capabilities of the existing audio engine.

---

## Core Architecture

### The Key Insight

**Don't run Strudel's audio engine.** Use Strudel's pattern evaluation library as a pure DSL — parse mini-notation, evaluate patterns, then write the resulting notes as MIDI clips into engine tracks.

```
User writes Strudel code
        ↓
@strudel/core evaluates pattern
        ↓
Scale mapper constrains notes to active chord/scale
        ↓
host.writeMidiClip() writes MIDI to engine track
        ↓
Surge XT (or any loaded synth) plays the MIDI
        ↓
Engine renders everything together ✓
```

### Why This Approach

- **Rendering works for free** — Strudel output is just engine tracks like everything else
- **No clock sync needed** — no second audio engine to synchronize
- **Chord awareness is natural** — we control the note pipeline, so constraining to chords/scales is a simple mapping step
- **Fits the existing plugin SDK** — `createTrack()`, `writeMidiClip()`, `loadPlugin()` are already available

---

## Licensing

**Strudel is AGPL-3.0.**

### Strategy: Separate Repository

The Strudel plugin lives in its **own repo** under AGPL-3.0, installed on-demand by users. S&S core does not bundle any Strudel code.

- The plugin SDK interface is a boundary — the plugin is AGPL, S&S core is proprietary
- Same model as optional GPL plugins in WordPress, Blender add-ons, etc.
- **Critical rule**: Never copy Strudel source code into the S&S core repo
- Only dependency needed: `@strudel/core` (pattern evaluator) — not WebAudio, not UI components

### External Plugin Loading

This plugin would use the external plugin system (`sas-plugin://` protocol, UMD loader) already built into the platform.

---

## Key Design Challenges

### 1. Timeline Mapping

Strudel thinks in **cycles**, the engine thinks in **bars/beats**.

**Proposed mapping**: 1 Strudel cycle = 1 bar (at the scene's BPM)

This is configurable per-pattern if needed, but 1:1 is the intuitive default.

### 2. Chord Progression Awareness

Since we convert patterns to MIDI before writing, note constraining happens at the conversion step:

1. Plugin reads the current chord progression from the scene
2. Pattern evaluation produces abstract pitch values
3. A **scale mapper** snaps pitches to the active chord/scale at each beat position

Levels of sophistication:
- **Basic**: Snap all notes to the current scale (avoid dissonance)
- **Better**: Snap to chord tones on strong beats, allow passing tones on weak beats
- **Best**: AI-aware mapping that considers voice leading and harmonic function

### 3. Surge XT Preset Management

Options:
- Bundle a curated set of presets with the plugin (bass, pad, lead, pluck, etc.)
- Let users pick from their installed Surge XT presets
- Provide sensible defaults that can be overridden

### 4. Live Editing UX

The plugin panel would include:
- A code editor (Monaco or CodeMirror) with Strudel syntax highlighting
- Live preview: re-evaluate pattern → rewrite MIDI clips on each edit
- Pattern templates / snippets for quick starting points
- Visual feedback showing the generated MIDI pattern

---

## Phased Implementation

### Phase 1 — Procedural Templates (MVP)

**Goal**: Prove the architecture works end-to-end.

- Hardcoded Strudel templates per instrument role:
  - `bass`: root-note patterns following chord roots
  - `arp`: arpeggiated chord tones
  - `pad`: sustained chord voicings
  - `drums`: rhythmic patterns (not pitch-constrained)
- User picks a template → plugin generates MIDI → writes to engine track
- Basic scale mapping (snap to current chord/scale)
- Single Surge XT preset per role

### Phase 2 — User-Editable Patterns

**Goal**: Let users write and edit Strudel code directly.

- Code editor in the plugin panel
- Real-time pattern evaluation and MIDI preview
- Strudel mini-notation documentation/cheat sheet in the UI
- Save/load custom patterns
- Multiple simultaneous patterns (multi-track)

### Phase 3 — AI-Generated Patterns

**Goal**: Use LLMs to generate Strudel patterns from natural language.

- `host.generateWithLLM()` already exists in the plugin SDK
- Prompt engineering: describe the chord progression + style → get valid Strudel mini-notation
- User can iterate: "make it more syncopated", "add ghost notes", "simplify"
- AI respects chord constraints by generating scale-aware patterns

### Phase 4 — Advanced Features

- Pattern morphing / interpolation between scenes
- Probability and randomization (Strudel's `?` and `|` operators)
- MIDI CC patterns for filter sweeps, etc.
- Multi-cycle patterns that span multiple bars
- Pattern chaining for arrangement-level composition

---

## Technical Dependencies

| Dependency | Purpose | License |
|------------|---------|---------|
| `@strudel/core` | Pattern evaluation engine | AGPL-3.0 |
| `@strudel/mini` | Mini-notation parser | AGPL-3.0 |
| Surge XT | Synth engine (already in S&S) | GPL-3.0 |
| Plugin SDK | `createTrack`, `writeMidiClip`, `loadPlugin`, `generateWithLLM` | Proprietary (S&S) |

### SDK Methods Used

```typescript
// Track creation
host.createTrack({ name: 'Strudel Bass', type: 'instrument' })

// Load synth
host.loadPlugin(trackId, 'surge-xt', presetPath)

// Write generated MIDI
host.writeMidiClip(trackId, sceneId, midiNotes)

// Read chord progression for scale mapping
host.getData('scene', 'chord-progression')

// AI generation (Phase 3)
host.generateWithLLM({ prompt: '...', model: 'default' })
```

---

## Open Questions

1. **Should the plugin support Strudel's sample playback?** (e.g., `s("bd sd hh")` loading audio samples instead of using MIDI+synth). This would use `host.loadAudioFile()` instead of MIDI clips.

2. **How granular should the live-update cycle be?** Re-evaluate on every keystroke? On save? On a debounced timer?

3. **Should patterns be stored as Strudel code or as evaluated MIDI?** Storing code is more flexible; storing MIDI is more portable. Probably both — code as source of truth, MIDI as rendered cache.

4. **Can we support Strudel's `stack` and `cat` for multi-layer patterns?** Each layer could map to a separate engine track.

5. **What's the minimum viable Surge XT preset set?** Need to identify ~10 versatile presets that cover common roles.

---

## References

- [Strudel Documentation](https://strudel.cc)
- [Strudel GitHub](https://github.com/tidalcycles/strudel)
- [Strudel Mini-Notation](https://strudel.cc/learn/mini-notation)
- [S&S Plugin SDK Types](../src/shared/types/plugin-sdk.types.ts)
- [S&S External Plugin Loading](../src/plugins/sdk/)
