"use strict";
/**
 * Unit tests for `parseParamFlags`. The schema-aware path is load-bearing
 * for engine track IDs: agents type `trackGuid=1442` from `sas track list`
 * output, and the engine's C++ JSON validator rejects `1442` (number) but
 * accepts `"1442"` (string). The schema lookup keeps numeric-looking
 * string IDs intact.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const actions_1 = require("../commands/actions");
describe('parseParamFlags — heuristic mode (no schema)', () => {
    it('coerces obvious numeric values', () => {
        expect((0, actions_1.parseParamFlags)(['bars=4'])).toEqual({ bars: 4 });
    });
    it('coerces booleans', () => {
        expect((0, actions_1.parseParamFlags)(['enabled=true', 'muted=false'])).toEqual({ enabled: true, muted: false });
    });
    it('parses JSON-shaped values', () => {
        expect((0, actions_1.parseParamFlags)(['tracks=[{"name":"a"}]'])).toEqual({ tracks: [{ name: 'a' }] });
    });
    it('passes plain strings through', () => {
        expect((0, actions_1.parseParamFlags)(['name=Bass', 'role=bass'])).toEqual({ name: 'Bass', role: 'bass' });
    });
    it('throws on missing equals sign', () => {
        expect(() => (0, actions_1.parseParamFlags)(['justakey'])).toThrow(/expected KEY=VALUE/);
    });
});
describe('parseParamFlags — schema-aware mode', () => {
    it('preserves numeric-looking strings when the schema declares them as strings', () => {
        const schema = { trackGuid: { type: 'string' }, bars: { type: 'number' } };
        const out = (0, actions_1.parseParamFlags)(['trackGuid=1442', 'bars=4'], schema);
        expect(out).toEqual({ trackGuid: '1442', bars: 4 });
    });
    it('passes any string-typed value through verbatim — including booleans-as-string', () => {
        // Critical for IDs that happen to spell `true` or `false` (unlikely but
        // possible) — the schema's authority wins over the heuristic.
        const schema = { name: { type: 'string' } };
        expect((0, actions_1.parseParamFlags)(['name=true'], schema)).toEqual({ name: 'true' });
        expect((0, actions_1.parseParamFlags)(['name=4'], schema)).toEqual({ name: '4' });
        expect((0, actions_1.parseParamFlags)(['name=[1,2,3]'], schema)).toEqual({ name: '[1,2,3]' });
    });
    it('falls back to heuristic for properties not in the schema', () => {
        const schema = { trackGuid: { type: 'string' } };
        // `bars` is unknown — coerce as before.
        const out = (0, actions_1.parseParamFlags)(['trackGuid=1442', 'bars=4'], schema);
        expect(out).toEqual({ trackGuid: '1442', bars: 4 });
    });
    it('falls back to heuristic when no schema is provided', () => {
        expect((0, actions_1.parseParamFlags)(['trackGuid=1442'])).toEqual({ trackGuid: 1442 });
    });
    it('still handles non-string types via the heuristic path', () => {
        const schema = { bars: { type: 'number' }, enabled: { type: 'boolean' } };
        const out = (0, actions_1.parseParamFlags)(['bars=4', 'enabled=true'], schema);
        expect(out).toEqual({ bars: 4, enabled: true });
    });
});
//# sourceMappingURL=parse-param-flags.test.js.map