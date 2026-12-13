/**
 * Recorder stubs for the SDK's leaf row/modal components, shared by the panel
 * behavior pins (synth today, bass next).
 *
 * Post-extraction, panels render through the SDK panel-core, so the behavior
 * tests re-point the '@signalsandsorcery/plugin-sdk' package at its SOURCE
 * barrel and jest.mock the individual component modules below — the bundled
 * dist references TrackRow lexically and cannot be stubbed at the package
 * level. Each stub records every render's props (the snapshot oracle) and
 * exposes minimal interactive controls wired to the row callbacks.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import React from 'react';

export const trackRowRenders: Array<Record<string, any>> = [];
export const crossfadeRowRenders: Array<Record<string, any>> = [];
export const fadeRowRenders: Array<Record<string, any>> = [];

export function resetSdkStubRecorders(): void {
  trackRowRenders.length = 0;
  crossfadeRowRenders.length = 0;
  fadeRowRenders.length = 0;
}

export function StubTrackRow(props: Record<string, any>): React.ReactElement {
  trackRowRenders.push(props);
  const id = props.track.id as string;
  return (
    <div data-testid={`stub-trackrow-${id}`}>
      <input
        data-testid={`stub-prompt-${id}`}
        value={(props.prompt as string) ?? ''}
        onChange={(e: { target: { value: string } }) => props.onPromptChange?.(e.target.value)}
      />
      <button data-testid={`stub-generate-${id}`} onClick={() => props.onGenerate?.()} />
      <button data-testid={`stub-shuffle-${id}`} onClick={() => props.onShuffle?.()} />
      <button data-testid={`stub-delete-${id}`} onClick={() => props.onDelete?.()} />
    </div>
  );
}

export function StubCrossfadeTrackRow(props: Record<string, any>): React.ReactElement {
  crossfadeRowRenders.push(props);
  return <div data-testid={`stub-crossfade-row-${props.origin.trackId}`} />;
}

export function StubFadeTrackRow(props: Record<string, any>): React.ReactElement {
  fadeRowRenders.push(props);
  return <div data-testid={`stub-fade-row-${props.layer.trackId}`} />;
}

export function StubTransitionDesigner(props: Record<string, any>): React.ReactElement {
  return <div data-testid={props.testIdPrefix ?? 'stub-transition-designer'} />;
}

export function StubImportTrackModal(props: Record<string, any>): React.ReactElement | null {
  return props.open ? <div data-testid={`${props.testIdPrefix}-open`} /> : null;
}

export function StubSorceryProgressBar(props: Record<string, any>): React.ReactElement {
  return <div data-testid="stub-progress-bar">{props.statusText ?? ''}</div>;
}
