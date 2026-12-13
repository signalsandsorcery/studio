/**
 * `goal_briefing` (S-388): the blank-slate eliminator. A resumed goal starts from this text, not from
 * a chat transcript (README appendix E). PURE: the same snapshot always renders the same bytes —
 * no clock, no randomness, no Map/Set iteration order (the store hands rows in seq / rank order and
 * opaque JSON is printed canonically).
 *
 * Sections (in order): header · brief verbatim · outcome (one line per clause) · last verdict
 * (failing / unknown clauses) · last decisions · blockers · memories · since last run · park note ·
 * pointers. Each section is held to a byte budget (`BRIEFING_BUDGETS`), so the whole briefing fits
 * a fixed context allowance however large the ledger grows.
 */

import { createHash } from 'crypto';
import type { GoalEventRecord, GoalHead, GoalScopeClaim, Memory } from '../../../shared/types/goal-ledger.types';
import { canonicalJson, isRecord } from './canonical-json';
import { headBlockers, headOutcome, headPinnedCheckpoints } from './goal-reducer';

/**
 * Byte budgets per section (UTF-8, heading included) and count limits. These are STRUCTURAL limits
 * (a context allowance of ~6 KB per turn, README appendix E), not musical taste: the section budgets
 * plus the blank lines between the ten sections must stay within `total` (a guard test checks it).
 * `line` caps any single list line so one huge clause or statement cannot eat its section.
 */
export const BRIEFING_BUDGETS = {
  total: 6144,
  header: 360,
  brief: 1000,
  outcome: 800,
  verdict: 600,
  decisions: 800,
  blockers: 300,
  memories: 1000,
  sinceLastRun: 520,
  parkNote: 400,
  pointers: 340,
  line: 240,
  limits: {
    decisions: 8,
    memories: 10,
    conflicts: 3,
    sinceEvents: 12,
    children: 5,
  },
} as const;

/** The section keys, in render order. */
export const BRIEFING_SECTIONS = [
  'header',
  'brief',
  'outcome',
  'verdict',
  'decisions',
  'blockers',
  'memories',
  'sinceLastRun',
  'parkNote',
  'pointers',
] as const;

/** The separator between sections. */
const SECTION_SEPARATOR = '\n\n';

/** Event kinds that end a working span: "since last run" counts from the latest of them. */
export const RUN_BOUNDARY_KINDS: readonly string[] = ['run.ended', 'run.aborted', 'goal.parked'];

/** Verdict clause statuses the briefing lists: S-389's `unsatisfied` / `unknown` (and a generic `failed`). */
const VERDICT_ATTENTION_STATUSES: readonly string[] = ['unsatisfied', 'failed', 'unknown'];

export interface BriefingSnapshot {
  head: GoalHead;
  openClaims: readonly GoalScopeClaim[];
  /** S-392: achieved goals still (shared-)holding one of this goal's scopes — "recently achieved by …". */
  recentlyAchieved?: ReadonlyArray<{ scopeKind: string; scopeId: string; goalId: string; title: string }>;
  /** The latest verdict.recorded event, or null. */
  lastVerdict: GoalEventRecord | null;
  /** The latest decisions, OLDEST first (at most limits.decisions). */
  decisions: readonly GoalEventRecord[];
  decisionTotal: number;
  /** Ranked memories (this goal's + the project's); the briefing shows the first limits.memories. */
  memories: readonly Memory[];
  conflicts: ReadonlyArray<{ loser: Memory; winner: Memory }>;
  /** The run-boundary event "since last run" counts from, or null (count from creation). */
  boundary: GoalEventRecord | null;
  /** Events after the boundary, OLDEST first. */
  sinceEvents: readonly GoalEventRecord[];
  sinceTotal: number;
  /** Is S-387's intent log (session_intents) present in this DB? S-731: on a core song, is its own log durable? */
  intentLogAvailable: boolean;
  /** S-731: the intent log is the core song's own (in the song package), not the DB's. */
  intentLogInSong?: boolean;
  parent: GoalHead | null;
  children: readonly GoalHead[];
}

