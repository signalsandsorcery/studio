# Fixtures

## `semantics/`

One file per rule in [SPEC.md](../SPEC.md). Each file is standalone and holds:
- `rule`, `spec` (the SPEC.md section) and, where a reading is often wrong, `misreading`;
- `bpm`, `sampleRate`;
- `catalog`: the scenes (`loopBars`, `meter`) and the layers with their home scene;
- `doc`: the arrangement;
- `expected`: the timing and arrangement payloads (SPEC.md "Change detection") with their
  hashes. That is what plays, as Signals & Sorcery's own lowering resolves it.

A reader that resolves `doc` with `catalog` should arrive at `expected`.

The `score-*.json` files (1.2) also hold `tracks`: each layer's role and its loop's notes, as
the project stores them. Their `expected` is the timing hash, the resolved `score` (SPEC.md
"Score") and its `scoreHash`. `score-lyrics-per-section.json` (1.4) also holds `sections`: each
section's role and words as the app passes them, and `expected.lyricsHash`. `score-harmony-follows-the-loop.json` (1.5) holds `scenes`: each scene's key and
chord plan as the app passes them, and `expected.harmonyHash`.

## `consumers/`

What tools that read exports rely on, checked on every change to the format. Each folder
holds a `checks.json`:

```json
{
  "about": "What the tool does with the export, in a sentence.",
  "export": "export.json",
  "checks": [
    { "pointer": "/arrangement/instances/2/startFrame", "equals": 4608000, "why": "section 3 cuts here" }
  ]
}
```

- `export` is the export the checks read, relative to the folder: your own `export.json`
  beside it (the default), or one of the examples.
- Each check's `pointer` is a JSON Pointer (RFC 6901) into that export, and `equals` the value
  your tool expects there.

The export must be valid, and every check must hold. `consumers/example/` is a template.

## `examples/`

Complete `export.json` files, each valid against the schema of the version it declares:
- `export-1.0.0.json`
- `export-1.1.0.json`
- `export-1.1.0-path-free-44k-master.json`: no absolute paths, and a 44.1 kHz master from a
  48 kHz project.
- `export-1.2.0-score.json`: with the score and its notes. It includes a whole kit on one layer
  (`drumMap`) and a layer without MIDI.
- `export-1.3.0-pickup.json`: a song that starts on two pickup bars.
- `export-1.4.0-lyrics.json`: a song with words. Each section has its role and lyrics, the
  instrumental bridge has none (`[]`), and the file has a `lyricsHash`.
- `export-1.5.0-harmony.json`: the same song with its harmony. The verse and chorus plan their
  chords in C major, the bridge has no plan (its chords and key are unknown, so `keyStatus` is
  `partial`), and the file has a `harmonyHash` and an `exporter` block.

Hashes of audio files and the engine are placeholders. Everything else is consistent.
