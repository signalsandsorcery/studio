"""Owned fixture only. No preferences, connections, global census or signal-by-name."""
import hashlib, json, os, pathlib, select, socket, stat, subprocess, sys, time

def write(path, value):
    with open(path, 'x', encoding='utf8') as f:
        f.write(json.dumps(value)); f.flush(); os.fsync(f.fileno())

def read_ready(stream, timeout=2, limit=4096):
    # select readability is not a complete line. Nonblocking incremental reads share ONE deadline.
    fd = stream.fileno()
    os.set_blocking(fd, False)
    deadline = time.monotonic() + timeout
    data = b''
    while b'\n' not in data:
        remaining = deadline - time.monotonic()
        if remaining <= 0: raise RuntimeError('Child-ready deadline')
        if not select.select([fd], [], [], remaining)[0]:
            raise RuntimeError('Child-ready deadline')
        if time.monotonic() >= deadline: raise RuntimeError('Child-ready deadline')
        try: chunk = os.read(fd, limit + 1 - len(data))
        except BlockingIOError: continue
        if not chunk: raise RuntimeError('Child-ready EOF before complete line')
        data += chunk
        if len(data) > limit: raise RuntimeError('Oversized child witness')
    if time.monotonic() >= deadline: raise RuntimeError('Child-ready deadline')
    if data.count(b'\n') != 1 or not data.endswith(b'\n'):
        raise RuntimeError('Unexpected bytes after child witness')
    return data

PYTHON_IDENTITY_SHA256 = 'c77cfb3bd8e5cb42545b1fad882b95bb6d4ae0f13d10197f51bd206935ccb7a7'

def verify_python_identity(runtime):
    raw = (runtime / 'python-identity.json').read_bytes()
    if hashlib.sha256(raw).hexdigest() != PYTHON_IDENTITY_SHA256:
        raise RuntimeError('Unreviewed Python identity manifest')
    identity = json.loads(raw)
    for role in ('entrypoint', 'launcher', 'executable'):
        item = identity[role]
        if os.path.realpath(item['path']) != item['path']:
            raise RuntimeError('Noncanonical Python identity path')
        fd = os.open(item['path'], os.O_RDONLY | os.O_NOFOLLOW)
        try:
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or stat.S_IMODE(before.st_mode) != 0o755 or not 0 < before.st_size <= 2*1024*1024:
                raise RuntimeError('Unsafe Python identity file')
            data = b''
            while len(data) <= 2*1024*1024:
                chunk = os.read(fd, 65536)
                if not chunk: break
                data += chunk
            after = os.fstat(fd)
            if any(getattr(before, key) != getattr(after, key) for key in ('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns')) or len(data) != before.st_size or hashlib.sha256(data).hexdigest() != item['sha256']:
                raise RuntimeError('Python identity hash drift')
        finally: os.close(fd)
    if os.path.realpath(sys.executable) != identity['launcher']['path']:
        raise RuntimeError('Unreviewed Python launcher')
    return identity

