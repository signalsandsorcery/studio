#!/usr/bin/env python3
"""D-825 packaged real-device smoke under D-842: the INSTALLED app's production core plays a project unmuted out of
ALSA `default` (PulseAudio's plugin) into a temporary PulseAudio null sink; the sink's monitor is captured and must be
the clip the project plays, sample for sample (a deterministic tone at unity gain: the fader at 0 dB, centre pan).
The core's own scene preview render of the same project is captured too and compared for information. Nothing is
audible (a null sink, in a VM with no sound card).
sudo python3 realaudio.py <user>   (the app must NOT be running; the script starts and stops it)"""
import json, math, os, signal, struct, subprocess, sys, time, urllib.request, wave
user = sys.argv[1]
uid = os.stat(f"/home/{user}").st_uid
gid = os.stat(f"/home/{user}").st_gid
home = f"/home/{user}"
run = f"/run/user/{uid}"
app = "/opt/signals-and-sorcery"  # the install folder (no spaces, E12)
SINK = "sas_d842_realaudio"
MON = "/var/tmp/sas-d842-monitor.f32"
here = os.path.dirname(os.path.abspath(__file__))
def ev(line):
    print(line, flush=True)
    try:
        with open("/dev/virtio-ports/sas511.evidence", "w") as p: p.write(line + "\n")
    except OSError: pass
def fail(why):
    ev(f"FAIL {why}"); ev("END FAIL"); sys.exit(1)
def as_user(*cmd, **kw):
    return subprocess.run(["runuser", "-u", user, "--", "env", f"HOME={home}", f"XDG_RUNTIME_DIR={run}", *cmd],
                          capture_output=True, text=True, **kw)

ev("BEGIN realaudio (D-825, D-842)")
ATTACH = os.environ.get("SAS_SMOKE_ATTACH") == "1"
# The default sink before the null sink exists (PulseAudio may make a newly loaded sink the default).
prev_default = as_user("pactl", "get-default-sink").stdout.strip() if ATTACH else None
r = as_user("pactl", "load-module", "module-null-sink", f"sink_name={SINK}", "rate=48000", "format=float32le", "channels=2")
if r.returncode: fail(f"load null sink: {r.stderr.strip()}")
module = r.stdout.strip()
procs = []
def app_main_pid(group):
    # The app's main process in its session group: the app binary without Chromium's `--type=` (its helpers').
    out = subprocess.run(["ps", "-o", "pid=,args=", "-g", str(group)], capture_output=True, text=True).stdout
    for line in out.splitlines():
        pid, _, args = line.strip().partition(" ")
        if args.startswith(f"{app}/signals-and-sorcery") and "--type=" not in args:
            return int(pid)
    return None

def cleanup(*_):
    # The app quits as a user's quit does: SIGTERM to its main process only, which then stops the engine and its
    # helpers in order. A SIGTERM to its whole process group kills Chromium's GPU process and zygote together with it,
    # and the browser then exits on "GPU process isn't usable" (a SIGTRAP crash report, no graceful shutdown;
    # sas-app-mgmt#545). Whatever is left after 30 s gets the group SIGTERM.
    for p in procs:
        main = app_main_pid(p.pid) if p is procs[0] else None
        if main:
            try: os.kill(main, signal.SIGTERM)
            except OSError: pass
            try:
                p.wait(timeout=30)
                ev(f"APP quit on SIGTERM to its main process ({main}), exit {p.returncode}")
            except subprocess.TimeoutExpired:
                ev(f"APP still running 30 s after SIGTERM to its main process ({main})")
        try: os.killpg(p.pid, signal.SIGTERM)
        except OSError: pass
    time.sleep(2)
    if ATTACH and prev_default:
        as_user("pactl", "set-default-sink", prev_default)
        ev(f"DEFAULT sink restored to {prev_default}")
    as_user("pactl", "unload-module", module)
    ev(f"UNLOADED null sink module {module}")