// ── byte helpers ───────────────────────────────────────────────────────────

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Cut `text` to at most `maxBytes` UTF-8 bytes on a code point boundary, ending with `…` if cut. */
export function truncateBytes(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const ellipsis = '…';
  const room = maxBytes - utf8Bytes(ellipsis);
  if (room <= 0) return '';
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = utf8Bytes(ch);
    if (used + n > room) break;
    out += ch;
    used += n;
  }
  return out + ellipsis;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A list line, collapsed to one line and capped at `BRIEFING_BUDGETS.line`. */
function line(text: string): string {
  return truncateBytes(oneLine(text), BRIEFING_BUDGETS.line);
}

/**
 * `## heading` + lines, within `budget` bytes. Lines that do not fit are dropped from the end and
 * replaced by one `… +N more` line (which is itself budgeted).
 */
function fitSection(heading: string, lines: readonly string[], budget: number): string {
  const head = truncateBytes(heading, budget);
  let text = head;
  for (let i = 0; i < lines.length; i++) {
    const candidate = `${text}\n${lines[i]}`;
    const remaining = lines.length - i - 1;
    const tail = remaining > 0 ? `\n… +${remaining} more` : '';
    if (utf8Bytes(candidate + tail) <= budget) {
      text = candidate;
      continue;
    }
    const more = `\n… +${lines.length - i} more`;
    return utf8Bytes(text + more) <= budget ? text + more : text;
  }
  return text;
}

function shortJson(value: unknown): string {
  return canonicalJson(value);
}

function strField(value: unknown, key: string): string | null {
  return isRecord(value) && typeof value[key] === 'string' ? (value[key] as string) : null;
}

// ── sections ───────────────────────────────────────────────────────────────

function headerSection(s: BriefingSnapshot): string {
  const h = s.head;
  const claims = s.openClaims.map((c: GoalScopeClaim): string => `${c.scopeKind}:${c.scopeId}(${c.mode})`);
  const lines = [
    line(`id ${h.id} · status ${h.status}${h.statusReason ? ` (${h.statusReason})` : ''} · origin ${h.origin}`),
    line(`outcome v${h.outcomeVersion} · thresholds ${h.thresholdsVersion ?? 'none'} · ledger seq ${h.headSeq}`),
    line(`scopes: ${claims.length > 0 ? claims.join(', ') : 'none claimed'}`),
    ...(s.recentlyAchieved ?? []).map((r) =>
      line(`recently achieved by goal ${r.goalId} ("${oneLine(r.title)}") on ${r.scopeKind}:${r.scopeId}`)
    ),
  ];
  return fitSection(`# Goal: ${oneLine(h.title)}`, lines, BRIEFING_BUDGETS.header);
}

function briefSection(s: BriefingSnapshot): string {
  const heading = '## Brief (the user’s words, verbatim)';
  const budget = BRIEFING_BUDGETS.brief;
  const body = s.head.brief;
  const full = `${heading}\n${body}`;
  if (utf8Bytes(full) <= budget) return full;
  const marker = `\n… (brief cut: ${utf8Bytes(body)} bytes; sas goal show prints it whole)`;
  const room = budget - utf8Bytes(heading) - 1 - utf8Bytes(marker);
  return `${heading}\n${truncateBytes(body, Math.max(0, room))}${marker}`;
}

function summarizeClause(clause: unknown): string {
  if (isRecord(clause) && typeof clause.kind === 'string') {
    const mode = typeof clause.mode === 'string' ? `${clause.mode} ` : '';
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(clause)) if (k !== 'kind' && k !== 'mode') rest[k] = v;
    const restText = Object.keys(rest).length > 0 ? ` ${shortJson(rest)}` : '';
    return `- ${mode}${clause.kind}${restText}`;
  }
  return `- ${shortJson(clause)}`;
}

function outcomeSection(s: BriefingSnapshot): string {
  const outcome = headOutcome(s.head);
  if (!outcome) return fitSection('## Outcome', ['none yet: write one with goal_update --outcome'], BRIEFING_BUDGETS.outcome);
  const lines = outcome.clauses.map((c: unknown): string => line(summarizeClause(c)));
  return fitSection(
    `## Outcome (${outcome.version}, v${s.head.outcomeVersion}, ${outcome.clauses.length} clause${outcome.clauses.length === 1 ? '' : 's'})`,
    lines.length > 0 ? lines : ['no clauses'],
    BRIEFING_BUDGETS.outcome
  );
}

