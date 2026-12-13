"""Reviewed-source owned operations only; not executed on import."""
import errno
import json
import os
import pathlib
import sys


def perform(kind, target, witness, seed, lookup=None):
    # All native symbols and exact args resolved by caller BEFORE marker.
    with witness.open('x') as output:
        output.write('before-operation\n')
        output.flush()
        os.fsync(output.fileno())
    if kind == 'mach':
        code = lookup(target)
        return dict(kind=kind, phase='bootstrap_look_up', code=code), 0
    phase = 'open'
    try:
        flags = os.O_RDONLY if kind == 'read' else os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(target, flags | os.O_NOFOLLOW, 0o600)
        try:
            phase = 'read' if kind == 'read' else 'write'
            if kind == 'read':
                data = os.read(fd, len(seed) + 1)
                if data != seed:
                    raise ValueError('Owned readback mismatch')
            else:
                if os.write(fd, seed) != len(seed):
                    raise ValueError('Short owned write')
        finally:
            os.close(fd)
        return dict(kind=kind, phase=phase, outcome='success'), 0
    except OSError as error:
        return dict(kind=kind, phase=phase, outcome='oserror', errno=error.errno), 1


def main():
    gate, ident, kind, selection, label = sys.argv[1:]
    if gate != '--parent-reviewed-response-control' or len(ident) != 32 or any(c not in '0123456789abcdef' for c in ident):
        raise ValueError('Review/id required')
    if kind not in ['read', 'create', 'mach'] or not label.isalnum() or len(label) > 80:
        raise ValueError('Invalid operation')
    root = pathlib.Path('/private/tmp/sas-response-controls-' + ident)
    for directory in [root, root/'runtime', root/'runtime/witness']:
        st = directory.lstat()
        if directory.is_symlink() or not directory.is_dir() or directory.resolve() != directory or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise ValueError('Unsafe owned path')
    if os.environ['HOME'] != str(root/'runtime'):
        raise ValueError('Wrong owned HOME')
    lookup = None
    if kind == 'mach':
        services = {'absent': 'org.sas.ownedcontrol.f'+ident,
                    'agent': 'com.apple.cfprefsd.agent', 'daemon': 'com.apple.cfprefsd.daemon'}
        target = services[selection]
        import ctypes
        library = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
        port = ctypes.c_uint.in_dll(library, 'bootstrap_port')
        function = library.bootstrap_look_up
        function.argtypes = [ctypes.c_uint, ctypes.c_char_p, ctypes.POINTER(ctypes.c_uint)]
        function.restype = ctypes.c_int
        result_port = ctypes.c_uint()
        encoded = target.encode()
        lookup = lambda _: function(port.value, encoded, ctypes.byref(result_port))
    else:
        if selection not in ['allowed', 'denied']:
            raise ValueError('Unknown owned file selector')
        directory = root/('runtime' if selection == 'allowed' else 'denied')
        target = str(directory/('seed' if kind == 'read' else 'new-'+label))
    result, status = perform(kind, target, root/'runtime/witness'/label, b'OWNED RESPONSE CONTROL\n', lookup)
    print(json.dumps(result), flush=True)
    sys.exit(status)


if __name__ == '__main__':
    main()