import atexit; atexit.register(cleanup)
sinks = as_user("pactl", "list", "sinks").stdout
blk = next((b for b in sinks.split("\n\n") if f"Name: {SINK}" in b), "")
if "Driver: module-null-sink" not in blk: fail("the sink is not a module-null-sink (D-842: never a real card)")
ev(f"SINK {SINK} module {module} (module-null-sink, 48 kHz float32 stereo)")

# The capture, before the app starts.
mon = open(MON, "wb")
cap = subprocess.Popen(["runuser", "-u", user, "--", "env", f"HOME={home}", f"XDG_RUNTIME_DIR={run}", "parec", "-d",
                        f"{SINK}.monitor", "--format=float32le", "--rate=48000", "--channels=2", "--raw", "--latency-msec=20"],
                       stdout=mon, stderr=subprocess.DEVNULL, start_new_session=True)
procs.append(cap)
time.sleep(1)

# SAS_SMOKE_ATTACH=1: the app is already running, started the way a user starts it (the desktop's app menu, so its
# limits are the desktop session's). It is not launched here: its door is used, the core's own stream (and, for this
# run, the default sink) is moved to the null sink, the default is restored afterwards, and the app is left running.
door_path = f"{run}/signals-and-sorcery/api.json"
def core_pid():
    out = subprocess.run(["pgrep", "-u", str(uid), "-f", f"^{app}/resources/sas-core/"], capture_output=True, text=True).stdout.split()
    return int(out[0]) if out else None
def memlock_of(pid):
    try: return next((l.split()[3:5] for l in open(f"/proc/{pid}/limits") if l.startswith("Max locked memory")), None)
    except OSError: return None
if ATTACH:
    if not os.path.exists(door_path): fail("SAS_SMOKE_ATTACH=1 but the app is not running (no api.json)")
    cp = core_pid()
    if cp is None: fail("SAS_SMOKE_ATTACH=1 but no sas-core runs")
    ev(f"COREMEMLOCK {memlock_of(cp)} (soft, hard) of the core the desktop started (pid {cp})")
    as_user("pactl", "set-default-sink", SINK)
    moved = []
    for blkk in as_user("pactl", "list", "sink-inputs").stdout.split("\n\n"):
        if f'application.process.id = "{cp}"' in blkk or 'application.process.binary = "sas-core"' in blkk:
            idx = blkk.split("#", 1)[1].split()[0] if "#" in blkk else None
            if idx and as_user("pactl", "move-sink-input", idx, SINK).returncode == 0: moved.append(idx)
    ev(f"ROUTED the core's stream(s) {moved or 'none yet (opened on play)'} and the default sink to {SINK} (was {prev_default})")
# A door file a previous run left behind would carry a stale token: the app writes a fresh one at start.
stale = door_path
if not ATTACH and os.path.exists(stale): os.remove(stale)
# The installed app, its streams routed to the null sink only (PULSE_SINK); no dummy device.
# The user's X display (GDM's Xorg session: the first /tmp/.X11-unix socket).
display = ":" + sorted(x[1:] for x in os.listdir("/tmp/.X11-unix") if x.startswith("X"))[0]
applog = open("/var/tmp/sas-d842-app.log", "w")
appp = None if ATTACH else subprocess.Popen(["runuser", "-u", user, "--preserve-environment", "--", "env", f"HOME={home}", f"XDG_RUNTIME_DIR={run}",
                         "SAS_API_AUTH=strict", f"PULSE_SINK={SINK}", f"DISPLAY={display}", f"XAUTHORITY={run}/gdm/Xauthority",
                         f"DBUS_SESSION_BUS_ADDRESS=unix:path={run}/bus", f"{app}/signals-and-sorcery"],
                        stdout=applog, stderr=subprocess.STDOUT, start_new_session=True)
if appp: procs.insert(0, appp)
for _ in range(120):
    if os.path.exists(door_path): break
    time.sleep(1)
