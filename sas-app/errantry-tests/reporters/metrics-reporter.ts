/**
 * Custom Playwright reporter that captures Errantry metrics annotations
 * and writes them to a baseline JSON file.
 *
 * Each test attaches a single `errantry-metrics` annotation via the
 * playwright-ext helper. After the suite finishes, this reporter writes:
 *
 *   errantry-tests/baselines/<timestamp>.json   — full snapshot
 *   errantry-tests/baselines/latest.json        — copy of the same
 *
 * Use `node errantry-tests/scripts/diff-baselines.mjs A.json B.json` to
 * compare runs.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  Reporter,
  TestCase,
  TestResult,
  FullConfig,
  Suite,
} from '@playwright/test/reporter';
import { assessRunValidity, FULL_RUN_FLOOR } from './baseline-validity';

interface TestMetrics {
  test: string;
  spec: string;
  status: TestResult['status'];
  durationMs: number;
  turns: number;
  toolCalls: number;
  helpInvocations: number;
  errorsEncountered: number;
  errorsRecovered: number;
  frictionScore: number;
  completedSubgoals: number;
}

interface Baseline {
  generatedAt: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  /** Present (false) only when the run failed structural validity — the
   *  agent leg was dead for most tests. Invalid runs never become
   *  latest.json; the stamped file carries the verdict on its face so a
   *  forensic read weeks later doesn't mistake it for a friction signal. */
  valid?: boolean;
  invalidReason?: string;
  aggregate: {
    turns: number;
    toolCalls: number;
    helpInvocations: number;
    errorsEncountered: number;
    errorsRecovered: number;
    avgFriction: number;
  };
  tests: TestMetrics[];
}

class MetricsReporter implements Reporter {
  private results: TestMetrics[] = [];
  private outputDir = join(process.cwd(), 'errantry-tests', 'baselines');

  onBegin(_config: FullConfig, _suite: Suite): void {
    // No-op — we emit at end.
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const ann = result.annotations.find((a) => a.type === 'errantry-metrics');
    const metrics = ann?.description ? safeParse(ann.description) : null;

    this.results.push({
      test: test.title,
      spec: test.location.file.split('/').pop() ?? '?',
      status: result.status,
      durationMs: result.duration,
      turns: metrics?.turns ?? 0,
      toolCalls: metrics?.toolCalls ?? 0,
      helpInvocations: metrics?.helpInvocations ?? 0,
      errorsEncountered: metrics?.errorsEncountered ?? 0,
      errorsRecovered: metrics?.errorsRecovered ?? 0,
      frictionScore: metrics?.frictionScore ?? 0,
      completedSubgoals: metrics?.completedSubgoals ?? 0,
    });
  }

  async onEnd(): Promise<void> {
    if (this.results.length === 0) return;

    const passed = this.results.filter((r) => r.status === 'passed').length;
    const failed = this.results.filter((r) => r.status === 'failed').length;
    const skipped = this.results.filter((r) => r.status === 'skipped').length;

    const measured = this.results.filter((r) => r.completedSubgoals > 0 || r.turns > 0);
    const aggregate = {
      turns: sum(measured.map((r) => r.turns)),
      toolCalls: sum(measured.map((r) => r.toolCalls)),
      helpInvocations: sum(measured.map((r) => r.helpInvocations)),
      errorsEncountered: sum(measured.map((r) => r.errorsEncountered)),
      errorsRecovered: sum(measured.map((r) => r.errorsRecovered)),
      avgFriction:
        measured.length === 0 ? 0 : sum(measured.map((r) => r.frictionScore)) / measured.length,
    };

    // Structural validity: how many tests actually reached the agent
    // (recorded >= 1 turn)? A full run where most tests never got a turn is
    // an infra failure (dead probe-LLM leg / sas binary missing), not a
    // friction measurement — see baseline-validity.ts.
    const measuredCount = this.results.filter((r) => r.turns > 0).length;
    const validity = assessRunValidity({
      totalTests: this.results.length,
      measuredCount,
    });

    const baseline: Baseline = {
      generatedAt: new Date().toISOString(),
      totalTests: this.results.length,
      passed,
      failed,
      skipped,
      ...(validity.valid ? {} : { valid: false, invalidReason: validity.reason }),
      aggregate,
      tests: this.results.sort((a, b) => a.test.localeCompare(b.test)),
    };

    mkdirSync(this.outputDir, { recursive: true });
    const stamped = join(this.outputDir, `${baseline.generatedAt.replace(/[:.]/g, '-')}.json`);
    const latest = join(this.outputDir, 'latest.json');
    const json = JSON.stringify(baseline, null, 2) + '\n';
    writeFileSync(stamped, json);
    // Only a FULL run may become latest.json — the before/after diff workflow
    // (`cp latest.json before.json`) depends on latest being a complete
    // baseline, and a wiring-smoke run (5 tests) used to clobber it silently.
    // Full runs are ~112 tests; the floor just has to separate the two.
    if (baseline.totalTests < FULL_RUN_FLOOR) {
      process.stdout.write(
        `[errantry-metrics] partial run (${baseline.totalTests} tests < ${FULL_RUN_FLOOR}) — latest.json NOT updated\n`,
      );
    } else if (!validity.valid) {
      process.stdout.write(
        `\n[errantry-metrics] ❌ INVALID RUN — latest.json NOT updated.\n` +
          `[errantry-metrics] ${validity.reason}\n` +
          `[errantry-metrics] Verify the boot (ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev),\n` +
          `[errantry-metrics] OPENAI_API_KEY, and \`sas\` on PATH, then re-run.\n`,
      );
    } else {
      writeFileSync(latest, json);
    }

    process.stdout.write(
      `\n[errantry-metrics] wrote baseline: ${stamped}\n` +
        `[errantry-metrics] aggregate friction: ${aggregate.avgFriction.toFixed(2)} ` +
        `(${aggregate.turns} turns, ${aggregate.errorsEncountered} errors, ${aggregate.errorsRecovered} recovered)\n`,
    );
  }
}

function safeParse(s: string): Record<string, number> | null {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function sum(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}

void dirname; // imported but kept for reference; reporter doesn't currently use it.

export default MetricsReporter;
