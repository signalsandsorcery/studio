"""Disposable owned descendant. No imports of app, preferences, sockets or user data."""
import json
import os
import pathlib
import sys
import time

ident = sys.argv[1]
if len(ident) != 32 or any(c not in '0123456789abcdef' for c in ident):
    raise ValueError('Invalid fixture id')
root = pathlib.Path('/private/tmp/sas-electron-fixture-' + ident + '/runtime')
if pathlib.Path(os.environ['HOME']) != root / 'home':
    raise ValueError('Wrong owned HOME')
marker = root / 'witness/child.json'
with marker.open('x') as output:
    json.dump(dict(id=ident, pid=os.getpid(), pgid=os.getpgrp(), sid=os.getsid(0)), output)
    output.flush()
    os.fsync(output.fileno())
time.sleep(60)  # bounded self-expiry; STOP should reap it first
