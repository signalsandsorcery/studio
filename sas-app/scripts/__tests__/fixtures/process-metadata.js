const fs = require('fs');
const path = require('path');
const c = require('../../rust-release-contract');
const helper = require('../../process-metadata-artifact');
function write(file, value) { fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)); }
function inputs(app) {
  for (const name of helper.INPUTS) write(path.join(app, name), fs.readFileSync(path.resolve(__dirname, '../../..', name)));
  fs.mkdirSync(path.join(app, 'build'), { recursive: true });
}
function binary() { const b=Buffer.alloc(256);b.writeUInt32LE(0xfeedfacf);b.writeUInt32LE(0x0100000c,4);b.writeUInt32LE(2,12);return b; }
function stage(app, resources, packaged=false) {
  const dir=path.join(resources,'release-smoke/arm64');const bytes=binary();
  write(path.join(dir,helper.NAME),bytes);fs.chmodSync(path.join(dir,helper.NAME),0o755);
  write(path.join(dir,'staged-from.json'),{schema:1,complete:true,protocol:1,arch:'arm64',deploymentTarget:helper.TARGET,inputs:helper.inputs(app),appSourceSha256:c.sourceHash(app),compiler:'/mock/clang',compilerVersion:'mockclang',sdkPath:'/mock/sdk',sdkVersion:'26.0',sdkBuild:'mockSDK',args:helper.compileArgs(app,'/mock/sdk','/mock/output'),unsignedSha256:c.sha256(bytes)});
  if(packaged)write(path.join(dir,'packaged-helper.json'),{schema:1,protocol:1,stageReceiptSha256:c.sha256(c.regular(path.join(dir,'staged-from.json'))),unsignedSha256:c.sha256(bytes),sha256:c.sha256(bytes)});
  return helper.validate(app,resources,packaged);
}
module.exports={write,inputs,binary,stage};
