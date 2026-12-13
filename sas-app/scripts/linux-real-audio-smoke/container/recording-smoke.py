#!/usr/bin/env python3
"""The beta's packaged recording smoke (#575 prep, store recording behind SAS_STORE_RECORDING=1), in an isolated
container with no sound card and no network. The installed app is driven through its headless API (D-499).

  take      PulseAudio with a temporary null sink whose monitor is the default input, carrying deterministic noise
            (different per channel, so a take aligns at exactly one offset). Inputs are listed (a real input, never
            ALSA's null device), a take is recorded, stopped and attached to a new track, and the stored take must be
            the source's first channel sample for sample.
  no-input  No sound server at all: the input list is empty and recording_start refuses with NO_INPUT_DEVICE and
            the device remediation (D-872).

python3 recording-smoke.py take|no-input <the .deb>. Prints a JSON verdict as its last line."""
import json, os, signal, struct, subprocess, sys, time, urllib.request, wave

mode, deb = sys.argv[1], sys.argv[2]
if mode not in ("take", "no-input"):
    sys.exit("usage: recording-smoke.py take|no-input <deb>")
USER = "fixture"; HOME = f"/home/{USER}"; UID = int(subprocess.check_output(["id", "-u", USER]).decode())
RUN = f"/run/user/{UID}"; APP = "/opt/signals-and-sorcery"; DOOR = f"{RUN}/signals-and-sorcery/api.json"
RATE = 48000
verdict = {"mode": mode, "verdict": "FAIL", "steps": []}


def note(step, **kw):
    verdict["steps"].append({"step": step, **kw})
    print(json.dumps({"step": step, **kw})[:600], flush=True)


def finish(ok, why=None):
    verdict["verdict"] = "PASS" if ok else "FAIL"
    if why:
        verdict["why"] = why
    print(json.dumps(verdict), flush=True)
    sys.exit(0 if ok else 1)


def as_user(*cmd, **kw):
    return subprocess.run(["runuser", "-u", USER, "--", "env", f"HOME={HOME}", f"XDG_RUNTIME_DIR={RUN}", *cmd],
                          capture_output=True, text=True, **kw)


