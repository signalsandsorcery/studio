/**
 * S-175 guard: the app never kills processes by NAME or command-line PATTERN — `pkill`, `killall`,
 * `taskkill /IM`, or `ps aux | grep …` followed by kills. Those took other S&S instances' engines,
 * test binaries and scripts (quit: `pkill -f sas-audio-engine`), other instances' MCP servers
 * (`pkill -f "sas-app.*mcp-server"`) and unrelated processes (`pkill -f "smart-broker"`). Kills go
 * by PID: our own engine tree (services/engine-process-cleanup), the MCP lock-file PID, the
 * startup orphan cleanup (AudioEngineManager.killProcessOnPort — our port, a name check, then
 * that PID; not a pattern kill, so not matched here).
 *
 * Exceptions (file → why): none.
 */
import * as fs from 'fs';
import * as path from 'path';

const MAIN = path.join(__dirname, '..');
const BANNED = /\bpkill\b|\bkillall\b|taskkill[^\n]*\/IM\b|ps\s+aux[^\n]*\|\s*grep/;
const EXCEPTIONS: Record<string, string> = {};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules') out.push(...sources(full));
    } else if (/\.(ts|tsx|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('S-175: no kill by name or pattern under src/main', () => {
  it('no pkill / killall / taskkill /IM / ps aux | grep in code (comments aside)', () => {
    const hits: string[] = [];
    for (const file of sources(MAIN)) {
      const rel = path.relative(MAIN, file);
      if (EXCEPTIONS[rel]) continue;
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
          if (BANNED.test(code)) hits.push(`${rel}:${i + 1}: ${code}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it('the guard itself catches the old forms', () => {
    for (const old of [
      "execSync('pkill -f sas-audio-engine 2>/dev/null || true')",
      "execSync('taskkill /IM sas-audio-engine.exe /F /T')",
      'execSync(`ps aux | grep -E "(start-server.js|mcp-server)" | grep -v grep || true`)',
      "execSync('killall sas-audio-engine')",
    ]) {
      expect(BANNED.test(old)).toBe(true);
    }
    expect(BANNED.test('execSync(`taskkill /PID ${pid} /T /F`)')).toBe(false);
  });
});
