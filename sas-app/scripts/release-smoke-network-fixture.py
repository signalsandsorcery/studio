"""Owned numeric-loopback controls only. Imported by mocked tests without effects."""
import errno
import json
import os
import selectors
import socket
import subprocess
import sys
import threading
from pathlib import Path

ALLOWED_PORT = 21843
DENIED_PORT = 21844  # not any API/engine-fallback/MCP port in the tested profile
HOSTS = ('127.0.0.1', '::1')
POLICY_ERRNOS = (errno.EPERM, errno.EACCES)


def endpoint(host, port):
    if host not in HOSTS or port not in (ALLOWED_PORT, DENIED_PORT):
        raise ValueError('Only the two owned numeric loopback endpoints are allowed')
    return socket.AF_INET if host == '127.0.0.1' else socket.AF_INET6


def new_socket(host, port):
    sock = socket.socket(endpoint(host, port), socket.SOCK_STREAM)
    sock.settimeout(3)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if host == '::1':
        sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    return sock  # no SO_REUSEPORT; occupied means refusal, never attach/kill


def denial(error, phase):
    print(json.dumps({'denied': error.errno in POLICY_ERRNOS, 'errno': error.errno, 'phase': phase}), flush=True)
    return 13 if error.errno in POLICY_ERRNOS else 1


def client(host, port, token):
    with new_socket(host, port) as sock:
        try:
            sock.connect((host, port))
        except OSError as error:
            # Only denial of connect itself is outbound negative evidence.
            return denial(error, 'connect')
        try:
            sock.sendall(token.encode())
            reply = sock.recv(256).decode()
            if reply != token:
                raise RuntimeError('Owned server token mismatch')
            print(json.dumps({'connected': True}), flush=True)
            return 0
        except OSError as error:
            # A successful connection already disproves the expected connect denial.
            # Never relabel send/recv EPERM/EACCES as a blocked connection.
            print(json.dumps({'denied': False, 'connected': True, 'errno': error.errno,
                              'phase': 'post-connect-io'}), flush=True)
            return 1


def server(host, port, token):
    with new_socket(host, port) as sock:
        try:
            sock.bind((host, port)); sock.listen(1)
        except OSError as error:
            return denial(error, 'bind/listen')
        print(json.dumps({'ready': True, 'host': host, 'port': port}), flush=True)
        try:
            connection, _ = sock.accept()
            with connection:
                connection.settimeout(3)
                if connection.recv(256).decode() != token:
                    raise RuntimeError('Owned client token mismatch')
                connection.sendall(token.encode())
            return 0
        except OSError as error:
            return denial(error, 'accept')


def argv(script, profile, mode, host, port, token, confined):
    endpoint(host, port)
    command = ['/usr/bin/python3', str(script), mode, host, str(port), token]
    return ['/usr/bin/sandbox-exec', '-f', str(profile), *command] if confined else command


def result(name, command, code, stdout, stderr, expected, phase=None):
    messages = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    passed = code == expected
    if expected == 13:
        passed = passed and any(m.get('denied') is True and m.get('errno') in POLICY_ERRNOS and m.get('phase') == phase for m in messages)
    return {'name': name, 'command': command, 'exitCode': code, 'stdout': messages,
            'stderr': stderr[:2000], 'expectedExit': expected, 'passed': passed}


def inbound(script, profile, host, port, token, confined, expected):
    # First reserve the exact endpoint ourselves. On a collision, refuse without launching/connecting.
    with new_socket(host, port) as reservation:
        reservation.bind((host, port)); reservation.listen(1)
    command = argv(script, profile, 'server', host, port, token, confined)
    proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    first = ''
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            if not selector.select(5):
                raise RuntimeError('Owned server readiness timeout')
            first = proc.stdout.readline()
        message = json.loads(first) if first.strip() else {}
        # Never probe a listener unless OUR child has positively acknowledged its exclusive bind.
        if message.get('ready'):
            if expected != 0:
                proc.terminate()  # exact Popen child only; unexpected permission is failure
            else:
                with new_socket(host, port) as peer:
                    peer.connect((host, port)); peer.sendall(token.encode())
                    if peer.recv(256).decode() != token:
                        raise RuntimeError('Inbound owned server token mismatch')
        out, err = proc.communicate(timeout=5)
        return result(f'inbound-bind-{host}-{port}-{confined}', command, proc.returncode, first + out, err, expected, 'bind/listen')
    finally:
        if proc.poll() is None:
            proc.kill(); proc.communicate(timeout=5)


