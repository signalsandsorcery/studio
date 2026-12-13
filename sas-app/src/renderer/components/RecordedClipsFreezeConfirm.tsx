/**
 * S-866 A3: the freeze warning's dialog (store-recording-ui.ts asks; this answers). Mounted once, in LoopWorkstation;
 * renders nothing until a freeze would replace recorded clips.
 */
import React, { useSyncExternalStore } from 'react';
import { ConfirmDialog } from '@signalsandsorcery/plugin-sdk';
import { answerFreezeConfirm, currentFreezeConfirm, subscribeFreezeConfirm } from '../utils/store-recording-ui';

export function RecordedClipsFreezeConfirm(): React.ReactElement | null {
  const message = useSyncExternalStore(subscribeFreezeConfirm, currentFreezeConfirm);
  return (
    <ConfirmDialog
      open={message !== null}
      title="Freeze recorded clips?"
      message={message ?? ''}
      confirmLabel="Freeze"
      destructive={false}
      onConfirm={() => answerFreezeConfirm(true)}
      onCancel={() => answerFreezeConfirm(false)}
      testIdPrefix="recorded-clips-freeze-confirm"
    />
  );
}
