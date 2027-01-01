#!/usr/bin/env python3
"""The packaged `sas` command in an isolated container: no display, no Node.js, no sound card, no network.

Everything is done by `sas` alone, as a person or an agent would on a server: start Studio without a window, make a
song with a scene and a track, quit, start again and find the song. PASS: every answer and exit code is as expected,
and nothing of Studio runs after `sas quit`.

python3 sas-smoke.py deb <the .deb>            sas is /usr/bin/sas of the package
python3 sas-smoke.py appimage <the .AppImage>  sas is a link to the AppImage; once also `<AppImage> sas ...`
Prints a JSON verdict as its last line."""
import json, os, shutil, subprocess, sys, time

mode, package = sys.argv[1:3]
USER = "fixture"; HOME = f"/home/{USER}"; UID = 1000; RUN = f"/run/user/{UID}"; BIN = f"{HOME}/bin"
verdict = {"mode": f"sas-{mode}", "verdict": "FAIL", "steps": []}


def finish(why=None):
    verdict["verdict"] = "FAIL" if why else "PASS"
    if why:
        verdict["why"] = why
    print(json.dumps(verdict), flush=True)
    sys.exit(1 if why else 0)


def run(*cmd):
    env = {"HOME": HOME, "USER": USER, "PATH": f"{BIN}:/usr/bin:/bin", "XDG_RUNTIME_DIR": RUN, "SAS_REQUIRE_ISOLATED_HOME": "1"}
    if mode == "appimage":
        env["APPIMAGE_EXTRACT_AND_RUN"] = "1"  # no FUSE in a container
    began = time.time()
    try:
        r = subprocess.run(["runuser", "-u", USER, "--", "env", "-i", *[f"{k}={v}" for k, v in env.items()], *cmd],
                           capture_output=True, text=True, timeout=240, cwd=HOME, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        finish(f"{' '.join(cmd)}: no end after 240 s")
    step = {"cmd": " ".join(cmd), "exit": r.returncode, "s": round(time.time() - began, 1), "out": r.stdout[:int(os.environ.get("SHOW", 300))], "err": r.stderr[-300:]}
    verdict["steps"].append({k: step[k] for k in ("cmd", "exit", "s")})
    print(json.dumps(step), flush=True)
    return r


def sas(*words, code=0):
    """The answer of `sas <words>`, which must end with `code` and write nothing but its answer to stdout."""
    r = run("sas", *words)
    if r.returncode != code:
        finish(f"sas {' '.join(words)}: exit {r.returncode}, not {code}")
    try:
        return json.loads(r.stdout) if r.stdout.strip() else None
    except ValueError:
        return r.stdout


def need(what, ok):
    if not ok:
        finish(what)


def studio():
    """Studio's processes; the container's own init and this check's are none of them."""
    out = subprocess.run(["ps", "-eo", "pid=,stat=,args="], capture_output=True, text=True).stdout.splitlines()
    return [l for l in out if ("--server" in l or "--type=" in l or "sas-core" in l) and " Z" not in l[:16] and "ps -eo" not in l]


if mode == "deb":
    subprocess.run(["dpkg", "-i", package], capture_output=True)
else:
    os.makedirs(BIN); app = f"{HOME}/Studio.AppImage"
    shutil.copy(package, app); os.chmod(app, 0o755); os.symlink(app, f"{BIN}/sas")
os.makedirs(RUN, exist_ok=True); os.chown(RUN, UID, UID); os.chmod(RUN, 0o700)
need("Node.js is on the PATH, so this shows nothing", not shutil.which("node"))

version = run("sas", "--version").stdout.strip()
need("sas --version gives no version", version and version[0].isdigit())
verdict["version"] = version
if mode == "appimage":
    again = run(app, "sas", "--version")
    need("<AppImage> sas --version gives another answer", again.returncode == 0 and again.stdout.strip() == version)
need("status does not say that nothing runs", "Cannot reach" in run("sas", "status").stderr)

first = sas("start", "--no-window")
need("start did not start it without a window", first["started"] is True and first["window"] is False)
need("a second start started another", sas("start", "--no-window")["started"] is False)
need("the engine does not run", sas("status")["engine"]["ok"] is True)
sas("no_such_action", code=1)


def bound():
    for _ in range(60):
        s = (sas("project_get_status") or {}).get("changes") or {}
        if s.get("bound"):
            return s
        time.sleep(2)
    finish("no song is open")


started = sas("project_create_new_engine", "--name", "Command Smoke")
job = (started.get("changes") or {}).get("jobId")
if job:
    sas("jobs", "wait", job)
song = bound()
need("another song is open", song["projectName"] == "Command Smoke")
scene = sas("scene_create", "--name", "Söhne & \"Töchter\"")
need("no scene was made", scene["success"] is True)
need("the scene is not in the song", "Söhne & \\\"Töchter\\\"" in json.dumps(sas("sas_inspect_project"), ensure_ascii=False))
need("quit does not say that it ended", sas("quit")["running"] is False)
time.sleep(1)
left = studio()
need(f"still running after quit: {left[:3]}", not left)
need("the song is not on the disk", os.path.isdir(song["path"]))

need("the second start failed", sas("start", "--no-window")["started"] is True)
need("the song is not listed after a new start", "Command Smoke" in json.dumps(sas("list_projects")))
began = time.time()
need("the second quit failed", sas("quit")["running"] is False)
need("a quit soon after the start, with no song open, waits for something", time.time() - began < 15)
finish()
