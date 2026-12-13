/**
 * Prompt-field Enter behavior — pressing Enter in a generation prompt must be
 * equivalent to clicking its Generate button, everywhere a prompt renders.
 *
 * The SDK TrackRow has always done this; the four group-header prompts
 * (bass / ensemble / arp / pad stacks) render their OWN <input> and shipped
 * without a key handler — Enter was a dead key next to a live button. All
 * five surfaces now share `promptEnterToGenerate` from the SDK panel-core.
 *
 * Three layers of guard, cheapest faithful form each:
 *  1. the shared helper's semantics (pure function, via the built SDK dist);
 *  2. the default TrackRow wiring (DOM render through the built SDK dist);
 *  3. a cross-repo source pin that each group-header prompt input keeps the
 *     helper attached (same sibling-checkout technique as
 *     chat-promoted-tools-exist.test.ts — the panels are file:-dep bundles,
 *     so their private group rows can't be imported and rendered directly).
 */

import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { render, fireEvent } from '@testing-library/react';
import {
  TrackRow,
  promptEnterToGenerate,
} from '@signalsandsorcery/plugin-sdk';

// ============================================================================
// 1. Shared helper semantics
// ============================================================================

interface FakeKeyEvent {
  event: React.KeyboardEvent<HTMLInputElement>;
  preventDefault: jest.Mock;
}

function keyEvent(key: string, shiftKey = false): FakeKeyEvent {
  const preventDefault = jest.fn();
  const event = { key, shiftKey, preventDefault } as unknown as React.KeyboardEvent<HTMLInputElement>;
  return { event, preventDefault };
}

describe('promptEnterToGenerate (SDK panel-core helper)', () => {
  it('fires generate and preventDefault on plain Enter', () => {
    const generate = jest.fn();
    const { event, preventDefault } = keyEvent('Enter');
    promptEnterToGenerate(generate)(event);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('ignores Shift+Enter', () => {
    const generate = jest.fn();
    const { event, preventDefault } = keyEvent('Enter', true);
    promptEnterToGenerate(generate)(event);
    expect(generate).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('ignores Enter while disabled (empty prompt / generation in flight)', () => {
    const generate = jest.fn();
    const { event, preventDefault } = keyEvent('Enter');
    promptEnterToGenerate(generate, true)(event);
    expect(generate).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('ignores every other key', () => {
    const generate = jest.fn();
    for (const key of ['a', ' ', 'Tab', 'Escape', 'ArrowDown']) {
      promptEnterToGenerate(generate)(keyEvent(key).event);
    }
    expect(generate).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 2. Default TrackRow wiring (through the built SDK dist)
// ============================================================================

function renderTrackRow(onGenerate: jest.Mock): HTMLElement {
  const { getByTestId } = render(
    <TrackRow
      track={{ id: 'engine-1', name: 'Bass' }}
      prompt="warm sub bass"
      runtimeState={{ muted: false, solo: false, volume: 0.8, pan: 0 }}
      drawerOpen={false}
      drawerTab="fx"
      onPromptChange={jest.fn()}
      onGenerate={onGenerate}
      onMuteToggle={jest.fn()}
      onSoloToggle={jest.fn()}
      onVolumeChange={jest.fn()}
      onPanChange={jest.fn()}
    />
  );
  return getByTestId('sdk-prompt-input');
}

describe('SDK TrackRow prompt input', () => {
  it('generates on Enter', () => {
    const onGenerate = jest.fn();
    fireEvent.keyDown(renderTrackRow(onGenerate), { key: 'Enter' });
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  it('does not generate on Shift+Enter', () => {
    const onGenerate = jest.fn();
    fireEvent.keyDown(renderTrackRow(onGenerate), { key: 'Enter', shiftKey: true });
    expect(onGenerate).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 3. Group-header prompt inputs keep the helper attached (source pin)
// ============================================================================

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');

interface GroupHeaderPanel {
  packageName: string;
  siblingRepo: string;
  panelFile: string;
  promptTestId: string;
}

// Every panel that renders its OWN group-header prompt <input> instead of the
// SDK TrackRow's. A new group-header panel with a prompt field belongs here.
const GROUP_HEADER_PANELS: GroupHeaderPanel[] = [
  { packageName: 'pad-generator', siblingRepo: 'sas-pad-plugin', panelFile: 'PadGeneratorPanel.tsx', promptTestId: 'pad-group-prompt' },
  { packageName: 'arp-generator', siblingRepo: 'sas-arpeggiator-plugin', panelFile: 'ArpGeneratorPanel.tsx', promptTestId: 'arp-group-prompt' },
  { packageName: 'bass-generator', siblingRepo: 'sas-bass-plugin', panelFile: 'BassGeneratorPanel.tsx', promptTestId: 'bass-group-prompt' },
  { packageName: 'ensemble-generator', siblingRepo: 'sas-ensemble-plugin', panelFile: 'EnsembleGeneratorPanel.tsx', promptTestId: 'ensemble-group-prompt' },
];

function resolvePanelSource(panel: GroupHeaderPanel): string | undefined {
  const candidates = [
    path.join(APP_ROOT, 'node_modules', '@signalsandsorcery', panel.packageName, panel.panelFile),
    path.resolve(APP_ROOT, '..', panel.siblingRepo, panel.panelFile),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/** Slice every self-closing `<input … />` JSX block out of a panel source. */
function inputBlocks(source: string): string[] {
  const blocks: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf('<input', from);
    if (start === -1) break;
    const end = source.indexOf('/>', start);
    if (end === -1) break;
    blocks.push(source.slice(start, end + 2));
    from = end + 2;
  }
  return blocks;
}

describe.each(GROUP_HEADER_PANELS)('$siblingRepo group-header prompt', (panel) => {
  it('wires Enter to generate via promptEnterToGenerate, gated on generateDisabled', () => {
    const sourcePath = resolvePanelSource(panel);
    expect(sourcePath).toBeDefined();
    const source = fs.readFileSync(sourcePath as string, 'utf8');

    const promptInput = inputBlocks(source).find((b) => b.includes(panel.promptTestId));
    expect(promptInput).toBeDefined();
    expect(promptInput).toContain('onKeyDown={promptEnterToGenerate(');
    expect(promptInput).toContain('generateDisabled');
  });
});
