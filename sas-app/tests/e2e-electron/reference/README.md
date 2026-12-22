# Reference digests

`core-export-digest.json` maps `<platform>-<arch>` to the `WavDigest` (`tests/flows/wav-digest.ts`) of the
export in `core-lifecycle.spec.ts`. A key is pinned only from three consecutive isolated runs whose `digest.json`
outputs are identical, and is re-pinned only when the change that moves it is named in the same commit.
