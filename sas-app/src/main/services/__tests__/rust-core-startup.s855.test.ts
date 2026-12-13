/** @jest-environment node */
import { wireRustCoreStartup } from '../rust-core-startup';
import { wireCoreIntentSink } from '../core-intent-sink';
import { wireGoalVerification } from '../goals/goal-verification-wiring';

jest.mock('../core-intent-sink', () => ({ wireCoreIntentSink: jest.fn() }));
jest.mock('../goals/goal-verification-wiring', () => ({ wireGoalVerification: jest.fn() }));

beforeEach(() => { jest.clearAllMocks(); jest.mocked(wireCoreIntentSink).mockReset(); jest.mocked(wireGoalVerification).mockReset(); });

test('actual startup driver wires core intents and goals with the legacy DB unavailable', async () => {
  await expect(wireRustCoreStartup()).resolves.toBeUndefined();
  expect(wireCoreIntentSink).toHaveBeenCalledTimes(1);
  expect(wireGoalVerification).toHaveBeenCalledTimes(1);
});

test('intent wiring failure still attempts goals and rejects startup', async () => {
  const failure = new Error('intent registration failed');
  jest.mocked(wireCoreIntentSink).mockImplementation(() => { throw failure; });
  await expect(wireRustCoreStartup()).rejects.toMatchObject({ errors: [failure] });
  expect(wireGoalVerification).toHaveBeenCalledTimes(1);
});

test('goal wiring failure cannot be reported as successful startup', async () => {
  const failure = new Error('goal registration failed');
  jest.mocked(wireGoalVerification).mockImplementation(() => { throw failure; });
  await expect(wireRustCoreStartup()).rejects.toMatchObject({ errors: [failure] });
  expect(wireCoreIntentSink).toHaveBeenCalledTimes(1);
});

test('both wiring failures are retained', async () => {
  const intent = new Error('intents');
  const goal = new Error('goals');
  jest.mocked(wireCoreIntentSink).mockImplementation(() => { throw intent; });
  jest.mocked(wireGoalVerification).mockImplementation(() => { throw goal; });
  await expect(wireRustCoreStartup()).rejects.toMatchObject({ errors: [intent, goal] });
});
