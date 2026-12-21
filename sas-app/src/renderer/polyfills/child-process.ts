// Browser-mode stub for node:child_process (unreachable in browser runtime)
export function spawn(): never {
  throw new Error('child_process.spawn is not available in browser mode');
}
export function execFile(): never {
  throw new Error('child_process.execFile is not available in browser mode');
}
export function exec(): never {
  throw new Error('child_process.exec is not available in browser mode');
}
export default { spawn, execFile, exec };
