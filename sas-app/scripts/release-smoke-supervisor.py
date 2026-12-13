"""Owned-session supervisor: stay alive across app exec/exit, kill only our own group."""
import json
import os
import select
import signal
import subprocess
import sys
import time


def main():
    nonce, command = sys.argv[1], sys.argv[2:]
    if len(nonce) != 64 or any(c not in '0123456789abcdef' for c in nonce) or not command:
        raise ValueError('Invalid supervisor arguments')
    pid = os.getpid()
    if os.getpgrp() != pid or os.getsid(0) != pid:
        raise RuntimeError('Not our own isolated session/group leader')
    # App and descendants never inherit the control channel or supervisor stdin.
    os.set_inheritable(3, False)
    channel = os.fdopen(3, 'w', buffering=1)
    def tell(kind, **fields):
        channel.write(json.dumps(dict(schema=1, kind=kind, nonce=nonce, pid=pid, **fields)) + '\n')
    def reap_group():
        # Not a cached external PID: this process is still the session/group leader.
        if os.getpgrp() != pid or os.getsid(0) != pid:
            raise RuntimeError('Supervisor ownership lost')
        os.killpg(pid, signal.SIGKILL)
    signal.signal(signal.SIGTERM, lambda *_: reap_group())
    signal.signal(signal.SIGINT, lambda *_: reap_group())
    signal.signal(signal.SIGHUP, lambda *_: reap_group())
    try:
        tell('ready', pgid=os.getpgrp(), sid=os.getsid(0), executable=sys.executable)
        deadline = time.monotonic() + 250
        child = None
        exit_reported = False
        def report_exit():
            nonlocal exit_reported
            if child is None or exit_reported:
                return
            code = child.poll()
            if code is not None:
                tell('app-exit', appPid=child.pid, returnCode=code,
                     exitCode=code if code >= 0 else None,
                     signalNumber=-code if code < 0 else None)
                exit_reported = True
        while time.monotonic() < deadline:
            report_exit()  # retain group anchor even after reporting app exit
            if not select.select([sys.stdin], [], [], 0.1)[0]:
                continue
            line = sys.stdin.readline()
            if line == f'START {nonce}\n' and child is None:
                child = subprocess.Popen(command, stdin=subprocess.DEVNULL, close_fds=True)
                tell('started', appPid=child.pid)
            elif line == f'STOP {nonce}\n' or not line:
                report_exit()  # report only a status already available before group teardown
                return
            else:
                raise RuntimeError('Invalid supervisor command')
    finally:
        reap_group()


if __name__ == '__main__':
    main()
