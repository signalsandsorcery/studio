/**
 * Playwright fixtures for the Errantry-PI suite.
 *
 * Mirrors errantry-tests/helpers/playwright-ext.ts but routes runs through
 * the chat-plugin's PI agent instead of the `sas` CLI. There is no outer
 * test LLM — `pi.run({ message })` POSTs the user-facing message to the
 * bridge's /errantry/chat endpoint, which dispatches to
 * ChatPanelPlugin.chat() → AgentLoop (Gemini) → ToolRegistry. We then
 * inspect the returned event stream + iteration count for friction signal.
 *
 * Why two fixtures (`app`, `pi`) instead of one:
 *   - `app` mirrors the CLI suite — it owns fixture binding, DB queries,
 *     and reset between tests. Reused via HttpAppBridge from @errantry/core.
 *   - `pi` is the new in-process driver. It returns a typed `PiResult` with
 *     the full event stream (`events`) and pre-computed metrics
 *     (`metrics`). Per-test metrics are attached as an `errantry-pi-metrics`
 *     annotation for the metrics reporter to aggregate into baselines.
 *
 * `seed` (also a fixture) is the LLM-less setup channel — a thin wrapper
 * over the S&S HTTP API server's /api/v1/execute. Use it in `beforeEach`
 * to set up scene/track state so the agent only spends tokens on the
 * actual assertion-phase prompt.
 */
import { test as baseTest, expect as baseExpect } from '@playwright/test';
import { HttpAppBridge, type AppBridge } from '@errantry/core';
import { SeedHelper } from './seed.js';
import { computePiMetrics, mergePiMetrics, type PiMetrics } from './metrics.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PiRunOptions {
  /** Natural-language instruction sent to the chat-plugin. */
  message: string;
  /**
   * Optional hard timeout per call, ms. Default 300_000.
   *
   * Raised from the ChatSurface-matching 120_000 because gemini-2.5-pro
   * composite chains (compose_scene → add_instrument×N → render) routinely
   * run 90-180s, and the gateway now retries 503/UNAVAILABLE up to 3× with
   * 2s/5s/10s backoff. A 120s ceiling clipped successful runs.
   */
  timeoutMs?: number;
}

export interface PiResult {
  /** Final assistant text from AgentLoopResult. */
  text: string;
  /** Full AgentLoopEvent stream returned by the bridge. */
  events: unknown[];
  /** AgentLoop iteration count. */
  iterations: number;
  /** True when AgentLoop bailed at its maxIterations cap. */
  iterationLimitHit: boolean;
  /** Pre-computed friction metrics derived from `events` + `iterations`. */
  metrics: PiMetrics;
  /** Wall-clock duration of the bridge call, ms. */
  durationMs: number;
}

export interface PiFixture {
  run(opts: PiRunOptions): Promise<PiResult>;
}

export interface AppFixture {
  bridge: AppBridge;
  db: AppBridge;
  projectId: string | null;
  bindFixture(name: string): Promise<void>;
  applyConfig(config: Record<string, unknown>): Promise<void>;
  reset(): Promise<void>;
}

export interface SeedFixture {
  executeTool<T = unknown>(action: string, params?: Record<string, unknown>): Promise<T>;
  listActions(scope?: string): Promise<{ name: string }[]>;
}

interface PiFixtures {
  errantryBridgeUrl: string;
  sasApiUrl: string;
  app: AppFixture;
  pi: PiFixture;
  seed: SeedFixture;
}

// ---------------------------------------------------------------------------
// Fixture wiring
// ---------------------------------------------------------------------------

