/**
 * Vendored Errantry Playwright extension.
 *
 * Re-exports @playwright/test's `test` and `expect` with two added fixtures
 * (`errantry`, `app`) and four custom matchers (`toolCalled`, `helpInvoked`,
 * `budgetRespected`, `toHaveRow`).
 *
 * Vendored here instead of imported from @errantry/playwright because npm
 * file: symlinks across workspace boundaries cause @playwright/test to load
 * twice (once in each tree). The fixture is small enough that vendoring is
 * lower-friction than fighting Node's ESM resolution.
 *
 * @errantry/core is still a normal devDep — no entanglement, since core
 * has no Playwright peer.
 */
import { test as baseTest, expect as baseExpect } from '@playwright/test';
import {
  CliSurface,
  HttpAppBridge,
  OpenAIProvider,
  computeMetrics,
  type AgentProvider,
  type AppBridge,
  type Scenario,
  type ScenarioResult,
  type Surface,
} from '@errantry/core';
import { CliSeedHelper } from './seed.js';

export interface ErrantryRunOptions {
  surface?: 'cli' | 'mcp';
  goal: string;
  systemPrompt?: string;
  model?: string;
  provider?: 'openai' | 'anthropic';
  maxTurns?: number;
  cwd?: string;
}

export interface ErrantryFixture {
  run(opts: ErrantryRunOptions): Promise<ScenarioResult>;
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
}

interface ErrantryFixtures {
  errantryBridgeUrl: string;
  sasApiUrl: string;
  app: AppFixture;
  errantry: ErrantryFixture;
  seed: SeedFixture;
}

export const test = baseTest.extend<ErrantryFixtures>({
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
    const helper = new CliSeedHelper(sasApiUrl);
    await use({
      executeTool: helper.executeTool.bind(helper),
    });
  },

  errantry: async ({ app }, use, testInfo) => {
    await use({
      run: async (opts) => {
        const result = await runErrantry(opts, app.bridge);
        // Attach metrics to the test for the metrics-reporter to pick up.
        // Multiple errantry.run() calls in one test get aggregated.
        const existing = testInfo.annotations.find((a) => a.type === 'errantry-metrics');
        const m = result.metrics;
        const merged = existing
          ? mergeMetrics(JSON.parse(existing.description ?? '{}'), m)
          : m;
        if (existing) {
          existing.description = JSON.stringify(merged);
        } else {
          testInfo.annotations.push({
            type: 'errantry-metrics',
            description: JSON.stringify(merged),
          });
        }
        return result;
      },
    });
  },
});

function mergeMetrics(
  a: Record<string, number>,
  b: { turns: number; toolCalls: number; helpInvocations: number; errorsEncountered: number; errorsRecovered: number; frictionScore: number; completedSubgoals: number },
): Record<string, number> {
  return {
    turns: (a.turns ?? 0) + b.turns,
    toolCalls: (a.toolCalls ?? 0) + b.toolCalls,
    helpInvocations: (a.helpInvocations ?? 0) + b.helpInvocations,
    errorsEncountered: (a.errorsEncountered ?? 0) + b.errorsEncountered,
    errorsRecovered: (a.errorsRecovered ?? 0) + b.errorsRecovered,
    completedSubgoals: (a.completedSubgoals ?? 0) + b.completedSubgoals,
    // weighted average for friction
    frictionScore:
      (a.completedSubgoals ?? 0) + b.completedSubgoals === 0
        ? 0
        : ((a.frictionScore ?? 0) * (a.completedSubgoals ?? 0) +
            b.frictionScore * b.completedSubgoals) /
          ((a.completedSubgoals ?? 0) + b.completedSubgoals),
  };
}

const DEFAULT_SYSTEM_PROMPT = [
  'You are testing a CLI tool you have never used before.',
  'A binary is on PATH and the user prompt names it.',
  'You may invoke --help, tool_search, dry-runs, or any discovery command.',
  'You have NO other documentation. Read errors carefully and recover from them.',
  'Run one bash command per tool call.',
  'When the goal is satisfied or no further action is possible, respond without calling a tool.',
].join('\n');

