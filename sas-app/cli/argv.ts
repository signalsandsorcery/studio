/**
 * Argv parser for the `sas` CLI.
 *
 * Converts `--key value`, `--key=value`, `--flag`, `--no-flag`, and bare
 * positionals into a typed params object using a JSON-Schema-like shape.
 *
 * Kept pure (no IO) so it can be unit-tested without a running API server.
 *
 * Supports:
 *   --name "Bass"          → { name: "Bass" }
 *   --name=Bass            → { name: "Bass" }
 *   --bpm 90               → coerced to number per schema
 *   --enabled              → true (also --enabled true, --enabled false)
 *   --no-enabled           → false
 *   --paths a.wav --paths b.wav  → array
 *   --notes '[{"pitch":60}]' → a list or an object given as JSON, where the schema takes one
 *   -p name=Bass           → the same as --name Bass (the form the app's own hints use)
 *   --json '{"k":"v"}'     → parsed as JSON (escape hatch for nested objects)
 *   --json @plan.json      → the same from a file, and `--json -` from what is piped in
 *
 * Kebab-case flags map to camelCase params (--scene-id → sceneId) so the
 * agent can write either form.
 */
import { comesFromElsewhere, paramsIn } from './given-json';

export interface InputSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: InputSchemaProperty;
  /** Other names the app takes for it. */
  aliases?: string[];
  minimum?: number;
  maximum?: number;
}

export interface InputSchema {
  type: 'object';
  properties?: Record<string, InputSchemaProperty>;
  required?: string[];
}

export interface ParseResult {
  /** Parsed parameters, ready for POST /api/v1/execute. */
  params: Record<string, unknown>;
  /** Bare positional arguments that name no parameter. */
  positionals: string[];
  /** Any --flags the schema didn't declare; kept so the user can be warned. */
  unknownFlags: string[];
}

const KEBAB = /-([a-z])/g;

function kebabToCamel(s: string): string {
  return s.replace(KEBAB, (_, c: string) => c.toUpperCase());
}

