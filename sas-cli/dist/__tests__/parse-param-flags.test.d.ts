/**
 * Unit tests for `parseParamFlags`. The schema-aware path is load-bearing
 * for engine track IDs: agents type `trackGuid=1442` from `sas track list`
 * output, and the engine's C++ JSON validator rejects `1442` (number) but
 * accepts `"1442"` (string). The schema lookup keeps numeric-looking
 * string IDs intact.
 */
export {};
//# sourceMappingURL=parse-param-flags.test.d.ts.map