async function runErrantry(opts: ErrantryRunOptions, bridge: AppBridge): Promise<ScenarioResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing OPENAI_API_KEY. Errantry never reads keys from scenarios or fixtures.',
    );
  }

  const surface: Surface = new CliSurface({ cwd: opts.cwd ?? process.cwd() });
  const provider: AgentProvider = new OpenAIProvider();

  const scenario: Scenario = {
    name: 'inline-playwright-scenario',
    surface: opts.surface ?? 'cli',
    goal: opts.goal,
    agent: {
      provider: opts.provider ?? 'openai',
      model: opts.model ?? 'gpt-4o-mini',
      maxTurns: opts.maxTurns ?? 12,
      ...(opts.systemPrompt !== undefined && { system: opts.systemPrompt }),
    },
    assertions: [],
  };

  const startedAt = Date.now();
  const agentOutput = await provider.run({
    model: scenario.agent.model,
    systemPrompt: scenario.agent.system ?? DEFAULT_SYSTEM_PROMPT,
    userPrompt: scenario.goal,
    surface,
    maxTurns: scenario.agent.maxTurns,
    apiKey,
  });

  void bridge;
  return {
    scenario,
    startedAt,
    finishedAt: Date.now(),
    finishReason: agentOutput.finishReason,
    turns: agentOutput.turns,
    invocations: agentOutput.invocations,
    assertions: [],
    metrics: computeMetrics(agentOutput.invocations),
    passed: true,
  };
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

interface MatcherResult {
  pass: boolean;
  message: () => string;
  name?: string;
}

baseExpect.extend({
  toolCalled(received: ScenarioResult, args: { tool?: string; contains?: string; matches?: string }): MatcherResult {
    const matched = received.invocations.some((inv) => {
      if (args.tool && inv.call.tool !== args.tool) return false;
      const haystack = `${inv.call.tool} ${JSON.stringify(inv.call.args)}`;
      if (args.contains && !haystack.includes(args.contains)) return false;
      if (args.matches && !new RegExp(args.matches).test(haystack)) return false;
      return true;
    });
    return {
      pass: matched,
      message: () =>
        matched
          ? `expected agent NOT to make a call matching ${JSON.stringify(args)}`
          : `expected agent to make a call matching ${JSON.stringify(args)} — none of ${received.invocations.length} invocations matched`,
      name: 'toolCalled',
    };
  },

  helpInvoked(received: ScenarioResult): MatcherResult {
    const passed = received.metrics.helpInvocations > 0;
    return {
      pass: passed,
      message: () =>
        passed
          ? `expected agent NOT to invoke --help / tool_search`
          : `expected agent to invoke --help, -h, or tool_search at least once`,
      name: 'helpInvoked',
    };
  },

  budgetRespected(
    received: ScenarioResult,
    budget: { turns?: number; errors?: number; frictionScore?: number },
  ): MatcherResult {
    const m = received.metrics;
    const failures: string[] = [];
    if (typeof budget.turns === 'number' && m.turns > budget.turns) failures.push(`turns ${m.turns} > ${budget.turns}`);
    if (typeof budget.errors === 'number' && m.errorsEncountered > budget.errors)
      failures.push(`errors ${m.errorsEncountered} > ${budget.errors}`);
    if (typeof budget.frictionScore === 'number' && m.frictionScore > budget.frictionScore)
      failures.push(`friction ${m.frictionScore.toFixed(2)} > ${budget.frictionScore}`);
    const passed = failures.length === 0;
    return {
      pass: passed,
      message: () =>
        passed
          ? `expected scenario to exceed budget but it stayed within (turns=${m.turns}, errors=${m.errorsEncountered}, friction=${m.frictionScore.toFixed(2)})`
          : `budget exceeded: ${failures.join('; ')}`,
      name: 'budgetRespected',
    };
  },

  async toHaveRow(received: AppBridge, sql: string, args: unknown[] = []): Promise<MatcherResult> {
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
   * Match a substring or regex against the agent's final assistant message.
   * Used by inspect-open specs to verify the agent's natural-language answer
   * surfaces the correct value ("4 tracks", "verdict: healthy", etc.)
   * regardless of how it phrased the wrap-up.
   *
   * Scans every assistant turn (not just the last) because some agents
   * emit the answer in an early turn and then call a no-op tool to close
   * the loop. The pattern only needs to hit once.
   */
  textAnswerContains(
    received: ScenarioResult,
    pattern: string | RegExp,
  ): MatcherResult {
    const assistantText = received.turns
      .filter((t) => t.role === 'assistant')
      .map((t) => t.content ?? '')
      .join('\n');
    const re = typeof pattern === 'string' ? new RegExp(pattern, 'i') : pattern;
    const matched = re.test(assistantText);
    return {
      pass: matched,
      message: () =>
        matched
          ? `expected agent's answer NOT to match ${re}`
          : `expected agent's answer to match ${re} — got:\n${assistantText.slice(0, 500)}`,
      name: 'textAnswerContains',
    };
  },
});

export const expect = baseExpect;
