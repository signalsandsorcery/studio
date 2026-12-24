/**
 * Panels that are being tried and are in no published build. This list is empty. A build that is made for trying one puts the
 * panel's own file in the place of this one (scripts/trial-panels.js), so the published page cannot contain any of it.
 */
import type { GeneratorPlugin } from '@signalsandsorcery/plugin-sdk';

/** What the Web page gives such a panel beside the usual plug-in host. On Desktop the panel's own part of the main process does this. */
export interface TrialStudio {
  projectId(): string;
  signedIn(): Promise<boolean>;
  /** A signed request to the account's service. */
  request(path: string, init: RequestInit): Promise<Response>;
  /** The WAV `speed` times as fast, at the same pitch. */
  stretch(wav: Uint8Array, speed: number): Promise<Uint8Array>;
  /** Plays a loop until something else is played: once alone, or round and round with the playing scene. Then calls `ended`. */
  listen(wav: Uint8Array, bars: number, ended: () => void): Promise<void>;
  silence(): Promise<void>;
  /** A new track of the panel that plays the sound from the start of the scene: one step for Undo. */
  place(pluginId: string, sceneId: string, name: string, wav: Uint8Array): Promise<void>;
}

export interface TrialPanel {
  manifest: { id: string; displayName: string; version: string; description: string; generatorType: 'audio'; supportedTimeSignatures?: '*' };
  subtitle: string;
  plugin(): GeneratorPlugin;
  /** Called once by the Web page, before the panel is drawn. */
  connect(studio: TrialStudio): void;
}

export const TRIAL_PANELS: readonly TrialPanel[] = [];
