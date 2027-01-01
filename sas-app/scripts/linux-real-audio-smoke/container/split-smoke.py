#!/usr/bin/env python3
"""One packaged stem split (sas_split_stems -> wait_for_job) in an isolated container: no sound card, no network.

A deterministic 48 kHz stereo mix of 30 s, or of SPLIT_SECONDS, (a 55 Hz bass tone, noise bursts on the beat, a 660 Hz lead) is split by the
installed app's bundled splitter through its headless API. PASS: the job completes, four stems (vocals, drums, bass,
other) exist as WAVs of the mix's length, and the stems are not all silent. The step "speed" says how many seconds the split
took for each second of the mix, and on which processor: compare two builds on one idle computer only.

python3 split-smoke.py <the .deb>. Prints a JSON verdict as its last line."""
import json, math, os, signal, struct, subprocess, sys, time, urllib.request, wave

deb = sys.argv[1]
USER = "fixture"; HOME = f"/home/{USER}"; UID = int(subprocess.check_output(["id", "-u", USER]).decode())
RUN = f"/run/user/{UID}"; APP = "/opt/signals-and-sorcery"; DOOR = f"{RUN}/signals-and-sorcery/api.json"
RATE = 48000; SECONDS = int(os.environ.get("SPLIT_SECONDS", 30))
verdict = {"mode": "split", "verdict": "FAIL", "steps": []}


def note(step, **kw):
    verdict["steps"].append({"step": step, **kw})
    print(json.dumps({"step": step, **kw})[:800], flush=True)


def finish(ok, why=None):
    verdict["verdict"] = "PASS" if ok else "FAIL"
    if why:
        verdict["why"] = why
    print(json.dumps(verdict), flush=True)
    sys.exit(0 if ok else 1)


def read_wav(p):
    """(frames, rate, channels, bytes per sample, peak) of a PCM16/PCM24/float32 RIFF WAV."""
    data = open(p, "rb").read()
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError(f"{p} is not a WAV")
    i, fmt, body = 12, None, None
    while i + 8 <= len(data):
        cid, size = data[i:i + 4], struct.unpack("<I", data[i + 4:i + 8])[0]
        chunk = data[i + 8:i + 8 + size]
        if cid == b"fmt ":
            fmt = struct.unpack("<HHIIHH", chunk[:16])
        elif cid == b"data":
            body = chunk
        i += 8 + size + (size & 1)
    tag, chn, rate, _, align, bits = fmt
    if tag == 0xFFFE:
        tag = struct.unpack("<H", data[data.index(b"fmt ") + 8 + 24: data.index(b"fmt ") + 8 + 26])[0]
    n = len(body) // align
    if tag == 3 and bits == 32:
        vals = struct.unpack("<%df" % (len(body) // 4), body)
    elif tag == 1 and bits == 16:
        vals = [v / 32768 for v in struct.unpack("<%dh" % (len(body) // 2), body)]
    elif tag == 1 and bits == 24:
        vals = [int.from_bytes(body[k:k + 3], "little", signed=True) / 8388608 for k in range(0, len(body), 3)]
    else:
        raise ValueError(f"{p}: format {tag}, {bits} bit")
    return n, rate, chn, bits // 8, max((abs(v) for v in vals), default=0)


def as_user(*cmd, **kw):
    return subprocess.run(["runuser", "-u", USER, "--", "env", f"HOME={HOME}", f"XDG_RUNTIME_DIR={RUN}", *cmd],
                          capture_output=True, text=True, **kw)


subprocess.run(["dpkg", "-i", deb], capture_output=True)
os.makedirs(RUN, exist_ok=True); os.chown(RUN, UID, UID); os.chmod(RUN, 0o700)
subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
as_user("dbus-daemon", "--session", f"--address=unix:path={RUN}/bus", "--fork", "--nopidfile")

# The mix.
mix = f"{HOME}/split-source.wav"
x = 1
frames = []
for i in range(RATE * SECONDS):
    t = i / RATE
    x = (1103515245 * x + 12345) & 0x7fffffff
    noise = ((x >> 8) % 2001 - 1000) / 1000.0
    beat = t % 0.5
    drum = noise * math.exp(-beat * 30) * 0.5
    bass = 0.3 * math.sin(2 * math.pi * 55 * t)
    lead = 0.15 * math.sin(2 * math.pi * 660 * t) * (1 if int(t * 2) % 4 < 2 else 0)
    v = max(-1.0, min(1.0, drum + bass + lead))
    frames.append(int(v * 32000))
with wave.open(mix, "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(RATE)
    w.writeframes(struct.pack("<%dh" % (2 * len(frames)), *[v for v in frames for _ in (0, 1)]))
os.chown(mix, UID, UID)

log = open("/out/app.log", "w")
app = subprocess.Popen(["runuser", "-u", USER, "--preserve-environment", "--", "env", f"HOME={HOME}", f"XDG_RUNTIME_DIR={RUN}",
                        "SAS_API_AUTH=strict", "DISPLAY=:99", f"DBUS_SESSION_BUS_ADDRESS=unix:path={RUN}/bus",
                        "SAS_REQUIRE_ISOLATED_HOME=1", "ERRANTRY_AUTO_CONSENT=1", f"{APP}/signals-and-sorcery"],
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

    ok, _ = call("project_create_new_engine", {"name": "SplitSmoke"})
    for _ in range(60):
        good, st = call("project_get_status")
        if good and (st.get("changes") or {}).get("bound"):
            break
        time.sleep(2)
    else:
        finish(False, "no project bound")

    t0 = time.time()
    ok, started = call("sas_split_stems", {"path": mix})
    job = (started.get("changes") or {}).get("jobId")
    note("start", ok=ok, jobId=job, message=started.get("message"), error=started.get("error"))
    if not ok or not job:
        finish(False, "sas_split_stems did not start a job")
    status = None
    for _ in range(40 + 2 * SECONDS):
        ok, w = call("wait_for_job", {"jobId": job, "timeoutSeconds": 30})
        ch = w.get("changes") or {}
        status = ch.get("status")
        if status in ("completed", "failed", "cancelled"):
            break
    elapsed = round(time.time() - t0, 1)
    result = ch.get("result") or {}
    note("job", status=status, seconds=elapsed, error=ch.get("error"))
    cpu = next((l.split(":", 1)[1].strip() for l in open("/proc/cpuinfo") if l.startswith("model name")), "unknown")
    note("speed", mixSeconds=SECONDS, secondsPerSecond=round(elapsed / SECONDS, 2), processor=cpu, threads=os.cpu_count())
    if status != "completed":
        finish(False, f"the split job ended {status}: {ch.get('error')}")
    stems = ((result.get("changes") or result).get("stems")) or []
    seen = {}
    for s in stems:
        p = s.get("filePath")
        if not p or not os.path.exists(p):
            finish(False, f"stem {s.get('stemType')} has no file: {p}")
        n, rate, chn, width, peak = read_wav(p)
        seen[s.get("stemType")] = {"seconds": round(n / rate, 3), "rate": rate, "channels": chn, "bits": 8 * width, "peak": round(peak, 4)}
    note("stems", stems=seen)
    want = {"vocals", "drums", "bass", "other"}
    if set(seen) != want:
        finish(False, f"stems {sorted(seen)} != {sorted(want)}")
    if any(abs(v["seconds"] - SECONDS) > 0.1 for v in seen.values()):
        finish(False, "a stem's length differs from the mix")
    if sum(1 for v in seen.values() if v["peak"] > 0.01) < 2:
        finish(False, "the stems are (nearly) silent")
    verdict["seconds"] = elapsed
    finish(True)
finally:
    stop_app()
