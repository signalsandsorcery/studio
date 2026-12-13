#!/usr/bin/env python3
# The beta's editor smoke in an isolated container under Xvfb: the installed .deb, Surge XT 1.3.4 (the lab's pinned
# plugin, D-849) installed in the container only, a Surge-backed track made through the API, its editor opened (a
# window appears on the X display), then closed (the window goes), twice. The dummy audio device.
import json, os, signal, subprocess, sys, time, urllib.request
deb, surge = sys.argv[1], sys.argv[2]
subprocess.run(["dpkg", "-i", deb], check=True, capture_output=True)
subprocess.run(["dpkg", "-i", surge], check=True, capture_output=True)
HOME, RUN = "/home/fixture", "/tmp/run-fixture"
os.makedirs(RUN, mode=0o700, exist_ok=True); os.chown(RUN, 1000, 1000)
subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1600x1000x24", "-nolisten", "tcp"], stderr=subprocess.DEVNULL)
time.sleep(1)
env = {"HOME": HOME, "XDG_RUNTIME_DIR": RUN, "DISPLAY": ":99", "PATH": "/usr/bin:/bin", "SAS_ENGINE_DUMMY_DEVICE": "1",
       "SAS_API_AUTH": "strict"}
log = open("/out/editor-app.log", "w")
p = subprocess.Popen(["runuser", "-u", "fixture", "--", "env", *[f"{k}={v}" for k, v in env.items()],
                      "/opt/signals-and-sorcery/signals-and-sorcery"], stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
door = f"{RUN}/signals-and-sorcery/api.json"
for _ in range(120):
    if os.path.exists(door) or p.poll() is not None: break
    time.sleep(1)
out = {"door": os.path.exists(door)}
def call(action, params):
    d = json.load(open(door))
    req = urllib.request.Request(f"http://127.0.0.1:{d['port']}/api/v1/execute", method="POST",
        data=json.dumps({"action": action, "params": params}).encode(),
        headers={"Authorization": f"Bearer {d['token']}", "Content-Type": "application/json"})
    try: return json.loads(urllib.request.urlopen(req, timeout=180).read()).get("data") or {}
    except Exception as e: return {"error": str(e)}
def windows():
    t = subprocess.run(["xwininfo", "-root", "-tree"], env={"DISPLAY": ":99"}, capture_output=True, text=True).stdout
    return [l.strip()[:120] for l in t.splitlines() if "surge" in l.lower()]
if out["door"]:
    time.sleep(2)
    out["create"] = bool(call("project_create_new_engine", {"name": "Editors"}).get("success"))
    for _ in range(30):
        if (call("project_get_status", {}).get("changes") or {}).get("bound"): break
        time.sleep(1)
    call("scene_create", {"name": "Verse", "barLength": 4})
    # The synths panel's track with its instrument (Surge XT). It needs the core's first plugin scan to have finished
    # (else SCAN_NOT_READY, and the panel takes the track out again): retried until it loads, up to 60 s.
    t0 = time.time()
    while True:
        t = call("panel_create_track", {"panel": "synths", "name": "Bass", "loadSynth": True})
        if t.get("success") or time.time() - t0 > 60: break
        time.sleep(2)
    out["track_s"] = round(time.time() - t0, 1)
    out["instrument"] = (t.get("changes") or {}).get("instrumentName")
    out["track"] = bool(t.get("success"))
    out["rounds"] = []
    time.sleep(3)  # the instrument settles in the plugin host (an open within milliseconds of the load can fail)
    for i in range(3):
        o = call("instrument_open_editor", {"track": "Bass"})
        time.sleep(3)
        shown = windows()
        c = call("instrument_close_editor", {"track": "Bass"})
        time.sleep(2)
        gone = windows()
        out["rounds"].append({"open": bool(o.get("success")), "plugin": (o.get("changes") or {}).get("pluginName"),
                              "open_msg": (o.get("message") or o.get("error") or "")[:160], "window_shown": bool(shown),
                              "close": bool(c.get("success")), "window_gone": not gone, "windows": shown[:2]})
    out["alive"] = p.poll() is None
try: os.killpg(p.pid, signal.SIGTERM); p.wait(timeout=30)
except Exception: os.killpg(p.pid, signal.SIGKILL)
print(json.dumps(out))
