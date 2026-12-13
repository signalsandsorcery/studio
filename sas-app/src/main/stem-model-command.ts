import type { StemModelInstallResult, StemModelStatus } from '../shared/types/stem-model-setup.types';

type Command = 'status' | 'install';
type Interrupt = 'SIGINT' | 'SIGTERM';

interface SignalSource {
  once(signal: Interrupt, listener: () => void): unknown;
  removeListener(signal: Interrupt, listener: () => void): unknown;
}
type ModelSetup = {
  checkModel(): Promise<StemModelStatus>;
  installModel(): Promise<StemModelInstallResult>;
  cancelModelInstall(): boolean;
};

export function stemModelCommand(argv: readonly string[]): Command | 'invalid' | undefined {
  const flag = argv.slice(1).filter(arg => arg === '--stem-model' || arg.startsWith('--stem-model='));
  if (flag.length === 0) return undefined;
  if (flag.length === 1 && flag[0] === '--stem-model=status') return 'status';
  if (flag.length === 1 && flag[0] === '--stem-model=install') return 'install';
  return 'invalid';
}

export async function runStemModelCommand(
  command: Command,
  setup: ModelSetup,
  signalProcess: SignalSource = process,
): Promise<{ result: StemModelStatus | StemModelInstallResult; exitCode: number }> {
  if (command === 'status') return { result: await setup.checkModel(), exitCode: 0 };
  const cancel = (): void => { setup.cancelModelInstall(); };
  signalProcess.once('SIGINT', cancel);
  signalProcess.once('SIGTERM', cancel);
  try {
    const result = await setup.installModel();
    return { result, exitCode: result.state === 'ready' ? 0 : result.state === 'cancelled' ? 130 : 1 };
  } finally {
    signalProcess.removeListener('SIGINT', cancel);
    signalProcess.removeListener('SIGTERM', cancel);
  }
}
