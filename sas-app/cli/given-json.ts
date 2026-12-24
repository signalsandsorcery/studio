/**
 * The parameters that are handed to `--json` from elsewhere: `--json @plan.json` reads a file, `--json -` what is piped in.
 */
import { readFileSync } from 'fs';

/** A file as text. What Windows PowerShell writes with `>` is UTF-16. */
function textOf(bytes: Buffer): string {
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

export const comesFromElsewhere = (source: string | undefined): boolean => source === '-' || !!source?.startsWith('@');

export function readGiven(source: string): string {
  const file = source === '-' ? 0 : source.slice(1);
  if (file === '') throw new Error('--json @ takes a file: --json @plan.json');
  try {
    return textOf(readFileSync(file));
  } catch (err) {
    throw new Error(`${file === 0 ? 'What was piped in' : file} cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The parameters in `text`. A tool that takes a plan also takes the plan alone, and the whole answer of the command that
 * made it, so `sas plan create … | sas apply --json -` needs nothing in between.
 */
export function paramsIn(text: string, source: string, takesPlan: boolean): Json {
  const from = source === '-' ? 'What was piped in' : source.slice(1);
  if (text.trim() === '') throw new Error(`${from} is empty; it takes a JSON object ({…})`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`${from} is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isObject(value)) throw new Error(`${from} is not a JSON object ({…})`);
  if (!takesPlan || 'plan' in value) return value;
  if (value.success === false) throw new Error(`${from} is no plan but a refusal: ${String(value.message ?? value.error)}`);
  if (isObject(value.changes) && isObject(value.changes.plan)) return { plan: value.changes.plan };
  return Array.isArray(value.steps) ? { plan: value } : value;
}