function verdictSection(s: BriefingSnapshot): string {
  const ev = s.lastVerdict;
  if (!ev) return fitSection('## Last verdict', ['none recorded yet'], BRIEFING_BUDGETS.verdict);
  const verdict = isRecord(ev.payload) ? ev.payload.verdict : undefined;
  const overall = strField(verdict, 'verdict') ?? strField(verdict, 'status') ?? 'unrecorded';
  const clauses = isRecord(verdict) && Array.isArray(verdict.clauses) ? verdict.clauses : [];
  const attention = clauses.filter((c: unknown): boolean => {
    const st = strField(c, 'status');
    return st !== null && VERDICT_ATTENTION_STATUSES.includes(st);
  });
  const lines = [line(`${overall} · ${attention.length} failing/unknown of ${clauses.length} clause${clauses.length === 1 ? '' : 's'}`)];
  for (const c of attention) {
    const st = strField(c, 'status') ?? '';
    const rest: Record<string, unknown> = {};
    if (isRecord(c)) for (const [k, v] of Object.entries(c)) if (k !== 'status') rest[k] = v;
    lines.push(line(`- [${st}] ${shortJson(rest)}`));
  }
  return fitSection(`## Last verdict (seq ${ev.seq})`, lines, BRIEFING_BUDGETS.verdict);
}

function decisionsSection(s: BriefingSnapshot): string {
  if (s.decisions.length === 0) return fitSection('## Decisions', ['none recorded'], BRIEFING_BUDGETS.decisions);
  const lines = s.decisions.map((ev: GoalEventRecord): string => {
    const p = ev.payload;
    const alts = isRecord(p) && Array.isArray(p.alternatives) ? p.alternatives.filter((a: unknown): a is string => typeof a === 'string') : [];
    const by = strField(p, 'by');
    return line(
      `- #${ev.seq} ${strField(p, 'choice') ?? ''} — why: ${strField(p, 'why') ?? ''}` +
        `${alts.length > 0 ? `; not: ${alts.join(' | ')}` : ''}${by ? `; by ${by}` : ''}`
    );
  });
  return fitSection(`## Decisions (last ${s.decisions.length} of ${s.decisionTotal})`, lines, BRIEFING_BUDGETS.decisions);
}

function blockersSection(s: BriefingSnapshot): string {
  const blockers = headBlockers(s.head);
  const lines = blockers.length > 0 ? blockers.map((b): string => line(`- ${b.kind}: ${b.detail}`)) : ['none'];
  return fitSection('## Blockers', lines, BRIEFING_BUDGETS.blockers);
}

function memoryLine(m: Memory): string {
  const conf = m.confidence !== null ? ` ${m.confidence}` : '';
  return line(`- [${m.scope}/${m.kind}/${m.source}${conf}] ${m.statement} (${m.id})`);
}

function memoriesSection(s: BriefingSnapshot): string {
  const { memories: memLimit, conflicts: conflictLimit } = BRIEFING_BUDGETS.limits;
  const conflicts = s.conflicts.slice(0, conflictLimit).map(({ loser, winner }): string =>
    line(`- memory:conflict ${loser.id} (${loser.source}) vs ${winner.id} (${winner.source}): the ${winner.source} memory stands — "${winner.statement}"`)
  );
  const top = s.memories.slice(0, memLimit).map(memoryLine);
  const lines = [...conflicts, ...top];
  return fitSection(
    `## Memories (top ${top.length} of ${s.memories.length})`,
    lines.length > 0 ? lines : ['none'],
    BRIEFING_BUDGETS.memories
  );
}

