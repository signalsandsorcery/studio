import ctypes as c
from ctypes import wintypes as w
import json
import os
import time

kernel = c.WinDLL("kernel32", use_last_error=True)
ntdll = c.WinDLL("ntdll", use_last_error=True)


def bind(dll, name, result, *args):
    call = getattr(dll, name)
    call.restype = result
    call.argtypes = args
    return call


current = bind(kernel, "GetCurrentProcess", w.HANDLE)
duplicate = bind(kernel, "DuplicateHandle", w.BOOL, w.HANDLE, w.HANDLE, w.HANDLE,
                 c.POINTER(w.HANDLE), w.DWORD, w.BOOL, w.DWORD)
open_process = bind(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
close = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
process_id = bind(kernel, "GetProcessId", w.DWORD, w.HANDLE)
wait_object = bind(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
query = bind(ntdll, "NtQueryInformationProcess", w.LONG, w.HANDLE, w.ULONG,
             c.c_void_p, w.ULONG, c.POINTER(w.ULONG))

ACCESS = 0x00100000 | 0x1000  # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
EXITED = 0
TIMEOUT = 0x102
BUDGET = 5


class BasicInformation(c.Structure):
    _fields_ = [
        ("exit_status", w.LONG), ("peb", c.c_void_p),
        ("affinity", c.c_size_t), ("base_priority", w.LONG),
        ("pid", c.c_size_t), ("parent_pid", c.c_size_t),
    ]


def os_parent():
    info = BasicInformation()
    status = query(current(), 0, c.byref(info), c.sizeof(info), None)
    if status != 0:
        raise OSError(f"ProcessBasicInformation failed: NTSTATUS {status:#x}")
    assert info.pid == os.getpid()
    return info.parent_pid


def wait_handle(handle, milliseconds):
    result = wait_object(handle, milliseconds)
    if result not in (EXITED, TIMEOUT):
        raise c.WinError(c.get_last_error())
    return result


def checked(value):
    if not value:
        raise c.WinError(c.get_last_error())
    return value


def write(root, name, data=None):
    temporary = root / (name + ".tmp")
    temporary.write_text(json.dumps(data), encoding="utf-8")
    temporary.replace(root / name)


def read(root, name):
    deadline = time.monotonic() + BUDGET
    while time.monotonic() < deadline:
        try:
            return json.loads((root / name).read_text(encoding="utf-8"))
        except FileNotFoundError:
            time.sleep(0.01)
    raise TimeoutError(name)


def get_exit_code(handle):
    function = bind(kernel, "GetExitCodeProcess", w.BOOL, w.HANDLE, c.POINTER(w.DWORD))
    code = w.DWORD()
    checked(function(handle, c.byref(code)))
    return code.value