def outbound(script, profile, host, port, token, rows):
    with new_socket(host, port) as listener:
        listener.bind((host, port)); listener.listen(2); listener.settimeout(0.1)
        done = threading.Event(); hits = []; errors = []
        def serve():
            while not done.is_set():
                try:
                    connection, _ = listener.accept()
                except socket.timeout:
                    continue
                except OSError as error:
                    if not done.is_set(): errors.append(str(error))
                    break
                with connection:
                    try:
                        connection.settimeout(3)
                        data = connection.recv(256).decode()
                        hits.append(data)
                        if data != token: raise RuntimeError('Foreign/unmatched connection')
                        connection.sendall(token.encode())
                    except Exception as error:
                        errors.append(str(error))
        worker = threading.Thread(target=serve)
        worker.start()
        try:
            for confined in (False, True):
                before = len(hits)
                expected = 13 if confined and port == DENIED_PORT else 0
                command = argv(script, profile, 'client', host, port, token, confined)
                r = subprocess.run(command, capture_output=True, text=True, timeout=6)
                row = result(f'outbound-{host}-{port}-{confined}', command, r.returncode, r.stdout, r.stderr, expected, 'connect')
                row['ownedServerHits'] = len(hits) - before
                row['passed'] = row['passed'] and row['ownedServerHits'] == (0 if expected == 13 else 1) and not errors
                rows.append(row)
        finally:
            done.set(); worker.join(timeout=4)
            if worker.is_alive(): raise RuntimeError('Owned server thread did not stop')


def supervise(profile, runtime):
    profile, runtime = Path(profile).resolve(strict=True), Path(runtime).resolve(strict=True)
    if not str(runtime).startswith('/private/tmp/sas-smoke-network-') or profile.parent != runtime.parent:
        raise ValueError('Owned network fixture paths required')
    script = Path(__file__).resolve(strict=True)
    if script.parent != runtime: raise ValueError('Fixture code must be staged in its owned runtime')
    rows = []; failure = None
    try:
        for host in HOSTS:
            for port in (ALLOWED_PORT, DENIED_PORT):
                outbound(script, profile, host, port, os.urandom(32).hex(), rows)
                for confined in (False, True):
                    expected = 13 if confined and port == DENIED_PORT else 0
                    rows.append(inbound(script, profile, host, port, os.urandom(32).hex(), confined, expected))
    except Exception as error:
        failure = str(error)
    report = {'kind': 'owned-loopback-network-controls', 'status': 'controls-passed' if not failure and len(rows) == 16 and all(r['passed'] for r in rows) else 'failed',
              'results': rows, 'error': failure, 'boundaries': ['numeric IPv4/IPv6 loopback only', 'owned permitted port 21843 vs unreserved 21844',
              'negative inbound tests bind/listen refusal; no claim of independent accept denial', 'no remote traffic, DNS, Electron, or preference operations']}
    print(json.dumps(report), flush=True)
    return 0 if report['status'] == 'controls-passed' else 1


if __name__ == '__main__':
    try:
        if len(sys.argv) == 4 and sys.argv[1] == 'supervise':
            sys.exit(supervise(sys.argv[2], sys.argv[3]))
        if len(sys.argv) == 5 and sys.argv[1] in ('client', 'server'):
            sys.exit((client if sys.argv[1] == 'client' else server)(sys.argv[2], int(sys.argv[3]), sys.argv[4]))
        raise ValueError('Unknown fixture mode')
    except Exception as error:
        print(json.dumps({'error': str(error)}), flush=True)
        sys.exit(1)
