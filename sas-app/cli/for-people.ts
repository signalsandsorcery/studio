/**
 * What a command answers, as text for a person to read (`--human`): the message, then what it carries as lines and
 * tables; of a refusal the reason, the way out and what is still missing. The answer itself is JSON everywhere else.
 */

type Fields = Record<string, unknown>;

/** A table that is wider than this is written as one block for each row. */
const WIDEST = 140;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPlain = (value: unknown): boolean => typeof value !== 'object' || value === null;
/** A name can hold anything, also what a terminal takes for a command. */
// eslint-disable-next-line no-control-regex -- these are the characters that must not reach the terminal
const text = (value: unknown): string => (value === null || value === undefined || value === '' ? '—' : String(value).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' '));
const inward = (lines: readonly string[], by = '  '): string[] => lines.map((line) => by + line);
const listOf = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isFields) : []);

function table(rows: readonly Fields[]): string[] | null {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cells = [columns, ...rows.map((row) => columns.map((column) => text(row[column])))];
  const widths = columns.map((_, i) => Math.max(...cells.map((row) => row[i].length)));
  if (widths.reduce((sum, width) => sum + width + 2, 0) > WIDEST || cells.some((row) => row.some((cell) => cell.includes('\n')))) return null;
  return cells.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
}

/** Any value as lines: a field a line, a list of like things as a table. */
export function linesOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return ['none'];
    if (value.every(isPlain)) return value.map((one) => `- ${text(one)}`);
    const rows = value.every((one) => isFields(one) && Object.values(one).every(isPlain)) ? table(value as Fields[]) : null;
    return rows ?? value.flatMap((one) => linesOf(one).map((line, i) => (i === 0 ? '- ' : '  ') + line));
  }
  if (!isFields(value)) return text(value).split('\n');
  const fields = Object.entries(value).filter(([, field]) => field !== undefined);
  if (fields.length === 0) return ['none'];
  return fields.flatMap(([name, field]) => {
    const lines = linesOf(field);
    const beside = isPlain(field) || lines[0] === 'none';
    return beside && lines.length === 1 ? [`${name}: ${lines[0]}`] : [`${name}:`, ...inward(lines)];
  });
}

/** What has to be there first, in order, each with how it is now and the command that brings it about. */
export function needsOf(chain: unknown): string[] {
  return listOf(chain).flatMap((step, i) => {
    const there = step.status === 'satisfied' ? 'there' : text(step.status);
    const seen = step.observed ? ` (${text(step.observed)})` : '';
    return [`${i + 1}. ${text(step.description)}: ${there}${seen}`, ...(step.status === 'satisfied' ? [] : [`   ${text(step.cli)}`])];
  });
}

/** What the words of a goal lead to. */
export function planForPeople(plan: { goal: string; tool: string; matched: unknown; prerequisiteChain: unknown }): string {
  const known = plan.matched === null ? `No tool goes by "${text(plan.goal)}". To write notes, ${plan.tool}` : `"${text(plan.goal)}" is done by ${plan.tool}. It`;
  const needs = needsOf(plan.prerequisiteChain);
  return needs.length === 0 ? `${known} needs nothing first.` : [`${known} needs, in this order:`, ...inward(needs)].join('\n');
}

function refusal(result: Fields): string[] {
  const { error, message, errorDetails } = result;
  const lines = [`Refused: ${text(message ?? error ?? 'no reason was given')}`];
  if (message && error && error !== message) lines.push(`Code: ${text(error)}`);
  if (isFields(errorDetails)) lines.push('Details:', ...inward(linesOf(errorDetails)));
  if (isFields(result.changes) && Object.keys(result.changes).length > 0) lines.push(...linesOf(result.changes));
  const way = result.remediation;
  if (isFields(way)) {
    lines.push(`Reason: ${text(way.reason)}`, `What to do: ${text(way.fix)}`);
    if (way.cli) lines.push(`  ${text(way.cli)}`);
    const needs = needsOf(way.prerequisiteChain);
    if (needs.length > 0) lines.push('It needs, in this order:', ...inward(needs));
  } else if (result.suggestion) lines.push(`What to do: ${text(result.suggestion)}`);
  const options = isFields(result.clarification) ? listOf(result.clarification.options) : [];
  if (options.length > 0) lines.push('Which one:');
  options.forEach((option, i) => { lines.push(`  ${i + 1}. ${text(option.label)}${option.detail ? ` (${text(option.detail)})` : ''}`, `     ${text(option.cli)}`); });
  return lines;
}

/** A command's answer in words. A refusal goes to stderr, everything else to stdout. */
export function forPeople(result: unknown): { refused: boolean; text: string } {
  if (!isFields(result) || typeof result.success !== 'boolean') return { refused: false, text: linesOf(result).join('\n') };
  if (!result.success) return { refused: true, text: refusal(result).join('\n') };
  const lines = [text(result.message ?? 'Done.')];
  if (isFields(result.changes) && Object.keys(result.changes).length > 0) lines.push(...linesOf(result.changes));
  if (result.suggestion) lines.push('', text(result.suggestion));
  const steps = listOf(result.nextSteps);
  if (steps.length > 0) lines.push('', 'Next:', ...steps.flatMap((step) => [`  ${text(step.description)}`, `    ${text(step.cli)}`]));
  return { refused: false, text: lines.join('\n') };
}
