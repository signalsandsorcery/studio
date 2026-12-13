type ReadyStemModel = { state: 'ready'; source: 'installed' | 'bundled' };

export type StemModelStatus =
  | ReadyStemModel
  | { state: 'missing'; installable: boolean }
  | { state: 'unsupported' };

export type StemModelInstallResult =
  | ReadyStemModel
  | { state: 'cancelled' | 'unavailable' }
  | { state: 'failed'; error: string };