def main():
    mode, root = sys.argv[1:]
    runtime = pathlib.Path(root) / 'runtime'
    os.chdir(runtime)
    verify_python_identity(runtime)
    if mode == 'child':
        # Occupied ports refuse; no fallback, reuse option, client or external connection.
        servers = []
        try:
            for port in (21843, 21870):
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                servers.append(s); s.bind(('127.0.0.1', port)); s.listen(1)
            print(json.dumps({'pid':os.getpid(), 'pgid':os.getpgrp(), 'ports':[21843,21870]}), flush=True)
            if select.select([sys.stdin], [], [], 20)[0]: sys.stdin.buffer.read(1)
        finally:
            for s in servers: s.close()
        return
    if mode != 'parent': raise RuntimeError('Bad fixture mode')
    helper = str(runtime / 'owned-process-metadata')
    results = {'schema':1, 'parent':os.getpid(), 'group':os.getpgrp(), 'uid':os.getuid(),
               'python':os.path.realpath(sys.executable), 'pythonIdentitySha256':PYTHON_IDENTITY_SHA256, 'helper':helper, 'runs':[], 'candidateStatus':'BLOCKED'}
    child = None
    def run(label, argv):
        verify_python_identity(runtime)
        marker = {'label':label, 'parent':os.getpid()}
        if label.startswith('absent-listener-'):
            if results.get('childExit') != 0 or 'childExitWitness' not in results:
                raise RuntimeError('Absent query before exact child exit')
            marker['childExitWitness'] = results['childExitWitness']
        write(runtime / ('before-' + label + '.json'), marker)
        out = runtime / (label + '.stdout'); err = runtime / (label + '.stderr')
        with open(out,'xb') as o, open(err,'xb') as e:
            proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=o, stderr=e, close_fds=True)
            deadline = time.monotonic() + 1
            timed = False
            while proc.poll() is None:
                if time.monotonic() >= deadline or out.stat().st_size > 65536 or err.stat().st_size > 65536:
                    proc.kill(); timed = True; break  # exact unreaped owned child handle only
                time.sleep(.005)
            status = proc.wait(timeout=1)
        verify_python_identity(runtime)
        row = {'label':label,'argv':argv,'pid':proc.pid,'status':status if status >= 0 else None,
               'signal':-status if status < 0 else None,'timedOut':timed,'error':None,
               'stdout':out.read_bytes()[:65537].decode('utf8','strict'),
               'stderr':err.read_bytes()[:65537].decode('utf8','strict')}
        results['runs'].append(row)
        return row
    try:
        verify_python_identity(runtime)
        write(runtime / 'before-child.json', {'parent':os.getpid()})
        child = subprocess.Popen(['/usr/bin/python3', __file__, 'child', root], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=open(runtime/'child.stderr','xb'), close_fds=True)
        results['child'] = child.pid
        verify_python_identity(runtime)
        ready = read_ready(child.stdout)
        results['childReady'] = json.loads(ready)
        if results['childReady'] != {'pid':child.pid,'pgid':os.getpgrp(),'ports':[21843,21870]}: raise RuntimeError('Child witness mismatch')
        run('parent-pid',[helper,'--pid',str(os.getpid())])
        run('child-pid',[helper,'--pid',str(child.pid)])
        run('owned-group',[helper,'--owned-group'])
        for port in (21843,21870):
            run('listener-'+str(port),['/usr/sbin/lsof','-nP','-iTCP:'+str(port),'-sTCP:LISTEN','-t'])
        run('invalid-pid',[helper,'--pid','0'])
        if child.poll() is not None: raise RuntimeError('Owned listener exited during inspection')
        child.stdin.close()
        results['childExit'] = child.wait(timeout=2)  # independent exact child-handle exit, not inferred from lsof
        verify_python_identity(runtime)
        if results['childExit'] != 0: raise RuntimeError('Listener child did not exit normally')
        results['childExitWitness'] = {'pid':child.pid, 'parent':os.getpid(), 'returnCode':0,
                                       'method':'Popen.wait', 'afterRunCount':len(results['runs'])}
        write(runtime / 'child-exited.json', results['childExitWitness'])
        for port in (21843,21870):
            run('absent-listener-'+str(port),['/usr/sbin/lsof','-nP','-iTCP:'+str(port),'-sTCP:LISTEN','-t'])
    except BaseException as e:
        results['error'] = str(e)
    finally:
        if child is not None and 'childExit' not in results:
            if not child.stdin.closed: child.stdin.close()
            try: results['childExit'] = child.wait(timeout=2)
            except subprocess.TimeoutExpired: results['error'] = 'Child cleanup timeout; supervisor STOP required'
        write(runtime / 'worker-result.json', results)
    if 'error' in results: raise RuntimeError(results['error'])

if __name__ == '__main__': main()
