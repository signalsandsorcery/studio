"""The Windows packaged smoke: install the NSIS build, start it, play through WASAPI, load a plugin, open its editor,
uninstall.

Runs ONLY on a disposable GitHub-hosted Windows runner (GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted), never
on a developer's machine: it installs and starts S&S in the runner's own profile.

  python -I smoke.py <installer.exe> <plugin.vst3 folder>...

- Installs silently (`/S /D=<dir>`), per user, into a fresh folder.
- Copies the given VST3 bundles into the runner's common VST3 folder (the app's scan finds them there).
- Starts the installed app with SAS_API_AUTH=strict and drives it through its API (the door file's port and token):
  a project, a scene, an audio track whose clip is a deterministic tone, the scene deck played.
- While it plays, records the default render endpoint's WASAPI loopback (python `soundcard`) and checks it against the
  tone at the level-check standard (normalised cross-correlation at the best lag > 0.5; system effects may alter gain).
- Checks the core runs without --use-dummy-device and its plugin host is up; adds the VST3 to the track's FX rack.
- With the lab editor fixture among the bundles (`summoner-lab-editor.vst3`): adds it too, opens its editor through the
  app (`fx_open_editor`), finds the plugin host's editor window on the desktop (visible), presses its close button as
  a user does, and checks the window is gone.
- With `SMOKE_REAL_PLUGINS` (the workflow's pinned free plugins, `|`-separated names): the same for each, and the
  plugin's own view must be inside the window (a child window of its own) at a real size.
- Closes the project, stops the app (only the PID it started), uninstalls silently.
Prints `END ok` or `END FAIL <why>`; the exit status follows.
"""
import json
import math
import os
import runpy
import shutil
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import wave

RATE, SECS = 48000, 8
# The runner's console is cp1252: the app's messages carry characters it can't encode.
sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def ev(line):
    print(line, flush=True)


def fail(why):
    ev(f"END FAIL {why}")
    sys.exit(1)


if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
    fail("refused: runs only on a GitHub-hosted runner (it installs and starts S&S)")
if sys.platform != "win32" or len(sys.argv) < 3:
    fail("usage: smoke.py <installer.exe> <plugin.vst3 folder>... (Windows)")
installer, plugins = os.path.abspath(sys.argv[1]), [os.path.abspath(a) for a in sys.argv[2:]]
editor_fixture = any(os.path.basename(p) == "summoner-lab-editor.vst3" for p in plugins)

work = os.path.join(os.environ["RUNNER_TEMP"], "sas-smoke")
app_dir = os.path.join(work, "app")
os.makedirs(work, exist_ok=True)
procs = []


def editor_check(call):
    """The lab editor fixture's editor: opened through the app, its window found on the desktop (the plugin host's
    `SummonerEditor` class, visible), closed by its close button as a user does, and gone."""
    effects = (call("list_effects", {"query": "Lab Editor"}, ok=False).get("effects") or [])
    if not effects:
        listed = call("list_effects", {"query": "Lab Editor"}, ok=False)
        effects = listed.get("effects") or []
    if not effects:
        fail("the scan did not find the editor fixture")
    call("fx_add_plugin", {"track": "Tone", "pluginId": effects[0]["pluginId"]})
    if not call("fx_open_editor", {"track": "Tone", "fx": "Summoner Lab Editor"}, ok=False):
        call("fx_open_editor", {"track": "Tone", "fx": "the second"})
    # Python -I omits this script's directory from imports. Load only the
    # trusted sibling helper, without adding a general import search path.
    helpers = runpy.run_path(os.path.join(os.path.dirname(__file__), "recording_editor.py"))
    try:
        with helpers["owned_editor_window"](call) as pid:
            ev(f"EDITOR open: window of pid {pid}, visible True")
    except helpers["SmokeFailure"] as exc:
        fail(str(exc))
    ev("EDITOR closed by its close button")


