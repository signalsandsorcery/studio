import { parseArgv, type InputSchema } from '../argv';

describe('parseArgv', () => {
  const emptySchema: InputSchema = { type: 'object' };

  describe('basic flag parsing', () => {
    it('parses --key value pairs', () => {
      const r = parseArgv(['--name', 'Bass', '--role', 'bass'], emptySchema);
      expect(r.params).toEqual({ name: 'Bass', role: 'bass' });
    });

    it('parses --key=value inline form', () => {
      const r = parseArgv(['--name=Bass', '--role=bass'], emptySchema);
      expect(r.params).toEqual({ name: 'Bass', role: 'bass' });
    });

    it('maps kebab-case flags to camelCase params', () => {
      const r = parseArgv(['--scene-id', 'abc-123', '--dry-wet', '0.4'], emptySchema);
      expect(r.params).toEqual({ sceneId: 'abc-123', dryWet: '0.4' });
    });

    it('keeps bare positionals separate', () => {
      const r = parseArgv(['foo', '--name', 'Bass', 'bar'], emptySchema);
      expect(r.params).toEqual({ name: 'Bass' });
      expect(r.positionals).toEqual(['foo', 'bar']);
    });
  });

  describe('type coercion via schema', () => {
    const schema: InputSchema = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        bpm: { type: 'number' },
        bars: { type: 'integer' },
        enabled: { type: 'boolean' },
      },
    };

    it('coerces numbers', () => {
      const r = parseArgv(['--bpm', '90', '--bars', '4'], schema);
      expect(r.params).toEqual({ bpm: 90, bars: 4 });
    });

    it('throws on non-numeric value for number param', () => {
      expect(() => parseArgv(['--bpm', 'fast'], schema)).toThrow(/number/i);
    });

    it('coerces --enabled to true without value', () => {
      const r = parseArgv(['--enabled'], schema);
      expect(r.params).toEqual({ enabled: true });
    });

    it('coerces --no-enabled to false', () => {
      const r = parseArgv(['--no-enabled'], schema);
      expect(r.params).toEqual({ enabled: false });
    });

    it('coerces --enabled=false explicitly', () => {
      const r = parseArgv(['--enabled=false'], schema);
      expect(r.params).toEqual({ enabled: false });
    });

    it('leaves strings untouched', () => {
      const r = parseArgv(['--name', '90'], schema);
      expect(r.params).toEqual({ name: '90' });
    });
  });

  describe('arrays', () => {
    const schema: InputSchema = {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
      },
    };

    it('collects repeated --paths flags into an array', () => {
      const r = parseArgv(['--paths', 'a.wav', '--paths', 'b.wav'], schema);
      expect(r.params).toEqual({ paths: ['a.wav', 'b.wav'] });
    });

    it('wraps a single array-typed value into a 1-element array', () => {
      const r = parseArgv(['--paths', 'a.wav'], schema);
      expect(r.params).toEqual({ paths: ['a.wav'] });
    });

    it('coerces array item types', () => {
      const numsSchema: InputSchema = {
        type: 'object',
        properties: { counts: { type: 'array', items: { type: 'number' } } },
      };
      const r = parseArgv(['--counts', '1', '--counts', '2'], numsSchema);
      expect(r.params).toEqual({ counts: [1, 2] });
    });

    it('collects repeated unknown flags into an array (schema-less)', () => {
      // If the schema doesn't declare an array but the flag is repeated,
      // we accumulate values into an array to avoid silent data loss.
      const r = parseArgv(['--tag', 'a', '--tag', 'b'], { type: 'object' });
      expect(r.params).toEqual({ tag: ['a', 'b'] });
    });
  });

  describe('--json escape hatch', () => {
    it('merges a JSON payload into params', () => {
      const r = parseArgv(
        ['--json', '{"nested":{"k":"v"},"arr":[1,2]}'],
        emptySchema
      );
      expect(r.params).toEqual({ nested: { k: 'v' }, arr: [1, 2] });
    });

    it('merges --json alongside flag-based params', () => {
      const r = parseArgv(
        ['--name', 'Bass', '--json', '{"extra":"field"}'],
        emptySchema
      );
      expect(r.params).toEqual({ name: 'Bass', extra: 'field' });
    });

    it('throws when --json has no argument', () => {
      expect(() => parseArgv(['--json'], emptySchema)).toThrow(/--json/);
    });
  });

  describe('errors', () => {
    it('throws when a flag has no value and no next token', () => {
      expect(() => parseArgv(['--name'], emptySchema)).toThrow(/requires a value/);
    });

    it('throws when a flag is followed by another flag', () => {
      expect(() => parseArgv(['--name', '--role', 'bass'], emptySchema)).toThrow(/requires a value/);
    });
  });

  describe('unknown flags', () => {
    it('reports unknown flags but still parses them', () => {
      const schema: InputSchema = {
        type: 'object',
        properties: { name: { type: 'string' } },
      };
      const r = parseArgv(['--name', 'Bass', '--undeclared', 'x'], schema);
      expect(r.params).toEqual({ name: 'Bass', undeclared: 'x' });
      expect(r.unknownFlags).toContain('--undeclared');
    });
  });
});
