from pathlib import Path
from ctypes import wintypes as w
import json
import os
import runpy
import subprocess
import sys
import tempfile
import time

script = Path(__file__).resolve()
runner = script.parents[3] / "utils" / "run-core-win-job.py"
platform = runpy.run_path(str(script.with_name("parent_watch.py")))
read, write, checked = (platform[name] for name in ("read", "write", "checked"))
wait, close = (platform[name] for name in ("wait_handle", "close"))


def leaf(root, parent_pid, observer):
    assert checked(platform["process_id"](observer)) == parent_pid == platform["os_parent"]()
    assert wait(observer, 0) == platform["TIMEOUT"]
    write(root, "leaf-ready", os.getpid())
    try:
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if (root / "stop").exists():
                write(root, "leaf-drained")
                return 0
            if wait(observer, 25) == platform["EXITED"]:
                # A separate self-cleanup route would produce a different exit code.
                time.sleep(2)
                write(root, "leaf-fallback")
                return 27
        return 28
    finally:
        checked(close(observer))


def helper(root):
    write(root, "helper-entered", os.getpid())
    current = platform["current"]()
    resource = w.HANDLE()
    checked(platform["duplicate"](current, current, current, platform["c"].byref(resource),
                                  platform["ACCESS"], True, 0))
    try:
        startup = subprocess.STARTUPINFO(lpAttributeList={"handle_list": [resource.value]})
        with (root / "leaf.log").open("wb") as log:
            child = subprocess.Popen(
                [sys.executable, "-I", str(script), "leaf", str(root), str(os.getpid()), str(resource.value)],
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, close_fds=True, startupinfo=startup,
            )
    finally:
        checked(close(resource.value))
    write(root, "tree", {"helper": os.getpid(), "leaf": child.pid})
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if (root / "stop").exists():
            assert child.wait(4) == 0
            write(root, "helper-drained")
            return 0
        time.sleep(.025)
    return 28


def broker(root, refuse):
    candidate = runpy.run_path(str(runner))
    supervise = candidate["supervise"]
    if refuse:
        globals_ = supervise.__globals__
        assign = globals_["assign_job"]
        spawn = globals_["spawn_suspended"]

        def record_suspended(command):
            result = spawn(command)
            write(root, "suspended", result[2])
            return result

        globals_["spawn_suspended"] = record_suspended
        globals_["assign_job"] = lambda job, process: assign(0, process)
    code, reason = supervise([sys.executable, "-I", str(script), "helper", str(root)], 12.0)
    print(json.dumps({"code": code, "reason": reason}), flush=True)
    return code


def run(root, mode):
    root.mkdir()
    owner = subprocess.Popen([sys.executable, "-I", str(script), "broker", str(root), mode],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    handles = {}
    code = {}
    try:
        if mode == "refuse":
            assert read(root, "suspended") > 0
            assert owner.wait(6) == 1
            stdout, stderr = owner.communicate()
            result = json.loads(stdout)
            assert result["code"] == 1 and "assignment refused before resume" in result["reason"]
            assert "WinError 6" in result["reason"], result
            assert not (root / "helper-entered").exists()
            assert not (root / "tree").exists()
            print(json.dumps({"mode": mode, "owner": owner.pid, **result}), flush=True)
            return
        pids = read(root, "tree")
        assert read(root, "helper-entered") == pids["helper"]
        assert read(root, "leaf-ready") == pids["leaf"]
        for role, pid in pids.items():
            handles[role] = checked(platform["open_process"](platform["ACCESS"], False, pid))
            assert checked(platform["process_id"](handles[role])) == pid
            assert wait(handles[role], 0) == platform["TIMEOUT"]
        if mode == "abrupt":
            # Terminate the exact private Job owner; no cooperative request is sent.
            owner.kill()
            assert owner.wait(5) == 1
        else:
            write(root, "stop")
            assert owner.wait(6) == 0
        stdout, stderr = owner.communicate(timeout=5)
        for role, handle in handles.items():
            assert wait(handle, 1500) == platform["EXITED"], role + " survived job owner"
            code[role] = platform["get_exit_code"](handle)
        assert not (root / "leaf-fallback").exists()
        if mode == "ordinary":
            assert json.loads(stdout) == {"code": 0, "reason": "root exited"}
            assert code == {"helper": 0, "leaf": 0}
        else:
            assert set(code.values()) == {0}, code
        assert (root / "helper-drained").exists() == (mode == "ordinary")
        assert (root / "leaf-drained").exists() == (mode == "ordinary")
        print(json.dumps({"mode": mode, "owner": owner.pid, "owned": pids, "exit_codes": code,
                          "owner_exit": owner.returncode, "stderr": stderr}), flush=True)
    finally:
        if owner.poll() is None:
            owner.kill()
            owner.wait(5)
        for handle in handles.values():
            try:
                assert wait(handle, 8000) == platform["EXITED"]
            finally:
                checked(close(handle))


def main():
    role = sys.argv[1]
    if role == "leaf":
        return leaf(Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]))
    if role == "helper":
        return helper(Path(sys.argv[2]))
    if role == "broker":
        return broker(Path(sys.argv[2]), sys.argv[3] == "refuse")
    assert role == "controller"
    root = Path(tempfile.mkdtemp(prefix="win-job-owner-receipts-", dir=Path(sys.argv[2]).resolve(strict=True)))
    for mode in ("ordinary", "abrupt", "refuse"):
        run(root / mode, mode)
    print(root)
    return 0


if __name__ == "__main__":
    sys.exit(main())
