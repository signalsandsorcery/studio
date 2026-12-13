#!/usr/bin/env python3
# The AppImage smoke (E12): as the fixture user under Xvfb, start the AppImage (extract-and-run: no FUSE in a container)
# with the dummy device; expect either the API door plus a project created, or (where user namespaces are refused, run
# with no-userns.json) the sandbox refusal pointing to the .deb and no door. argv[1] = expect "start" | "refuse".
# The AppImage is mounted at /w/app.AppImage; the app's log goes to /out. Prints one JSON line; exit 0 on PASS.
import json, os, subprocess, sys, time, urllib.request, shutil
expect = sys.argv[1]
src = "/w/app.AppImage"; app = "/home/fixture/app.AppImage"
shutil.copy(src, app); os.chmod(app, 0o755); os.chown(app, 1000, 1000)
RUN = "/tmp/run-fixture"; os.makedirs(RUN, mode=0o700, exist_ok=True); os.chown(RUN, 1000, 1000)
subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], stderr=subprocess.DEVNULL); time.sleep(1)
env = {"HOME": "/home/fixture", "XDG_RUNTIME_DIR": RUN, "DISPLAY": ":99", "PATH": "/usr/bin:/bin", "SAS_ENGINE_DUMMY_DEVICE": "1",
       "SAS_API_AUTH": "strict", "APPIMAGE_EXTRACT_AND_RUN": "1"}
log = open("/out/appimage-app.log", "w")
p = subprocess.Popen(["runuser", "-u", "fixture", "--", "env", *[f"{k}={v}" for k, v in env.items()], app],
                     stdout=log, stderr=subprocess.STDOUT, start_new_session=True, cwd="/home/fixture")
door = f"{RUN}/signals-and-sorcery/api.json"
for _ in range(150):
    if os.path.exists(door) or p.poll() is not None: break
    time.sleep(1)
out = {"expect": expect, "door": os.path.exists(door), "exited": p.poll()}
if out["door"]:
    time.sleep(3); d = json.load(open(door))
    req = urllib.request.Request(f"http://127.0.0.1:{d['port']}/api/v1/execute", method="POST",
        data=json.dumps({"action": "project_create_new_engine", "params": {"name": "AppImageSmoke"}}).encode(),
        headers={"Authorization": f"Bearer {d['token']}", "Content-Type": "application/json"})
    r = json.loads(urllib.request.urlopen(req, timeout=180).read())
    out["create"] = r.get("success") is True and (r.get("data") or {}).get("success") is True
    out["core"] = "--use-dummy-device" in subprocess.run(["pgrep", "-af", "sas-core"], capture_output=True, text=True).stdout
log.flush(); txt = open("/out/appimage-app.log").read()
out["refusal_msg"] = next((l.strip()[:200] for l in txt.splitlines() if ".deb" in l), None)
try: os.killpg(p.pid, 15)
except OSError: pass
ok = (expect == "start" and out.get("create")) or (expect == "refuse" and not out["door"] and out["refusal_msg"])
out["verdict"] = "PASS" if ok else "FAIL"
print(json.dumps(out)); sys.exit(0 if ok else 1)
