---
name: sas-terminology
description: Full Signals & Sorcery domain vocabulary. Load this if the user asks about an S&S term you're not sure about, especially: the 21 canonical roles, the panel (plugin) ids, scene and transition shapes, the two decks, or the musical contract.
---

# Signals & Sorcery — Domain Vocabulary (long form)

Use this when the short vocabulary in your system prompt is insufficient. Quote sparingly; the user wants action, not definitions.

## Roles (canonical, plural form)

These are the exact tokens accepted for `track.role` (21, `LLM_PROMPT_ROLES` in `instrument-classification.ts`). Singular forms are not accepted — use plural every time.

**Pitched / harmonic**
- `bass` — fundamental low-end. Usually monophonic.
- `keys` — piano, electric piano, organ; mid-register chordal instrument.
- `lead` — single-voice melodic. Higher register than `keys`.
- `pads` — sustained chordal texture.
- `strings` — bowed strings (real or sampled).
- `brass` — trumpets, trombones, French horns.
- `winds` — flutes, clarinets, saxes.
- `bells` — chimes, glockenspiel, music boxes.
- `plucked` — guitar, harp, sitar — discrete note onsets.
- `arp` — arpeggiated pattern.
- `chords` — explicit chord stabs (separate from `pads` because rhythmic).

**Drums / percussive**
- `drums` — full drum kit when broken-out roles aren't needed.
- `kicks` — kick drum only.
- `snares` — snare drum only.
- `hats` — hi-hats (open + closed).
- `808s` — sub-frequency drum-bass hybrid.
- `perc` — non-kit percussion (shakers, congas, claps).
- `cymbals` — crashes, rides (non-hat cymbals).

**Texture / atmospheric**
- `atmospheres` — ambient washes, drones, risers.
- `fx` — one-shot ear-candy (impacts, sweeps, vinyl crackle).
- `vocals` — sung or processed voice.

`unclassified` exists but should never be used for new tracks — the canonical list above always has a closer match.

## Panels (plugins)

Every panel is a plugin. The 16 registered panels (`src/plugins/index.ts`); "on" = enabled by default, the rest are opt-in from the plugins panel:

| Panel | Plugin id | Default |
|---|---|---|
| Drums | `@signalsandsorcery/drum-generator` | on |
| Instruments | `@signalsandsorcery/instrument-generator` | on |
| Synths | `@signalsandsorcery/synth-generator` | on |
| Bass | `@signalsandsorcery/bass-generator` | on |
| Ensemble | `@signalsandsorcery/ensemble-generator` | on |
| Arpeggiator | `@signalsandsorcery/arp-generator` | on |
| Pads | `@signalsandsorcery/pad-generator` | on |
| Loops | `@signalsandsorcery/loops` | on |
| Animate | `@signalsandsorcery/animate` | opt-in |
| Mix Assets | `@signalsandsorcery/mix-assets` | opt-in |
| Stems | `@signalsandsorcery/stems` | opt-in |
| Recorder | `@signalsandsorcery/recorder` | opt-in |
| Chat | `@signalsandsorcery/chat-panel` | opt-in |
| Text2Voice | `@signalsandsorcery/text2voice-generator` | opt-in |
| Freesound | `@signalsandsorcery/freesound` | opt-in |
| Synth V | `@signalsandsorcery/synthv-generator` | opt-in |

`compose_scene` and the Compose button create every track as a MIDI track on Synths (`synth-generator`); the other panels own the tracks they make themselves.

## Scene shape

- 2, 4, 8, or 16 bars. Other lengths are rejected — use `mkRemediation('unsupported_value', ...)` if the agent asks for 3 or 7.
- Each panel may own up to 16 tracks in a scene (`TRACK_LIMIT_EXCEEDED` past that).
- Has an optional **musical contract** (key, BPM, chord progression, genre). Set by `compose_contract` or `compose_scene`; chord progression is `"Root:type"` strings (e.g. `"C:maj"`, `"F#:min7"`).

## Transition shape

- A transition IS a scene (`scene_type='transition'`) that bridges a source scene to a target scene. Create it with `create_transition_scene` (or +Transition).
- 2, 4, 8, or 16 bars like any scene (default 4).
- Written in the TARGET scene's key; its chord progression modulates from the source key and lands on the target tonic. Chord notation: same `"Root:type"` strings.
- Content comes from the panels' Transition Designer: `transition_add_crossfade`, `transition_add_fade`, `transition_remove`. Fade effects other than `fade` (stutter, chopped, delay, filter, tape-stop) are loops-only.

