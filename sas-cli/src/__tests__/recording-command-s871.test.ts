/**
 * S-871 P12 (D-714): `sas recording start|stop` are hand-written, so on a project the manifest hides recording_start
 * from, the CLI still sends the call and prints the app's typed refusal instead of "unknown command".
 */
import { Command } from 'commander';

const execute = jest.fn();
jest.mock('../client', () => ({
  SASClient: jest.fn().mockImplementation(() => ({ execute })),
}));

import { registerRecordingCommand, recordingParams, RECORDING_COMMANDS } from '../commands/recording';

const REFUSAL = {
  success: true,
  data: {
    success: false,
    action: 'recording_start',
    error: 'unsupported_in_core_project',
    message: 'Recording is coming in the next update. This preview cannot record audio or use the microphone yet.',
    changes: { previewLimitation: 'recording' },
  },
};

describe('sas recording (S-871 P12)', () => {
  let exit: jest.SpyInstance;
  let errors: string[];
  beforeEach(() => {
    execute.mockReset();
    errors = [];
    exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('registers start and stop under `recording`', () => {
    const program = new Command();
    registerRecordingCommand(program);
    const recording = program.commands.find((c) => c.name() === 'recording');
    expect(recording?.commands.map((c) => c.name())).toEqual(['start', 'stop']);
    expect(RECORDING_COMMANDS.map((c) => c.tool)).toEqual(['recording_start', 'recording_stop']);
  });

  it('`recording start` sends recording_start and prints the typed refusal with its words', async () => {
    execute.mockResolvedValue(REFUSAL);
    const program = new Command();
    program.exitOverride();
    registerRecordingCommand(program);
    await program.parseAsync(['node', 'sas', 'recording', 'start']);
    expect(execute).toHaveBeenCalledWith('recording_start', {});
    const out = errors.join('\n');
    expect(out).toContain('unsupported_in_core_project');
    expect(out).toContain('Recording is coming in the next update');
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('passes --device-id to start only', async () => {
    expect(recordingParams('start', { deviceId: 'mic-1' })).toEqual({ deviceId: 'mic-1' });
    expect(recordingParams('start', {})).toEqual({});
    expect(recordingParams('stop', { deviceId: 'mic-1' })).toEqual({});
    execute.mockResolvedValue({ ...REFUSAL, data: { ...REFUSAL.data, action: 'recording_stop' } });
    const program = new Command();
    program.exitOverride();
    registerRecordingCommand(program);
    await program.parseAsync(['node', 'sas', 'recording', 'stop']);
    expect(execute).toHaveBeenCalledWith('recording_stop', {});
  });
});
