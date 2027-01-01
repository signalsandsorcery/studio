# The Linux packaged real-device smoke (D-825, under D-842)

Proves the installed `.deb` plays real audio: its production core opens ALSA `default` (PulseAudio's plugin on 22.04,
pipewire-alsa on 24.04) and plays a project unmuted into a temporary PulseAudio **null sink**, whose monitor must be
the project's clip sample for sample. Nothing is audible: the sink is virtual, only the app's process is routed to it
(`PULSE_SINK`), the system default output never changes, and the sink is unloaded when the run ends.

On a throwaway VM (no sound card) with the `.deb` installed and a GNOME session logged in as `<user>`:

```sh
sudo python3 -I realaudio.py <user>    # the app must not be running; the script starts and stops it
```

- `realaudio.py`:
  - loads `module-null-sink` (48 kHz, float32, stereo), refusing anything that isn't a null sink, and starts `parec` on its monitor;
  - launches `/opt/signals-and-sorcery/signals-and-sorcery` with `PULSE_SINK` and **without** `SAS_ENGINE_DUMMY_DEVICE`, and checks the core runs without `--use-dummy-device`;
  - through the app's API: makes a project whose one clip is a deterministic tone, plays the scene deck, closes;
  - compares the monitor with the tone. The core's scene preview render is compared too, for information only;
  - prints `END ok` or `END FAIL`. Evidence lines also go to the virtio-serial port `sas511.evidence` when present.
- `compare.py <monitor.f32> <reference.wav> [--exact]`: the alignment and the comparison.

Pitfalls when driving a VM by typed keystrokes:
- **Turn off the screen lock:** `gsettings set org.gnome.desktop.session idle-delay 0`.
- **Lead each typed line with spaces:** the first characters after a key press can be lost.
- **Keep root's logs out of `/var/tmp` files the user made:** `fs.protected_regular`.

## In a container (no VM)

`container/` runs the same checks in an isolated Ubuntu 22.04 container: no sound card, no host data, a fixture user.

```sh
docker build -t sas-linux-smoke scripts/linux-real-audio-smoke/container
# The real-audio smoke: a desktop-like session (Xvfb, a session D-Bus, the user's PulseAudio with no hardware modules),
# a harness self-check (a tone through ALSA `default` into a null sink must reach its monitor), then realaudio.py.
docker run --rm --network none --ulimit memlock=8388608:8388608 \
  -v "$PWD/<the .deb>":/w/x.deb:ro -v "$PWD/scripts/linux-real-audio-smoke":/smoke:ro \
  -v "$PWD/scripts/linux-real-audio-smoke/container":/s:ro -v /tmp/smoke-out:/out \
  sas-linux-smoke bash /s/realaudio-container.sh /w/x.deb
# The editor smoke: Surge XT (a .deb you supply) installed in the container only; its editor opened and closed 3 times.
docker run --rm --network none -v "$PWD/<the .deb>":/w/x.deb:ro -v "<surge-xt .deb>":/w/surge.deb:ro \
  -v "$PWD/scripts/linux-real-audio-smoke/container":/s:ro -v /tmp/smoke-out:/out \
  sas-linux-smoke python3 /s/editor-smoke.py /w/x.deb /w/surge.deb
# The recording smoke (store recording, SAS_STORE_RECORDING=1, through the headless API). `take`: a null sink's monitor
# carrying deterministic noise is recorded, stopped, attached to a new track, and the stored take must be the source's
# first channel sample for sample. `no-input`: no sound server, so the input list is empty and the take is refused with
# NO_INPUT_DEVICE. About 100 s each.
docker run --rm --network none --ulimit memlock=8388608:8388608 --cap-add SYS_ADMIN \
  --security-opt seccomp="$PWD/scripts/linux-real-audio-smoke/container/no-userns.json" \
  -v "$PWD/<the .deb>":/w/x.deb:ro -v "$PWD/scripts/linux-real-audio-smoke/container":/s:ro -v /tmp/smoke-out:/out \
  sas-linux-smoke python3 /s/recording-smoke.py take /w/x.deb      # or: no-input
# The sas command alone, with no display and no Node.js: a song made, kept and found again after a second start.
docker run --rm --network none --cap-add SYS_ADMIN \
  --security-opt seccomp="$PWD/scripts/linux-real-audio-smoke/container/no-userns.json" \
  -v "$PWD/<the .deb>":/w/x.deb:ro -v "$PWD/scripts/linux-real-audio-smoke/container":/s:ro \
  sas-linux-smoke python3 /s/sas-smoke.py deb /w/x.deb
docker run --rm --network none --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -v "$PWD/<the .AppImage>":/w/app.AppImage:ro -v "$PWD/scripts/linux-real-audio-smoke/container":/s:ro \
  sas-linux-smoke python3 /s/sas-smoke.py appimage /w/app.AppImage
```

- **Memlock:** pass a desktop's limit (`--ulimit memlock=8388608:8388608`, Ubuntu's default). Docker's own default
  (64 KiB) is below what the core needs to pin a clip, so it plays silent (the core says so in its log).
- **The sandbox:** Docker's default seccomp refuses the namespaces Chromium's sandbox makes. Run with
  `--security-opt seccomp=unconfined`, or with a profile that refuses only unprivileged user namespaces plus
  `--cap-add SYS_ADMIN` (as Ubuntu 24.04 does).