function summarizeEvent(ev: GoalEventRecord): string {
  const p = ev.payload;
  switch (ev.kind) {
    case 'decision.recorded':
      return `decided ${strField(p, 'choice') ?? ''}`;
    case 'memory.linked':
      return `memory ${strField(p, 'memoryId') ?? ''}`;
    case 'outcome.revised': {
      const diff = isRecord(p) && isRecord(p.diff) ? p.diff : {};
      const n = (k: string): number => (Array.isArray(diff[k]) ? (diff[k] as unknown[]).length : 0);
      return `outcome +${n('added')} −${n('removed')} ~${n('changed')}`;
    }
    case 'scope.claimed':
      return `claimed ${strField(p, 'scopeKind') ?? ''}:${strField(p, 'scopeId') ?? ''} (${strField(p, 'mode') ?? 'shared'})`;
    case 'scope.released':
      return `released ${strField(p, 'scopeKind') ?? ''}:${strField(p, 'scopeId') ?? ''}`;
    case 'blocker.set':
      return `blocked: ${strField(p, 'kind') ?? ''}`;
    case 'blocker.cleared':
      return `unblocked: ${strField(p, 'kind') ?? ''}`;
    case 'goal.updated':
      return `renamed "${strField(p, 'title') ?? ''}"`;
    default:
      return isRecord(p) && Object.keys(p).length > 0 ? shortJson(p) : '';
  }
}

function sinceSection(s: BriefingSnapshot): string {
  const heading = s.boundary
    ? `## Since last run (after seq ${s.boundary.seq}, ${s.boundary.kind})`
    : '## Since last run (no run yet: since the goal was created)';
  const limit = BRIEFING_BUDGETS.limits.sinceEvents;
  const shown = s.sinceEvents.slice(-limit);
  const lines = shown.map((ev: GoalEventRecord): string => line(`- #${ev.seq} ${ev.kind} ${summarizeEvent(ev)}`));
  if (s.sinceTotal > shown.length) lines.unshift(line(`(${s.sinceTotal - shown.length} earlier ledger events not shown)`));
  if (lines.length === 0) lines.push('no ledger events');
  lines.push(
    s.intentLogAvailable
      ? line(s.intentLogInSong ? '- user actions since then: the intent log (in the song) holds them' : '- user actions since then: the intent log (session_intents) holds them')
      : line('- user actions since then: not tracked yet; the intent log arrives with S-387')
  );
  return fitSection(heading, lines, BRIEFING_BUDGETS.sinceLastRun);
}

function parkNoteSection(s: BriefingSnapshot): string {
  const note = s.head.parkNote;
  return fitSection('## Park note', [note ? line(note) : 'none'], BRIEFING_BUDGETS.parkNote);
}

function pointersSection(s: BriefingSnapshot): string {
  const pinned = headPinnedCheckpoints(s.head);
  const children = s.children.slice(0, BRIEFING_BUDGETS.limits.children);
  const lines = [
    line(`- parent goal: ${s.parent ? `${s.parent.id} "${oneLine(s.parent.title)}" [${s.parent.status}]` : 'none'}`),
    line(`- pinned checkpoints: ${pinned.length > 0 ? pinned.join(', ') : 'none'}`),
    ...children.map((c: GoalHead): string => line(`- sub-goal ${c.id} "${oneLine(c.title)}" [${c.status}]`)),
    '- run records: none yet (runs arrive with S-392)',
    line(`- full ledger: sas goal show --goal ${s.head.id}`),
  ];
  return fitSection('## Pointers', lines, BRIEFING_BUDGETS.pointers);
}

/** Render the briefing. Deterministic; at most `BRIEFING_BUDGETS.total` bytes; no trailing newline. */
export function buildGoalBriefing(s: BriefingSnapshot): string {
  const sections = [
    headerSection(s),
    briefSection(s),
    outcomeSection(s),
    verdictSection(s),
    decisionsSection(s),
    blockersSection(s),
    memoriesSection(s),
    sinceSection(s),
    parkNoteSection(s),
    pointersSection(s),
  ];
  const text = sections.join(SECTION_SEPARATOR);
  // Unreachable while the budgets add up (guarded by a test); kept so the cap is a hard guarantee.
  return truncateBytes(text, BRIEFING_BUDGETS.total);
}

/** Sum of section budgets + separators: must be ≤ total (the guard test asserts it). */
export function briefingBudgetCeiling(): number {
  const sum = BRIEFING_SECTIONS.reduce((acc: number, key): number => acc + BRIEFING_BUDGETS[key], 0);
  return sum + utf8Bytes(SECTION_SEPARATOR) * (BRIEFING_SECTIONS.length - 1);
}

export function briefingSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