# The session: the package installed, Xvfb, a session bus, and (take only) the user's PulseAudio with no hardware.
subprocess.run(["dpkg", "-i", deb], capture_output=True)
os.makedirs(RUN, exist_ok=True); os.chown(RUN, UID, UID); os.chmod(RUN, 0o700)
subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
as_user("dbus-daemon", "--session", f"--address=unix:path={RUN}/bus", "--fork", "--nopidfile")
signal_file = f"{HOME}/rec-source.wav"
first = []
player = None
if mode == "take":
    as_user("pulseaudio", "--daemonize=yes", "--exit-idle-time=-1", "-n", "--load=module-native-protocol-unix")
    time.sleep(1)
    for sink in ("rec_src", "app_out"):
        r = as_user("pactl", "load-module", "module-null-sink", f"sink_name={sink}", f"rate={RATE}", "channels=2")
        if r.returncode:
            finish(False, f"null sink {sink}: {r.stderr.strip()}")
    as_user("pactl", "set-default-source", "rec_src.monitor")
    # 60 s of deterministic noise, +-0.4 full scale, channel 1 and 2 from different seeds.
    def lcg(seed):
        x = seed
        while True:
            x = (1103515245 * x + 12345) & 0x7fffffff
            yield (x >> 8) % 26215 - 13107
    a, b = lcg(1), lcg(2)
    first = [next(a) for _ in range(RATE * 60)]
    second = [next(b) for _ in range(RATE * 60)]
    with wave.open(signal_file, "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes(struct.pack("<%dh" % (2 * len(first)), *[v for p in zip(first, second) for v in p]))
    os.chown(signal_file, UID, UID)
    player = subprocess.Popen(["runuser", "-u", USER, "--", "env", f"HOME={HOME}", f"XDG_RUNTIME_DIR={RUN}",
                               "PULSE_SINK=rec_src", "paplay", signal_file])

# The installed app: the store recording switch on (under the container's isolated HOME), consent auto-answered
# (nobody can answer a dialog here), its own output to a silent null sink.
log = open("/out/app.log", "w")
app = subprocess.Popen(["runuser", "-u", USER, "--preserve-environment", "--", "env", f"HOME={HOME}", f"XDG_RUNTIME_DIR={RUN}",
                        "SAS_API_AUTH=strict", "PULSE_SINK=app_out", "DISPLAY=:99", f"DBUS_SESSION_BUS_ADDRESS=unix:path={RUN}/bus",
                        "SAS_STORE_RECORDING=1", "SAS_REQUIRE_ISOLATED_HOME=1", "ERRANTRY_AUTO_CONSENT=1", f"{APP}/signals-and-sorcery"],
                       stdout=log, stderr=subprocess.STDOUT, start_new_session=True)


def stop_app():
    out = subprocess.run(["ps", "-o", "pid=,args=", "-g", str(app.pid)], capture_output=True, text=True).stdout
    main = next((int(l.split()[0]) for l in out.splitlines() if f"{APP}/signals-and-sorcery" in l and "--type=" not in l), None)
    try:
        if main:
            os.kill(main, signal.SIGTERM)
        app.wait(timeout=30)
    except Exception:
        try:
            os.killpg(app.pid, signal.SIGTERM)
        except OSError:
            pass
    if player:
        player.terminate()


try:
    for _ in range(120):
        if os.path.exists(DOOR):
            break
        time.sleep(1)
    else:
        finish(False, "the app's api.json did not appear")
    time.sleep(3)
    door = json.load(open(DOOR))
    base = f"http://127.0.0.1:{door['port']}/api/v1"

    def call(action, params=None):
        req = urllib.request.Request(base + "/execute", method="POST", data=json.dumps({"action": action, "params": params or {}}).encode(),
                                     headers={"Authorization": f"Bearer {door['token']}", "Content-Type": "application/json"})
        try:
            r = json.loads(urllib.request.urlopen(req, timeout=120).read())
        except urllib.error.HTTPError as e:
            r = {"httpError": e.code, "body": e.read().decode()[:400]}
        inner = (r.get("data") or {}) if isinstance(r, dict) else {}
        return r.get("success") is True and inner.get("success") is True, inner

    ok, _ = call("project_create_new_engine", {"name": "RecordingSmoke"})
    for _ in range(60):
        good, st = call("project_get_status")
        if good and (st.get("changes") or {}).get("bound"):
            break
        time.sleep(2)
    else:
        finish(False, "no project bound")

    ok, inputs = call("audio_list_input_devices")
    devices = ((inputs.get("changes") or {}).get("devices") or {}).get("devices") or []
    ids = [d.get("deviceId") for d in devices]
    note("inputs", ok=ok, ids=ids)
    if not ok or "alsa:null" in ids:
        finish(False, "the input list failed or offers ALSA's null device")

    if mode == "no-input":
        ok, r = call("recording_start", {})
        rem = r.get("remediation") or {}
        note("start", ok=ok, error=r.get("error"), category=rem.get("category"), message=r.get("message"))
        passed = (not ok and ids == [] and r.get("error") == "NO_INPUT_DEVICE" and rem.get("category") == "audio_device_unavailable"
                  and "No audio input was found" in (r.get("message") or ""))
        finish(passed, None if passed else "expected the NO_INPUT_DEVICE refusal with the device remediation")

    if "alsa:default" not in ids:
        finish(False, "the PulseAudio input (alsa:default) is not listed")
    for _ in range(30):
        good, st = call("recording_store_status")
        if (st.get("changes") or {}).get("state") == "ready":
            break
        time.sleep(1)
    else:
        finish(False, "the recording store did not open")
    ok, start = call("recording_start", {})
    sid = (start.get("changes") or {}).get("sessionId")
    note("start", ok=ok, sessionId=sid, message=start.get("message"))
    if not ok or not sid:
        finish(False, "recording_start failed")
    time.sleep(3)
    ok, stop = call("recording_stop")
    note("stop", ok=ok, changes=stop.get("changes"))
    if not ok or (stop.get("changes") or {}).get("chunks") != 1:
        finish(False, "recording_stop failed or did not give one chunk")
    ok, scene = call("scene_create", {"name": "Take"})
    ok2, track = call("dsl_track_create", {"name": "Take", "role": "vocals", "sceneId": (scene.get("changes") or {}).get("sceneId")})
    tid = (track.get("changes") or {}).get("trackId")
    ok3, att = call("recording_attach", {"sessionId": sid, "chunkIndex": 1, "trackId": tid})
    note("attach", ok=ok3, changes=att.get("changes"), message=att.get("message"))
    if not ok3:
        finish(False, "recording_attach failed")

    # The stored take against the source's first channel: one exact offset, every sample identical.
    folder = f"{HOME}/.config/signals-and-sorcery/recordings/audio/{sid}"
    takes = sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".wav")) if os.path.isdir(folder) else []
    if not takes:
        finish(False, f"no take file under {folder}")
    with wave.open(takes[0]) as w:
        ch, width, rate, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if (ch, width, rate) != (1, 2, RATE):
        finish(False, f"the take is {ch} ch, {8 * width} bit, {rate} Hz")
    take = list(struct.unpack("<%dh" % n, raw))
    lead = next((i for i, v in enumerate(take) if v != 0), None)
    if lead is None:
        finish(False, "the take is silent")
    source = struct.pack("<%dh" % len(first), *first)
    at = source.find(struct.pack("<64h", *take[lead:lead + 64]))
    if at < 0 or at % 2:
        finish(False, "the take is not the source's first channel")
    off = at // 2 - lead
    seg = take[lead:]
    same = sum(1 for x, y in zip(seg, first[off + lead: off + lead + len(seg)]) if x == y)
    note("compare", frames=n, seconds=round(n / rate, 2), leadingZeros=lead, identical=same, of=len(seg))
    finish(same == len(seg) and len(seg) >= RATE * 2, None if same == len(seg) else f"{len(seg) - same} samples differ")
finally:
    stop_app()