def real_editor_check(call, name):
    """A real plugin's editor: found by the scan, added to the rack, opened through the app; the plugin host's window
    on the desktop, visible, holding the plugin's own view (a child window) at a real size; closed by its close button
    and gone."""
    import ctypes
    from ctypes import wintypes
    u = ctypes.WinDLL("user32", use_last_error=True)
    u.FindWindowW.restype = wintypes.HWND
    u.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    u.IsWindow.argtypes = u.IsWindowVisible.argtypes = [wintypes.HWND]
    u.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    u.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    u.EnumChildWindows.argtypes = [wintypes.HWND, enum_proc, wintypes.LPARAM]
    effects = []
    for _ in range(30):
        effects = call("list_effects", {"query": name}, ok=False).get("effects") or []
        if effects:
            break
        time.sleep(2)
    if not effects:
        fail(f"the scan did not find {name}")
    call("fx_add_plugin", {"track": "Tone", "pluginId": effects[0]["pluginId"]})
    call("fx_open_editor", {"track": "Tone", "fx": name})
    hwnd, until = None, time.time() + 30
    while not hwnd and time.time() < until:
        hwnd = u.FindWindowW("SummonerEditor", None)
        if not hwnd:
            time.sleep(0.25)
    if not hwnd:
        fail(f"no editor window for {name}")
    time.sleep(2)  # the plugin builds its view
    children = []
    u.EnumChildWindows(hwnd, enum_proc(lambda h, _: children.append(h) or True), 0)
    r = wintypes.RECT()
    u.GetClientRect(hwnd, ctypes.byref(r))
    visible = bool(u.IsWindowVisible(hwnd))
    ev(f"EDITOR {name}: visible {visible}, {r.right - r.left} x {r.bottom - r.top}, {len(children)} child windows")
    if not visible or not children or r.right - r.left < 100 or r.bottom - r.top < 100:
        fail(f"the {name} editor is not a visible window holding the plugin's view")
    u.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE: the window's close button
    until = time.time() + 15
    while u.IsWindow(hwnd) and time.time() < until:
        time.sleep(0.25)
    if u.IsWindow(hwnd):
        fail(f"the {name} editor did not close at its close button")
    ev(f"EDITOR {name} closed by its close button")


def cleanup():
    for p in procs:
        if p.poll() is None:
            subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)


# Install.
r = subprocess.run([installer, "/S", f"/D={app_dir}"], timeout=600)
exe = next((os.path.join(app_dir, f) for f in os.listdir(app_dir) if f.lower().endswith(".exe") and not f.lower().startswith("uninstall")), None) if os.path.isdir(app_dir) else None
if r.returncode != 0 or exe is None:
    fail(f"install: exit {r.returncode}, app exe {exe}")
core = os.path.join(app_dir, "resources", "sas-core", "win32-x64", "sas-core.exe")
host = os.path.join(app_dir, "resources", "sas-core", "win32-x64", "sas-host-child.exe")
if not (os.path.isfile(core) and os.path.isfile(host)):
    fail("install: the core or its plugin host is missing")
ev(f"INSTALLED {exe}")

# The plugin, where a scan finds it.
vst3_root = os.path.join(os.environ.get("CommonProgramFiles", r"C:\Program Files\Common Files"), "VST3")
os.makedirs(vst3_root, exist_ok=True)
for plugin in plugins:
    shutil.copytree(plugin, os.path.join(vst3_root, os.path.basename(plugin)), dirs_exist_ok=True)