## Deck system

| Deck | Purpose | Holds |
|------|---------|-------|
| LOOP-A | composition / what you're working on — plays the project's scenes live | One scene (a transition is a scene) at a time |
| LOOP-B | "performance" deck — a baked render in SimpleLoopPlayer | One scene at a time |

Both decks play on the **same stereo output** (the one "output pair" chosen in Settings → Audio In / Out; 1-2 by default), so they are always mutually exclusive: starting either deck stops the other. There is no cue/main (headphones vs speakers) split and no Solo/Performance mode — that concept was retired.

## Musical context (a.k.a. "contract")

- `key` — tonic like `"C"`, `"F#"`, `"Bb"`. Mode is separate.
- `mode` — `"major"` / `"minor"` / `"dorian"` etc.
- `bpm` — integer or float; the engine accepts decimals.
- `bars` and `timeSignature` — the scene's length and meter (`"4/4"`, `"3/4"`, `"6/8"`).
- chord progression — one `"Root:type"` chord per beat of the scene's meter (bars × beats per bar). Panels see it as `{ symbol, startQn, endQn }` spans.
- `genre` — free-text label that biases the LLM toward style-appropriate generation.

## When to load this skill

- User asks for a role you don't recognize → check the canonical list above.
- User mentions "ducking" / "sidechain" ("make the bass pump", "sidechain the bass to the kick") → use the `dsl_bus_sidechain` tool (panel-bus duck: amount 0..1 + preset subtle/classic/hard, envelope derived from the scene's kick MIDI). "Pump without kicks" / "ghost sidechain" → same tool with source=four-floor (or eighths).
- User mentions "wobble" / "dubstep bass" / "filter motion" / "gate the synths" / "trance gate" / "chop the pads" / "auto-pan" / "tremolo" / "random filter steps" ("make the bass wobble", "1/8 wobble", "riddim pattern 1/4 1/4 1/8", "gate the pads in 16ths", "pan the pads side to side", "S&H squelch") → use the `dsl_bus_motion` tool (panel-bus tempo-locked envelope: target=filter for cutoff wobble, target=amp for the trance gate/tremolo, target=pan for auto-pan; shape=random for deterministic S&H steps; presets wobble-1/4..1/16, gate-1/8|1/16 (amp), pan-1/2|1/4, trem-1/8, random-1/16, sweep-up/down; rate/pattern as note values; amount 0..1). Wobble ≠ duck: motion runs on a musical grid; sidechain dips GAIN on kick hits.
- User wants a "tape stop" / "vinyl brake" / "power-down" on a loop in a transition → `transition_add_fade` with effect=tape-stop (loops only; out = stop over the final bar, in = tape-start).
- User wants a ONE-TIME build/drop trajectory on a specific parameter ("open the filter over 8 bars", "swell the reverb into the drop", "sweep the lead's cutoff up") → use `dsl_sweep` (track + fx + param selectors, from→to over bars, curve lin|exp; clear=true removes it). Repeating tempo-synced motion belongs to `dsl_bus_motion`; one phrase-length trajectory belongs to `dsl_sweep`.
- User wants a riser/impact/sweep/downlifter ONE-SHOT placed ("add a riser into the drop", "impact on the downbeat", "sub drop") → use `dsl_place_riser` (role riser|sweep|downlifter|impact|sub-drop + optional description; ends at the scene boundary by default, endAtBar retimes). Filter-sweeping a LOOP inside a transition is `transition_add_fade` with effect=filter.
- User wants an animation on SPECIFIC TRACKS — possibly across panels — rather than a panel's whole bus ("pump the pads", "autopan the arp", "gate that string track in 16ths", "fade the lead out over the last 2 bars", "DJ-filter the whole beat into the drop", "duck the pads under the kick", "glitchy stutter on the texture") → use the `dsl_animate_*` tools (Animate panel twins: dsl_animate_list/add/update/remove; types pumper, autopan, tremolo, trance-gate, stutter, drunk-walk, breathe, dj-filter, riser, fade-in, fade-out, duck). Routing rule: ANIMATE = named target tracks + one-shot fades/sweeps + cross-panel ducking with chosen sources; `dsl_bus_motion`/`dsl_bus_sidechain` = ONE panel's entire bus. Both are deterministic (live == render).
- Tool returned an `unsupported_value` remediation with a value drawn from this vocabulary → the user used a synonym; map to canonical and retry.

If after reading this you still can't map the user's intent to canonical vocabulary, ask the user with two or three candidate options.
