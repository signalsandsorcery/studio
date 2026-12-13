/**
 * The waveform strip (peaks + block spans + playhead; click to seek and aim).
 * The component lives in the shared editor package
 * (@signalsandsorcery/arranger-ui, S-073); this wrapper keeps the web's class
 * hooks (styles.css: .waveform, .waveform-bright, .waveform-hover, …).
 */
import { memo } from 'react';
import { Waveform as SharedWaveform, type WaveformProps } from '@signalsandsorcery/arranger-ui';

export type { WaveformAimWindow, WaveformSelection, WaveformSelectionZone } from '@signalsandsorcery/arranger-ui';

const CLASS_NAMES = {
  root: 'waveform',
  bright: 'waveform-bright',
  hover: 'waveform-hover',
  playhead: 'waveform-playhead',
};

export const Waveform = memo(function Waveform(props: Omit<WaveformProps, 'classNames'>): JSX.Element {
  return <SharedWaveform {...props} classNames={CLASS_NAMES} />;
});