export const test = baseTest.extend<PiFixtures>({
  errantryBridgeUrl: ['http://127.0.0.1:7656', { option: true }],
  sasApiUrl: ['http://127.0.0.1:7655', { option: true }],

  app: async ({ errantryBridgeUrl }, use) => {
    const bridge = new HttpAppBridge(errantryBridgeUrl);
    await waitForBridge(bridge, errantryBridgeUrl);
    const fixture: AppFixture = {
      bridge,
      db: bridge,
      projectId: null,
      bindFixture: async (name: string) => {
        const result = await bridge.mountFixture(name);
        fixture.projectId = result.projectId;
      },
      applyConfig: async (config: Record<string, unknown>) => {
        await bridge.applyConfig(config);
      },
      reset: async () => {
        await bridge.reset();
        fixture.projectId = null;
      },
    };
    await use(fixture);
    await fixture.reset().catch(() => undefined);
  },

  seed: async ({ sasApiUrl }, use) => {
    const helper = new SeedHelper(sasApiUrl);
    await use({
      executeTool: helper.executeTool.bind(helper),
      listActions: helper.listActions.bind(helper),
    });
  },

  pi: async ({ errantryBridgeUrl, app }, use, testInfo) => {
    // app fixture is depended on so that `await pi.run()` after a
    // `beforeEach` binding lands on a fresh project — same dependency
    // pattern the CLI suite uses for `errantry`.
    void app;
    await use({
      run: async (opts) => {
        const result = await runPi(opts, errantryBridgeUrl);
        const existing = testInfo.annotations.find((a) => a.type === 'errantry-pi-metrics');
        const merged = existing
          ? mergePiMetrics(safeParseMetrics(existing.description), result.metrics)
          : result.metrics;
        if (existing) {
          existing.description = JSON.stringify(merged);
        } else {
          testInfo.annotations.push({
            type: 'errantry-pi-metrics',
            description: JSON.stringify(merged),
          });
        }
        return result;
      },
    });
  },
});

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

interface ChatBridgeResponse {
  text?: string;
  events?: unknown[];
  iterations?: number;
  iterationLimitHit?: boolean;
}

