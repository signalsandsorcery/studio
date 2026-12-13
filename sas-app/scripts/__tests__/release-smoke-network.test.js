'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// Exercise the Python function with a fake socket. No supervisor, child helper, bind,
// connect, listener, sandbox-exec or external service is invoked by these tests.
for (const phase of ['connect', 'send', 'recv', 'success']) {
  for (const code of [1, 13]) { // EPERM / EACCES on Darwin and POSIX
    test(`mock socket ${phase} errno=${code}: only connect denial may pass negative`, () => {
      const source = String.raw`
import contextlib, importlib.util, io, json, sys
spec=importlib.util.spec_from_file_location('owned_fixture',sys.argv[1])
f=importlib.util.module_from_spec(spec);spec.loader.exec_module(f)
phase=sys.argv[2];code=int(sys.argv[3]);calls=[]
class FakeSocket:
    def __enter__(self): return self
    def __exit__(self,*args): return False
    def connect(self,endpoint):
        calls.append('connect')
        if phase=='connect': raise OSError(code,'mock denial')
    def sendall(self,data):
        calls.append('send')
        if phase=='send': raise OSError(code,'mock denial after connect')
    def recv(self,count):
        calls.append('recv')
        if phase=='recv': raise OSError(code,'mock denial after connect')
        return b'owned-token'
f.new_socket=lambda *_:FakeSocket()
buf=io.StringIO()
with contextlib.redirect_stdout(buf): status=f.client('127.0.0.1',21844,'owned-token')
negative=f.result('mock',[],status,buf.getvalue(),'',13,'connect')
print(json.dumps({'status':status,'message':json.loads(buf.getvalue()),'negativePassed':negative['passed'],'calls':calls}))
`;
      const data = JSON.parse(execFileSync('/usr/bin/python3', ['-c', source, path.join(__dirname, '../release-smoke-network-fixture.py'), phase, String(code)], {
        encoding: 'utf8', timeout: 10000,
        env: { PATH: '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' },
      }));
      if (phase === 'connect') {
        assert.equal(data.status, 13); assert.equal(data.negativePassed, true);
        assert.deepEqual(data.calls, ['connect']); assert.equal(data.message.phase, 'connect');
      } else if (phase === 'success') {
        assert.equal(data.status, 0); assert.equal(data.negativePassed, false);
      } else {
        assert.equal(data.status, 1); assert.equal(data.negativePassed, false);
        assert.equal(data.message.denied, false); assert.equal(data.message.connected, true);
        assert.equal(data.message.phase, 'post-connect-io');
        assert.deepEqual(data.calls, phase === 'send' ? ['connect', 'send'] : ['connect', 'send', 'recv']);
      }
    });
  }
}
