/**
 * Custom Playwright reporter for the Errantry-PI suite.
 *
 * Captures per-test `errantry-pi-metrics` annotations (attached by the `pi`
 * fixture in helpers/playwright-ext.ts) and writes them to baseline JSON.
 *
 *   errantry-tests-pi/baselines/<timestamp>.json   — full snapshot
 *   errantry-tests-pi/baselines/latest.json        — copy of the same
 *
 * Schema mirrors errantry-tests/baselines/*.json with two field renames:
 *   - `turns` → `iterations`         (PI's AgentLoop iteration count)
 *   - `helpInvocations` → `clarificationsRequested`  (PI has no `--help`)
 *
 * Use `node errantry-tests-pi/scripts/diff-baselines.mjs A.json B.json` to
 * compare runs.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  iterations: number;
  toolCalls: number;
  clarificationsRequested: number;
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
    iterations: number;
    toolCalls: number;
    clarificationsRequested: number;
    errorsEncountered: number;
    errorsRecovered: number;
    avgFriction: number;
  };
  tests: TestMetrics[];
}

class MetricsReporter implements Reporter {
  private results: TestMetrics[] = [];
  private outputDir = join(process.cwd(), 'errantry-tests-pi', 'baselines');

  onBegin(_config: FullConfig, _suite: Suite): void {
    // No-op — we emit at end.
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const ann = result.annotations.find((a) => a.type === 'errantry-pi-metrics');
    const metrics = ann?.description ? safeParse(ann.description) : null;

    this.results.push({
      test: test.title,
      spec: test.location.file.split('/').pop() ?? '?',
      status: result.status,
      durationMs: result.duration,
      iterations: metrics?.iterations ?? 0,
      toolCalls: metrics?.toolCalls ?? 0,
      clarificationsRequested: metrics?.clarificationsRequested ?? 0,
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

    const measured = this.results.filter(
      (r) => r.completedSubgoals > 0 || r.iterations > 0,
    );
    const aggregate = {
      iterations: sum(measured.map((r) => r.iterations)),
      toolCalls: sum(measured.map((r) => r.toolCalls)),
      clarificationsRequested: sum(measured.map((r) => r.clarificationsRequested)),
      errorsEncountered: sum(measured.map((r) => r.errorsEncountered)),
      errorsRecovered: sum(measured.map((r) => r.errorsRecovered)),
      avgFriction:
        measured.length === 0
          ? 0
          : sum(measured.map((r) => r.frictionScore)) / measured.length,
    };

    // Structural validity: how many tests actually reached the agent
    // (recorded >= 1 iteration)? A full run where most tests never got an
    // iteration is an infra failure (dead LLM leg), not a friction
    // measurement — see baseline-validity.ts for the 2026-07-03 incident.
    const measuredCount = this.results.filter((r) => r.iterations > 0).length;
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
    // Full runs are ~113 tests; the floor just has to separate the two.
    if (baseline.totalTests < FULL_RUN_FLOOR) {
      process.stdout.write(
        `[errantry-pi-metrics] partial run (${baseline.totalTests} tests < ${FULL_RUN_FLOOR}) — latest.json NOT updated\n`,
      );
    } else if (!validity.valid) {
      process.stdout.write(
        `\n[errantry-pi-metrics] ❌ INVALID RUN — latest.json NOT updated.\n` +
          `[errantry-pi-metrics] ${validity.reason}\n` +
          `[errantry-pi-metrics] Verify the boot (ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev),\n` +
          `[errantry-pi-metrics] Clerk login state, and the preflight probe, then re-run.\n`,
      );
    } else {
      writeFileSync(latest, json);
    }

    process.stdout.write(
      `\n[errantry-pi-metrics] wrote baseline: ${stamped}\n` +
        `[errantry-pi-metrics] aggregate friction: ${aggregate.avgFriction.toFixed(2)} ` +
        `(${aggregate.iterations} iterations, ${aggregate.errorsEncountered} errors, ` +
        `${aggregate.errorsRecovered} recovered, ` +
        `${aggregate.clarificationsRequested} clarifications)\n`,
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

export default MetricsReporter;
