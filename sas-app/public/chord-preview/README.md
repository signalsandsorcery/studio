# Chord Preview Sample

This folder lives in Vite's `public/` directory so the renderer can
`fetch('./chord-preview/piano-c4.mp3')` it directly. The preview
(`src/renderer/services/chord-preview-player.ts`) plays the progression
as whole notes at scene BPM by pitch-shifting a single bundled note —
no engine round-trip, no Surge XT, no new dependencies.

At build time Vite copies everything in `public/` into `dist/renderer/`;
electron-builder then packages `dist/renderer/**/*` via the existing
`build.files` entry in `package.json`. No additional packaging config
is required.

## Current file

| Property | Value |
|---|---|
| Filename | `piano-c4.mp3` |
| Pitch | C4 (MIDI 60) |
| Format | MP3, 128 kbps, stereo, 44.1 kHz |
| Size | 219 KB |
| Source | [Salamander Grand Piano v3](https://archive.org/details/SalamanderGrandPianoV3) — `C4v8.mp3` (velocity layer 8), mirrored via [darosh/samples-piano-mp3](https://github.com/darosh/samples-piano-mp3) on npm (`@audio-samples/piano-mp3-velocity8`). |
| License | **CC-BY 3.0** — Alexander Holm. Attribution is required; see the Credits section below. |

## Credits

This project's chord preview uses a single sample from the **Salamander
Grand Piano v3** multisample library by **Alexander Holm**, licensed
under [Creative Commons Attribution 3.0](https://creativecommons.org/licenses/by/3.0/).
The sample is unmodified; only a single note (C4, velocity layer 8) is
used, and pitch-shifting is applied at playback time.

If the app's About / Credits screen exists or is added, this attribution
belongs there as well.

## Why C4

The preview voicings are close root-position in octave 4 (C4–B4 + 7th),
which keeps every pitch within ±1 octave of the sample. Pitch-shifting by
`playbackRate = 2^((midi - 60) / 12)` is acceptable over that range; it
degrades audibly beyond an octave.

## Behavior when the file is absent

`ChordPreviewPlayer.play()` resolves silently and emits an `error` event
with a "sample not available" message. The UI falls back to a small "preview
unavailable" hint next to the button. This lets the code ship before the
asset does.

## Replacing the sample

If the default Salamander sample needs to be swapped (e.g. shorter decay,
different timbre, own-recorded), the replacement must be:

- Exactly C4 (MIDI 60).
- Any format Web Audio can `decodeAudioData` (mp3, ogg, wav, flac — mp3 preferred for size).
- Permissive license (CC0, CC-BY with attribution added here, or owned-in-house).

No player code changes are needed — the player reads the file at
`public/chord-preview/piano-c4.mp3`. One test pins the file's size and
checksum so a checkout cannot lose it unnoticed: update both numbers in
`src/renderer/services/__tests__/chord-preview-sample.test.ts` and the
table above with the new file.
