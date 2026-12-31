/**
 * Every agent tool that changes something is seen by a test, or is on the written list of tools no test sees
 * (tools-unseen.ts). That list may only get shorter. A tool that needs a device, an account or a network says so in
 * TO_VALIDATE_LATER.
 *
 * Here the tools come from the running app (GET /api/v1/actions?all=true), with those that its panels bring. The unit
 * tool-tests-guard compares the app's own tools with every commit.
 */

import { test, expect } from './_harness';
import { WINDOWS } from '../this-computer';
import { changing, gaps, NO_GAPS } from './coverage';

/** The tools that Studio does not have where it does not record yet. */
const RECORDS = /^(audio_set_input_device|input_monitoring_\w+|recording_\w+)$/;

test.describe('CLI ↔ UI parity · coverage gate', () => {
  test('every mutating tool has a test, or is listed as unseen', async ({ cli }) => {
    const mutations = changing(await cli.listActions(true));
    expect(mutations.length).toBeGreaterThan(200);
    expect(gaps(mutations, name => !WINDOWS || !RECORDS.test(name))).toEqual(NO_GAPS);
  });
});
