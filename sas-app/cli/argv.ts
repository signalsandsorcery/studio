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
 *   --enabled              → true
 *   --no-enabled           → false
 *   --paths a.wav --paths b.wav  → array
 *   --json '{"k":"v"}'     → parsed as JSON (escape hatch for nested objects)
 *
 * Kebab-case flags map to camelCase params (--scene-id → sceneId) so the
 * agent can write either form.
 */

export interface InputSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: InputSchemaProperty;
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
  /** Bare positional arguments (not consumed by --flags). */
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

/**
 * Parse argv (after subcommand + action have been consumed) into params.
 *
 * Pass the schema so types are coerced; pass an empty schema for raw mode.
 */
export function parseArgv(
  argv: readonly string[],
  schema: InputSchema = { type: 'object' }
): ParseResult {
  const params: Record<string, unknown> = {};
  const positionals: string[] = [];
  const unknownFlags: string[] = [];
  const props = schema.properties ?? {};

  // Track which keys have been seen so repeated --flag becomes an array
  const seen = new Set<string>();

  let i = 0;
  while (i < argv.length) {
    const token = argv[i];

    // --json '{...}' escape hatch — merge into params
    if (token === '--json') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('--json requires a JSON string argument');
      const parsed = JSON.parse(next) as Record<string, unknown>;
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
      const itemsType = Array.isArray(propSchema?.items?.type)
        ? propSchema?.items?.type[0]
        : propSchema?.items?.type;
      const coerced = coerce(valueRaw, isArrayDeclared ? itemsType : declaredType);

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

  return { params, positionals, unknownFlags };
}