function coerce(raw: string, schemaType: string | undefined): unknown {
  if (!schemaType || schemaType === 'string') return raw;
  if (schemaType === 'number' || schemaType === 'integer') {
    const n = Number(raw);
    if (Number.isNaN(n)) {
      throw new Error(`Expected a number, got: ${JSON.stringify(raw)}`);
    }
    return n;
  }
  if (schemaType === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`Expected true/false, got: ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** A list or an object written as JSON, for a parameter that takes one; undefined for anything else. */
function asJson(raw: string, types: readonly (string | undefined)[]): unknown {
  const takes = (type: string): boolean => types[0] === undefined || types.includes(type);
  if (!(raw.startsWith('[') && takes('array')) && !(raw.startsWith('{') && takes('object'))) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** `-p key=value` as `--key=value`; anything else as it is. */
function withoutPairs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '-p') { out.push(argv[i]); continue; }
    const pair = argv[++i];
    if (pair === undefined || pair.indexOf('=') < 1) throw new Error(`-p takes key=value, got: ${pair ?? 'nothing'}`);
    out.push(`--${pair}`);
  }
  return out;
}

/**
 * Parse argv (after subcommand + action have been consumed) into params.
 *
 * Pass the schema so types are coerced; pass an empty schema for raw mode.
 */
export function parseArgv(
  given: readonly string[],
  schema: InputSchema = { type: 'object' },
  /** Reads what `--json @file` and `--json -` name. */
  read: (source: string) => string = (source) => { throw new Error(`--json ${source} cannot be read here`); }
): ParseResult {
  const argv = withoutPairs(given);
  const params: Record<string, unknown> = {};
  const positionals: string[] = [];
  const unknownFlags: string[] = [];
  const props: Record<string, InputSchemaProperty> = {};
  for (const [name, prop] of Object.entries(schema.properties ?? {})) for (const one of [name, ...(prop.aliases ?? [])]) props[one] = prop;

  // Track which keys have been seen so repeated --flag becomes an array
  const seen = new Set<string>();

  let i = 0;
  while (i < argv.length) {
    const token = argv[i];

    // --json '{...}' escape hatch — merge into params
    if (token === '--json' || token === '--json-body') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${token} requires a JSON string argument`);
      const parsed = comesFromElsewhere(next) ? paramsIn(read(next), next, 'plan' in props) : JSON.parse(next) as Record<string, unknown>;
      Object.assign(params, parsed);
      i += 2;
      continue;
    }

    if (token.startsWith('--')) {
      let body = token.slice(2);
      let inlineValue: string | undefined;

      const eq = body.indexOf('=');
      if (eq !== -1) {
        inlineValue = body.slice(eq + 1);
        body = body.slice(0, eq);
      }

      // --no-foo → foo = false
      const negated = body.startsWith('no-');
      if (negated) body = body.slice(3);

      const key = kebabToCamel(body);
      const propSchema = props[key];
      const declaredType = Array.isArray(propSchema?.type)
        ? propSchema.type[0]
        : propSchema?.type;

      if (!propSchema) {
        unknownFlags.push(`--${body}`);
      }

      // Boolean handling: no value needed
      if (declaredType === 'boolean' || negated) {
        if (inlineValue !== undefined) {
          params[key] = coerce(inlineValue, 'boolean');
        } else if (!negated && (argv[i + 1] === 'true' || argv[i + 1] === 'false')) {
          params[key] = argv[++i] === 'true';
        } else {
          params[key] = !negated;
        }
        i += 1;
        continue;
      }

      // Read value: inline (after =) or next argv slot
      let valueRaw: string;
      if (inlineValue !== undefined) {
        valueRaw = inlineValue;
        i += 1;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`Flag --${body} requires a value`);
        }
        valueRaw = next;
        i += 2;
      }

      // Array handling: declared as array OR repeated flag
      const isArrayDeclared = declaredType === 'array';
      const whole = asJson(valueRaw, Array.isArray(propSchema?.type) ? propSchema.type : [declaredType]);
      if (whole !== undefined && !seen.has(key)) {
        params[key] = whole;
        seen.add(key);
        continue;
      }
      // One more object for a list of objects: --zones '{...}' --zones '{...}'
      const one = isArrayDeclared ? asJson(valueRaw, ['object']) : undefined;
      const itemsType = Array.isArray(propSchema?.items?.type)
        ? propSchema?.items?.type[0]
        : propSchema?.items?.type;
      const others = !isArrayDeclared && Array.isArray(propSchema?.type) ? propSchema.type : [];
      const coerced = one ?? (valueRaw === 'null' && others.includes('null') ? null
        : others.includes('string') && Number.isNaN(Number(valueRaw)) ? valueRaw
        : coerce(valueRaw, isArrayDeclared ? itemsType : declaredType));

      if (isArrayDeclared || seen.has(key)) {
        const existing = params[key];
        if (Array.isArray(existing)) {
          existing.push(coerced);
        } else if (existing !== undefined) {
          params[key] = [existing, coerced];
        } else {
          params[key] = [coerced];
        }
      } else {
        params[key] = coerced;
      }
      seen.add(key);
      continue;
    }

    // Bare positional
    positionals.push(token);
    i += 1;
  }

  // What stands without a flag is what the tool can't do without, in the order it names it: `scene rename Verse Intro`.
  const wanting = (schema.required ?? []).filter((name) => ![name, ...(schema.properties?.[name]?.aliases ?? [])].some((one) => one in params));
  while (positionals.length > 0 && wanting.length > 0) {
    const name = wanting.shift()!;
    const type = schema.properties?.[name]?.type;
    const first = Array.isArray(type) ? type[0] : type;
    const raw = positionals.shift()!;
    params[name] = first === 'array' ? asJson(raw, ['array']) ?? [raw] : first === 'object' ? asJson(raw, ['object']) ?? raw : coerce(raw, first);
  }

  return { params, positionals, unknownFlags };
}
