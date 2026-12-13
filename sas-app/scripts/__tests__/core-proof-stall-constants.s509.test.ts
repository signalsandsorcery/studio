/**
 * @jest-environment node
 *
 * S-509 r4 (NIT): the proof harness's stall window is derived from the app's OWN constants, not copies. If the core
 * intent timeout or the health monitor's ping interval changes in the app, this fails until core-proof-plan.js follows.
 */
import { describe, expect, it, jest } from '@jest/globals';

jest.mock('electron', () => ({ app: { getAppPath: jest.fn(() => '/mock/app'), isPackaged: false, getPath: jest.fn(() => '/mock') } }));
jest.mock('electron-store', () => ({ __esModule: true, default: class { get(): undefined { return undefined; } set(): void {} } }));
jest.mock('../../src/main/services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

import { CORE_INTENT_TIMEOUT_MS } from '../../src/audio-engine/engine-mixins/scene-project-midi';
import { HEALTH_CHECK_INTERVAL_MS } from '../../src/main/services/audio-engine-manager';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const plan = require('../live-electron/core-proof-plan.js') as {
  CORE_INTENT_TIMEOUT_MS: number;
  HEALTH_CHECK_INTERVAL_MS: number;
  STALL_MIN_EXCLUSIVE_MS: number;
  STALL_MAX_EXCLUSIVE_MS: number;
  DEFAULT_STALL_MS: number;
};

describe('the batch-retry stall window follows the app', () => {
  it('uses the app\'s core intent timeout and health ping interval', () => {
    expect(plan.CORE_INTENT_TIMEOUT_MS).toBe(CORE_INTENT_TIMEOUT_MS);
    expect(plan.HEALTH_CHECK_INTERVAL_MS).toBe(HEALTH_CHECK_INTERVAL_MS);
    expect(plan.STALL_MIN_EXCLUSIVE_MS).toBe(CORE_INTENT_TIMEOUT_MS);
    expect(plan.STALL_MAX_EXCLUSIVE_MS).toBe(2 * HEALTH_CHECK_INTERVAL_MS);
    expect(plan.DEFAULT_STALL_MS).toBeGreaterThan(CORE_INTENT_TIMEOUT_MS);
    expect(plan.DEFAULT_STALL_MS).toBeLessThan(2 * HEALTH_CHECK_INTERVAL_MS);
  });
});