# The tone the clip plays.
tone = os.path.join(work, "tone.wav")
frames = []
x = 12345
with wave.open(tone, "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(RATE)
    buf = bytearray()
    for n in range(RATE * SECS):
        x = (1103515245 * x + 12345) & 0x7FFFFFFF
        nz = (x / 0x7FFFFFFF - 0.5) * 0.05
        left = 0.4 * math.sin(2 * math.pi * 220 * n / RATE) + nz
        right = 0.4 * math.sin(2 * math.pi * 330 * n / RATE) - nz
        frames.append((left, right))
        buf += struct.pack("<hh", int(left * 32000), int(right * 32000))
    w.writeframes(bytes(buf))

# Start the app; its door file names the API port and a fresh token.
door_path = os.path.join(os.path.expanduser("~"), ".signals-and-sorcery", "api.json")
if os.path.exists(door_path):
    os.remove(door_path)
log = open(os.path.join(work, "app.log"), "w")
# ERRANTRY_AUTO_CONSENT: the disposable runner has nobody to answer a consent dialog (sas_split_stems asks first);
# the same switch the automated suites use. Only this smoke's app gets it.
env = dict(os.environ, SAS_API_AUTH="strict", ERRANTRY_AUTO_CONSENT="1")
env.pop("SAS_ENGINE_DUMMY_DEVICE", None)
app = subprocess.Popen([exe], stdout=log, stderr=subprocess.STDOUT, env=env)
procs.append(app)
try:
    for _ in range(180):
        if os.path.exists(door_path):
            break
        if app.poll() is not None:
            fail(f"the app exited ({app.returncode}) before its API opened")
        time.sleep(1)
    else:
        fail("the app's api.json did not appear")
    time.sleep(3)
    door = json.load(open(door_path))
    base = f"http://127.0.0.1:{door['port']}/api/v1"

    def call(action, params, ok=True, timeout=300):
        req = urllib.request.Request(base + "/execute", method="POST",
                                     data=json.dumps({"action": action, "params": params}).encode(),
                                     headers={"Authorization": f"Bearer {door['token']}", "Content-Type": "application/json"})
        try:
            r = json.loads(urllib.request.urlopen(req, timeout=timeout).read())
        except urllib.error.HTTPError as e:
            r = {"httpError": e.code, "body": e.read().decode()[:400]}
        inner = (r.get("data") or {}) if isinstance(r, dict) else {}
        good = r.get("success") is True and inner.get("success") is True
        ev(f"{'OK  ' if good else 'FAIL'} {action} -> {inner.get('message', '')[:160] or json.dumps(r)[:300]}")
        if ok and not good:
            fail(action)
        return inner.get("changes") or {}

    call("project_create_new_engine", {"name": "WindowsSmoke"})
    for _ in range(60):
        if call("project_get_status", {}, ok=False).get("bound"):
            break
        time.sleep(2)
    args = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                           "(Get-CimInstance Win32_Process -Filter \"Name='sas-core.exe'\").CommandLine"],
                          capture_output=True, text=True).stdout
    ev("CORE " + " ".join(args.split()[:6]))
    if "sas-core" not in args:
        fail("no sas-core runs")
    if "--use-dummy-device" in args:
        fail("the core runs on the dummy device")
    if "--plugin-host" not in args:
        fail("the core runs without its plugin host")
    call("plugin_host_status", {}, ok=False)
    call("scene_create", {"name": "Verse", "barLength": 4})
    scene = call("panel_create_track", {"panel": "loops", "name": "Tone", "loadSynth": False}).get("sceneId")
    call("track_place_audio_clip", {"trackId": "Tone", "filePath": tone, "position": 0})
    call("scene_activate", {"sceneId": scene}, ok=False)

    # Record the render endpoint's loopback while the deck plays.
    import numpy as np  # noqa: E402 (installed by the workflow)
    import soundcard as sc  # noqa: E402
    speaker = sc.default_speaker()
    ev(f"ENDPOINT {speaker.name}")
    mic = sc.get_microphone(speaker.id, include_loopback=True)
    got = {}

    def record():
        with mic.recorder(samplerate=RATE, channels=2) as rec:
            got["data"] = rec.record(numframes=RATE * 10)

    t = threading.Thread(target=record)
    t.start()
    time.sleep(0.5)
    call("deck_play", {"deckId": "loop-a"})
    t.join(timeout=30)
    call("deck_stop", {"deckId": "loop-a"}, ok=False)
    data = got.get("data")
    if data is None:
        fail("no loopback recording")
    ref = np.array(frames, dtype=np.float64)[: RATE * 2, 0]
    sig = np.asarray(data, dtype=np.float64)[:, 0]
    peak = float(np.max(np.abs(sig))) if sig.size else 0.0
    ev(f"LOOPBACK {sig.size} frames, peak {peak:.4f}")
    if peak < 0.01:
        fail("the loopback is silent")
    corr = np.correlate(sig, ref, mode="valid")
    lag = int(np.argmax(np.abs(corr)))
    seg = sig[lag: lag + ref.size]
    ncc = float(np.dot(seg, ref) / (np.linalg.norm(seg) * np.linalg.norm(ref) + 1e-12))
    gain = float(np.dot(seg, ref) / (np.dot(ref, ref) + 1e-12))
    ev(f"LEVEL lag {lag} frames, normalised correlation {ncc:.3f}, gain {gain:.3f}")
    if ncc <= 0.5:
        fail("the loopback is not the clip (normalised correlation <= 0.5)")

    # The bundled audio tool and ffmpeg: normalize (sas-audio-tool) then compress (ffmpeg's acompressor) on the tone.
    proc = call("process_audio", {"inputPath": tone, "operations": [
        {"tool": "normalize"}, {"tool": "compress", "params": {"threshold": -20, "ratio": 4}}]})
    out_path = proc.get("outputPath") or ""
    if not out_path or not os.path.isfile(out_path) or os.path.getsize(out_path) <= 44:
        fail(f"process_audio left no output ({out_path!r})")
    ev(f"PROCESS {proc.get('opsApplied')} -> {os.path.getsize(out_path)} bytes")

    # The bundled stem splitter (#267): a 1 s input (one segment, the fewest runner minutes) split into its 4 stems.
    # Completion and the 4 stem files are asserted; the time is logged, never asserted (the split is slow by design
    # until 6.0.6).
    one = os.path.join(work, "one-second.wav")
    with wave.open(one, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(44100)
        w.writeframes(b"".join(struct.pack("<hh", int(12000 * math.sin(2 * math.pi * 220 * n / 44100)),
                                           int(12000 * math.sin(2 * math.pi * 330 * n / 44100))) for n in range(44100)))
    # sas_split_stems is async: it returns a jobId at once; wait_for_job blocks up to 60 s a call (its cap), so the
    # loop makes few requests. The whole split is bounded at 1800 s.
    split_t0 = time.time()
    job = call("sas_split_stems", {"path": one}).get("jobId")
    if not job:
        fail("sas_split_stems returned no jobId")
    done = {}
    while time.time() - split_t0 < 1800:
        done = call("wait_for_job", {"jobId": job, "timeoutSeconds": 60}, timeout=90)
        if done.get("status") in ("completed", "failed", "cancelled"):
            break
    if done.get("status") not in ("completed", "failed", "cancelled"):
        fail("the split did not finish within 1800 s")
    if done.get("status") != "completed":
        fail(f"the split job ended {done['status']}: {str(done.get('error'))[:300]}")
    stems = ((done.get("result") or {}).get("changes") or {}).get("stems") or []
    kinds = sorted(st.get("stemType", "") for st in stems)
    if kinds != ["bass", "drums", "other", "vocals"] or not all(os.path.isfile(st.get("filePath", "")) for st in stems):
        fail(f"the split did not give the 4 stem files ({kinds})")
    ev(f"SPLIT 1 s input -> {kinds} in {time.time() - split_t0:.0f} s")

    # A fresh install has no scan cache: force a rescan (it walks the plugin folders), then wait for the list.
    call("master_monitor_inspect", {"rescan": True}, ok=False)
    effects = []
    for _ in range(60):
        listed = call("list_effects", {"query": "Lab Gain"}, ok=False)
        effects = listed.get("effects") or []
        if effects or listed.get("notReady") is False:
            break
        time.sleep(2)
    ev(f"SCAN total {listed.get('total')} notReady {listed.get('notReady')}")
    if not effects:
        fail("the scan did not find the smoke plugin")
    call("fx_add_plugin", {"track": "Tone", "pluginId": effects[0]["pluginId"]})
    rack = call("fx_list_plugins", {"track": "Tone"}, ok=False)
    ev(f"RACK {json.dumps(rack)[:300]}")

    if editor_fixture:
        editor_check(call)
    for name in filter(None, os.environ.get("SMOKE_REAL_PLUGINS", "").split("|")):
        real_editor_check(call, name)
    call("project_close", {}, ok=False)
finally:
    cleanup()

uninstaller = next((os.path.join(app_dir, f) for f in os.listdir(app_dir) if f.lower().startswith("uninstall") and f.lower().endswith(".exe")), None)
if uninstaller is None:
    fail("no uninstaller")
subprocess.run([uninstaller, "/S"], timeout=600)
ev("UNINSTALLED")
ev("END ok")