else: fail("the app's api.json did not appear")
time.sleep(3)
door = json.load(open(door_path))
base = f"http://127.0.0.1:{door['port']}/api/v1"
def call(action, params, ok=True):
    req = urllib.request.Request(base + "/execute", method="POST", data=json.dumps({"action": action, "params": params}).encode(),
        headers={"Authorization": f"Bearer {door['token']}", "Content-Type": "application/json"})
    try: r = json.loads(urllib.request.urlopen(req, timeout=300).read())
    except urllib.error.HTTPError as e: r = {"httpError": e.code, "body": e.read().decode()[:400]}
    inner = (r.get("data") or {}) if isinstance(r, dict) else {}
    good = r.get("success") is True and inner.get("success") is True
    ev(f"{'OK  ' if good else 'FAIL'} {action} -> {inner.get('message', '')[:160] or json.dumps(r)[:300]}")
    if ok and not good: fail(action)
    return inner.get("changes") or {}

# The core's own word on its device (its args carry no --use-dummy-device; its log names the device it plays on).
args = subprocess.run(["pgrep", "-a", "-f", f"{app}/resources/sas-core"], capture_output=True, text=True).stdout
ev("CORE " + " ".join(args.split()[:3]))
if "--use-dummy-device" in args: fail("the core runs on the dummy device")

TONE = f"{home}/d842-tone.wav"
# The clip's length (SAS_SMOKE_CLIP_SECONDS, default 8). The engine keeps the whole clip in locked memory, so 32 s
# (12 MB as it keeps it) is past stock Ubuntu's 8 MiB memory-lock limit; the scene still plays its first 4 bars.
rate, secs = 48000, int(os.environ.get("SAS_SMOKE_CLIP_SECONDS", "8"))
if not 8 <= secs <= 120: fail(f"SAS_SMOKE_CLIP_SECONDS={secs}: 8 to 120")
x = 12345
with wave.open(TONE, "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(rate)
    fr = bytearray()
    for n in range(rate * secs):
        x = (1103515245 * x + 12345) & 0x7fffffff
        nz = (x / 0x7fffffff - 0.5) * 0.05
        l = 0.4 * math.sin(2 * math.pi * 220 * n / rate) + nz
        rr = 0.4 * math.sin(2 * math.pi * 330 * n / rate) - nz
        fr += struct.pack("<hh", int(l * 32000), int(rr * 32000))
    w.writeframes(bytes(fr))
os.chown(TONE, uid, gid)

call("project_create_new_engine", {"name": "D842RealAudio"})
for _ in range(60):
    if call("project_get_status", {}, ok=False).get("bound"): break
    time.sleep(2)
call("scene_create", {"name": "Verse", "barLength": 4})
SCENE = call("panel_create_track", {"panel": "loops", "name": "Tone", "loadSynth": False}).get("sceneId")
call("track_place_audio_clip", {"trackId": "Tone", "filePath": TONE, "position": 0})
c = call("sas_render_preview", {"sceneId": SCENE, "refresh": True})
render_url = (c.get("audio") or {}).get("url", "")
ev(f"RENDER {render_url}")
RENDER = "/var/tmp/sas-d842-render.wav"
subprocess.run(["cp", render_url.replace("file://", ""), RENDER])
call("scene_activate", {"sceneId": SCENE}, ok=False)
call("deck_play", {"deckId": "loop-a"})
time.sleep(10)
call("project_close", {}, ok=False)
time.sleep(2)
corelog = subprocess.run(["bash", "-c", f"grep -rh 'playing on' {home}/.local/state/signals-and-sorcery/logs 2>/dev/null | tail -2"],
                         capture_output=True, text=True).stdout.strip()
ev(f"COREDEVICE {corelog[:300]}")
cleanup(); atexit.unregister(cleanup)
mon.close()

out = subprocess.run(["python3", "-I", os.path.join(here, "compare.py"), MON, TONE, "--exact"], capture_output=True, text=True)
for line in out.stdout.splitlines(): ev("CLIP " + line)
info = subprocess.run(["python3", "-I", os.path.join(here, "compare.py"), MON, RENDER], capture_output=True, text=True)
for line in info.stdout.splitlines(): ev("PREVIEW (information) " + line)
if out.returncode: fail("the monitor is not the clip")
ev("END ok")
