import { spawn } from 'child_process';

/** Another program that has `file` open and lets nobody delete or replace it (`None`: nor read it), until `letGo`. */
export async function heldByAnotherProgram(file: string, share: 'ReadWrite' | 'None' = 'ReadWrite'): Promise<{ letGo: () => Promise<void> }> {
  const script = "$f=[IO.File]::Open($env:HELD,'Open','Read',$env:SHARE); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()";
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', script], { env: { ...process.env, HELD: file, SHARE: share }, stdio: ['pipe', 'pipe', 'inherit'] });
  const ended = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
  await Promise.race([new Promise((resolve) => holder.stdout.once('data', resolve)), ended.then(() => { throw new Error('the holder ended before it held the file'); })]);
  return { letGo: async () => { if (holder.stdin.writable) holder.stdin.end('\n'); await ended; } };
}
