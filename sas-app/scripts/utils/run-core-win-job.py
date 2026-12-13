"""Test-only Win32 Job Object launcher for the Studio core tier."""

import _winapi
import ctypes as c
import ctypes.wintypes as w
import msvcrt
import os
import subprocess
import sys
import threading
import time

kernel = c.WinDLL("kernel32", use_last_error=True)
CREATE_SUSPENDED = 0x00000004
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
ERROR_MORE_DATA = 234
KILL_ON_JOB_CLOSE = 0x2000
DRAIN_SECONDS = 5


def api(name, result, *args):
    call = getattr(kernel, name)
    call.restype, call.argtypes = result, args
    return call


create_job = api("CreateJobObjectW", w.HANDLE, w.LPVOID, w.LPCWSTR)
set_job = api("SetInformationJobObject", w.BOOL, w.HANDLE, w.DWORD, w.LPVOID, w.DWORD)
assign_job = api("AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE)
is_in_job = api("IsProcessInJob", w.BOOL, w.HANDLE, w.HANDLE, c.POINTER(w.BOOL))
query_job = api("QueryInformationJobObject", w.BOOL, w.HANDLE, w.DWORD, w.LPVOID, w.DWORD, c.POINTER(w.DWORD))
terminate_job = api("TerminateJobObject", w.BOOL, w.HANDLE, w.DWORD)
resume_thread = api("ResumeThread", w.DWORD, w.HANDLE)


class BasicLimits(c.Structure):
    _fields_ = [
        ("per_process", w.LARGE_INTEGER), ("per_job", w.LARGE_INTEGER), ("flags", w.DWORD),
        ("min_ws", c.c_size_t), ("max_ws", c.c_size_t), ("active", w.DWORD),
        ("affinity", c.c_size_t), ("priority", w.DWORD), ("scheduling", w.DWORD),
    ]


class ExtendedLimits(c.Structure):
    _fields_ = [
        ("basic", BasicLimits), ("io_counters", w.LARGE_INTEGER * 6),
        ("memory_limits_and_peaks", c.c_size_t * 4),
    ]


def required(value):
    if not value:
        raise c.WinError(c.get_last_error())


def current_count(job):
    capacity = 8
    while capacity <= 65536:
        buffer = c.create_string_buffer(8 + c.sizeof(c.c_size_t) * capacity)
        if query_job(job, 3, buffer, len(buffer), None):  # JobObjectBasicProcessIdList
            assigned, listed = (w.DWORD * 2).from_buffer(buffer)
            if assigned != listed:
                raise RuntimeError("incomplete Windows job membership")
            return assigned
        error = c.get_last_error()
        if error != ERROR_MORE_DATA:
            raise c.WinError(error)
        capacity *= 2
    raise RuntimeError("Windows job member list exceeded the observation limit")


def wait_for_drain(job):
    deadline = time.monotonic() + DRAIN_SECONDS
    while current_count(job) > 0:
        if time.monotonic() >= deadline:
            raise TimeoutError("Windows job drain did not finish")
        time.sleep(0.025)


def spawn_suspended(command):
    with open(os.devnull, "rb") as null:
        diagnostic = msvcrt.get_osfhandle(2)
        handles = [msvcrt.get_osfhandle(null.fileno()), diagnostic, diagnostic]
        # Neither the private outcome pipe (stdout) nor the job handle enters Jest.
        changed = [handle for handle in set(handles) if not os.get_handle_inheritable(handle)]
        try:
            for handle in changed:
                os.set_handle_inheritable(handle, True)
            startup = subprocess.STARTUPINFO(
                dwFlags=subprocess.STARTF_USESTDHANDLES,
                hStdInput=handles[0], hStdOutput=handles[1], hStdError=handles[2],
                lpAttributeList={"handle_list": list(set(handles))},
            )
            return _winapi.CreateProcess(
                command[0], subprocess.list2cmdline(command), None, None, True,
                CREATE_SUSPENDED, None, None, startup,
            )
        finally:
            for handle in changed:
                os.set_handle_inheritable(handle, False)


def watch_owner(stop):
    try:
        os.read(0, 1)  # Explicit cancellation or owner pipe closure.
    finally:
        stop.set()


def create_private_job():
    job = create_job(None, None)
    required(job)
    try:
        if os.get_handle_inheritable(job):
            raise RuntimeError("Windows test job must not be inheritable")
        limits = ExtendedLimits()
        limits.basic.flags = KILL_ON_JOB_CLOSE
        required(set_job(job, 9, c.byref(limits), c.sizeof(limits)))  # JobObjectExtendedLimitInformation
        return job
    except BaseException:
        _winapi.CloseHandle(job)
        raise


def attach_before_resume(job, process):
    try:
        required(assign_job(job, process))
        member = w.BOOL()
        required(is_in_job(process, job, c.byref(member)))
        if not member.value:
            raise RuntimeError("owned suspended process is outside the Windows test job")
    except (OSError, RuntimeError) as error:
        # The handle belongs to the direct process we just created, which is still suspended.
        _winapi.TerminateProcess(process, 1)
        if _winapi.WaitForSingleObject(process, 5000) != WAIT_OBJECT_0:
            raise RuntimeError("failed attachment and suspended process could not be reaped") from error
        raise


def supervise(command, timeout):
    job = create_private_job()
    process = thread = None
    try:
        try:
            process, thread, _, _ = spawn_suspended(command)
        except OSError as error:
            wait_for_drain(job)
            return 1, f"spawn failed: {error}"
        try:
            attach_before_resume(job, process)
        except (OSError, RuntimeError) as error:
            wait_for_drain(job)
            return 1, f"assignment refused before resume: {error}"
        if resume_thread(thread) != 1:
            raise RuntimeError("could not resume attached Windows test process")

        stop = threading.Event()
        threading.Thread(target=watch_owner, args=(stop,), daemon=True).start()
        deadline = time.monotonic() + timeout
        while True:
            state = _winapi.WaitForSingleObject(process, 25)
            if state == WAIT_OBJECT_0:
                exit_code = _winapi.GetExitCodeProcess(process)
                code = exit_code if 0 <= exit_code <= 255 else 1
                reason = "root exited"
                break
            if state != WAIT_TIMEOUT:
                raise RuntimeError(f"unexpected Windows root wait result {state}")
            if stop.is_set() or time.monotonic() >= deadline:
                code = 1
                reason = "owner stopped" if stop.is_set() else "timeout"
                break

        # Root completion does not imply descendants exited.
        if current_count(job):
            required(terminate_job(job, 1))
        if _winapi.WaitForSingleObject(process, 5000) != WAIT_OBJECT_0:
            raise TimeoutError("the Windows test root did not exit")
        wait_for_drain(job)
        return code, reason
    finally:
        _winapi.CloseHandle(job)  # Kills only attached processes on an unverified error path.
        if thread is not None:
            _winapi.CloseHandle(thread)
        if process is not None:
            _winapi.CloseHandle(process)


def main():
    timeout, *command = sys.argv[1:]
    try:
        code, reason = supervise(command, float(timeout))
        print(f"[test:core] Windows job drained: {reason}", file=sys.stderr, flush=True)
        print(f"drained {code}", flush=True)
        return code
    except (OSError, RuntimeError, KeyboardInterrupt) as error:
        print(f"[test:core] Windows job drain unverified: {error}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