async function runPi(opts: PiRunOptions, bridgeUrl: string): Promise<PiResult> {
  const url = `${bridgeUrl.replace(/\/+$/, '')}/errantry/chat`;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: opts.message }),
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;

    if (!res.ok) {
      const body = await safeText(res);
      throw new Error(`[pi] /errantry/chat → HTTP ${res.status}: ${body}`);
    }
    const data = (await res.json()) as ChatBridgeResponse;
    const text = typeof data.text === 'string' ? data.text : '';
    const events = Array.isArray(data.events) ? data.events : [];
    const iterations = typeof data.iterations === 'number' ? data.iterations : 0;
    const iterationLimitHit = data.iterationLimitHit === true;
    const metrics = computePiMetrics(events, iterations);
    return { text, events, iterations, iterationLimitHit, metrics, durationMs };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`[pi] /errantry/chat timed out after ${timeoutMs}ms (waited ${durationMs}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForBridge(bridge: HttpAppBridge, url: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const health = await bridge.health();
      if (health.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Errantry bridge unreachable at ${url}. Boot S&S with ERRANTRY_TEST=1 first. ` +
      `Last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

function safeParseMetrics(s: string | undefined): PiMetrics {
  if (!s) {
    return {
      iterations: 0,
      toolCalls: 0,
      clarificationsRequested: 0,
      errorsEncountered: 0,
      errorsRecovered: 0,
      completedSubgoals: 0,
      frictionScore: 0,
    };
  }
  try {
    return JSON.parse(s) as PiMetrics;
  } catch {
    return {
      iterations: 0,
      toolCalls: 0,
      clarificationsRequested: 0,
      errorsEncountered: 0,
      errorsRecovered: 0,
      completedSubgoals: 0,
      frictionScore: 0,
    };
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '<no body>';
  }
}

// ---------------------------------------------------------------------------
// Custom matchers
// ---------------------------------------------------------------------------

interface MatcherResult {
  pass: boolean;
  message: () => string;
  name?: string;
}

/**
 * Match a tool call in the chat-plugin's event stream.
 *
 *   toolCalled({ tool: 'scene_create' })
 *   toolCalled({ contains: 'mute' })           // substring match on tool name + args
 *   toolCalled({ matches: '(mute|volume)' })   // regex match on tool name + args
 *
 * Operates against `tool_call_start` events, which carry both `toolName` and
 * `toolArgs`. We stringify args into the haystack so callers can match on
 * either dimension without juggling multiple matchers.
 */
baseExpect.extend({
  toolCalled(
    received: PiResult,
    args: { tool?: string; contains?: string; matches?: string },
  ): MatcherResult {
    const starts = (received.events ?? []).filter(
      (e): e is { type: 'tool_call_start'; toolName?: string; toolArgs?: unknown } =>
        typeof e === 'object' && e !== null && (e as { type?: string }).type === 'tool_call_start',
    );
    const matched = starts.some((inv) => {
      if (args.tool && inv.toolName !== args.tool) return false;
      const haystack = `${inv.toolName ?? ''} ${JSON.stringify(inv.toolArgs ?? {})}`;
      if (args.contains && !haystack.includes(args.contains)) return false;
      if (args.matches && !new RegExp(args.matches).test(haystack)) return false;
      return true;
    });
    return {
      pass: matched,
      message: () =>
        matched
          ? `expected agent NOT to make a call matching ${JSON.stringify(args)}`
          : `expected agent to make a call matching ${JSON.stringify(args)} — ` +
            `none of ${starts.length} tool_call_start events matched`,
      name: 'toolCalled',
    };
  },

  /**
   * PI's analog of the CLI's `helpInvoked()` matcher. PI has no `--help`
   * surface; its escape hatch when stuck is the `ask_user` tool (the
   * synthetic tool registered in panel-tools.ts and dispatched through
   * the awaitClarification IPC). A non-zero clarification count means the
   * agent surfaced an "I'm stuck" signal.
   */
  clarificationRequested(received: PiResult): MatcherResult {
    const passed = received.metrics.clarificationsRequested > 0;
    return {
      pass: passed,
      message: () =>
        passed
          ? `expected agent NOT to request clarification`
          : `expected agent to request clarification (call ask_user) at least once`,
      name: 'clarificationRequested',
    };
  },

  budgetRespected(
    received: PiResult,
    budget: { iterations?: number; errors?: number; frictionScore?: number },
  ): MatcherResult {
    const m = received.metrics;
    const failures: string[] = [];
    if (typeof budget.iterations === 'number' && m.iterations > budget.iterations) {
      failures.push(`iterations ${m.iterations} > ${budget.iterations}`);
    }
    if (typeof budget.errors === 'number' && m.errorsEncountered > budget.errors) {
      failures.push(`errors ${m.errorsEncountered} > ${budget.errors}`);
    }
    if (typeof budget.frictionScore === 'number' && m.frictionScore > budget.frictionScore) {
      failures.push(`friction ${m.frictionScore.toFixed(2)} > ${budget.frictionScore}`);
    }
    const passed = failures.length === 0;
    return {
      pass: passed,
      message: () =>
        passed
          ? `expected scenario to exceed budget but it stayed within ` +
            `(iterations=${m.iterations}, errors=${m.errorsEncountered}, friction=${m.frictionScore.toFixed(2)})`
          : `budget exceeded: ${failures.join('; ')}`,
      name: 'budgetRespected',
    };
  },

  async toHaveRow(
    received: AppBridge,
    sql: string,
    args: unknown[] = [],
  ): Promise<MatcherResult> {
    const { rows } = await received.dbQuery(sql, args);
    return {
      pass: rows.length > 0,
      message: () =>
        rows.length > 0
          ? `expected SQL to return zero rows but got ${rows.length}: ${sql}`
          : `expected SQL to return at least one row, got 0: ${sql}`,
      name: 'toHaveRow',
    };
  },

  async toHaveRowCount(
    received: AppBridge,
    sql: string,
    expected: number,
    args: unknown[] = [],
  ): Promise<MatcherResult> {
    const { rows } = await received.dbQuery(sql, args);
    return {
      pass: rows.length === expected,
      message: () =>
        rows.length === expected
          ? `expected row count to differ from ${expected} (got ${rows.length})`
          : `expected ${expected} rows, got ${rows.length}: ${sql}`,
      name: 'toHaveRowCount',
    };
  },

  /**
   * PI mirror of the CLI's `textAnswerContains`. Matches against the chat
   * plugin's final assistant text (the `text` field on PiResult). Used by
   * inspect-open specs to verify the agent's reply contains the right
   * numeric / string answer regardless of phrasing.
   */
  textAnswerContains(received: PiResult, pattern: string | RegExp): MatcherResult {
    const re = typeof pattern === 'string' ? new RegExp(pattern, 'i') : pattern;
    const matched = re.test(received.text);
    return {
      pass: matched,
      message: () =>
        matched
          ? `expected agent's answer NOT to match ${re}`
          : `expected agent's answer to match ${re} — got:\n${received.text.slice(0, 500)}`,
      name: 'textAnswerContains',
    };
  },
});

export const expect = baseExpect;
