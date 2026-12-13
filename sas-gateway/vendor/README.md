# vendor/ — native binaries staged into the Docker image

## sas-audio-tool (required by the arranger render worker)

The worker process group executes `sas-audio-tool` (linux-x64, statically
self-contained) for all DSP. Before `fly deploy`, place the binary here as:

```
vendor/sas-audio-tool
```

Source of truth: the `audio-tool-linux` GitHub Actions workflow in the
platform repo (`.github/workflows/audio-tool-linux.yml`) builds it on every
sas-audio-tool change and uploads it as the `sas-audio-tool-linux-x64`
artifact — download that artifact and drop it in. (A hermetic local build in
any linux/amd64 container also works: `cmake -B build && cmake --build build`
inside `sas-audio-tool/` — configure needs no network.)

The binary is gitignored; the Dockerfile copies whatever is present and the
worker refuses to start (clear log line, exit 1) if it's missing. The `app`
process group never uses it.
