/**
 * Sharing (J18, S-075): OPT-IN and revocable. A public link plays only the
 * latest synced mix of this arrangement to anyone holding it; until the
 * gateway offers links, the owner can still copy the signed-in deep link.
 * Presentational — the page's ShareControls holds the gateway calls — in two
 * layouts: `inline` (the desktop browser's toolbar) and `sheet` (the phone,
 * S-202: stacked, every control sized for a thumb).
 */
import { useState, type ReactNode } from 'react';

import { CopyButton } from './CopyButton';

export interface ShareLinkPanelProps {
  /** The gateway offers share links (else only the signed-in deep link). */
  supported: boolean;
  /** A link is on. */
  active: boolean;
  /** Its public url; null when it's on but can't be shown again (its key was rotated away). */
  url: string | null;
  /** The signed-in link to this page. */
  deepLink: string;
  busy: boolean;
  error: string | null;
  /** Turn a link on (`rotate`: turn this one off and make a new one). */
  onCreate: (rotate: boolean) => void;
  onRevoke: () => void;
  layout?: 'inline' | 'sheet';
}

function useCopy(): [string | null, (text: string, label: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  return [
    copied,
    (text, label) =>
      void navigator.clipboard?.writeText(text).then(() => {
        setCopied(label);
        setTimeout(() => setCopied(null), 1500);
      }),
  ];
}

export function ShareLinkPanel(props: ShareLinkPanelProps): JSX.Element {
  const [copied, copy] = useCopy();
  const sheet = props.layout === 'sheet';
  const error = props.error && (
    <span className="status error">
      {props.error} <CopyButton text={props.error} />
    </span>
  );
  // A plain function, not a component: the same element types every render (the url field keeps its focus).
  const wrap = (children: ReactNode, shared = false): JSX.Element =>
    sheet ? (
      <div className="share-sheet-body" data-sas-part="share-panel" data-shared={shared ? '' : undefined}>
        {children}
      </div>
    ) : (
      <span className="share-controls" data-shared={shared ? '' : undefined}>
        {children}
      </span>
    );

  if (!props.supported) {
    return wrap(
      <>
        {sheet && <p className="share-hint">Opens the latest synced mix (sign-in required).</p>}
        <button type="button" onClick={() => copy(props.deepLink, 'link')} title={props.deepLink}>
          {copied ? 'Link copied!' : 'Copy link'}
        </button>
        {!sheet && <span className="share-hint">Opens the latest synced mix (sign-in required).</span>}
      </>
    );
  }
  if (!props.active) {
    return wrap(
      <>
        {sheet && <p className="share-hint">Anyone with the link can listen to the latest synced mix — nothing else. You can turn it off any time.</p>}
        <button type="button" className={sheet ? 'primary' : undefined} disabled={props.busy} onClick={() => props.onCreate(false)}>
          Create share link
        </button>
        {!sheet && <span className="share-hint">Anyone with the link can listen to the latest synced mix — nothing else.</span>}
        {error}
      </>
    );
  }
  return wrap(
    <>
      {props.url ? (
        <>
          <input className="share-url" readOnly value={props.url} aria-label="Share link" onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className={sheet ? 'primary' : undefined} onClick={() => copy(props.url!, 'share')}>
            {copied ? 'Copied!' : 'Copy'}
          </button>
        </>
      ) : (
        // The server can no longer unseal this token: the link still plays for
        // whoever has it, but its address is gone from here.
        <span className="share-hint">A share link is on, but it can’t be shown again — make a new one (the old one stops working) or turn it off.</span>
      )}
      <button type="button" disabled={props.busy} onClick={() => props.onCreate(true)} title="Turn this link off and make a new one">
        New link
      </button>
      <button type="button" disabled={props.busy} onClick={props.onRevoke}>
        Turn off
      </button>
      {sheet && <p className="share-hint">New link turns this one off and makes another; Turn off stops it for everyone who has it.</p>}
      {error}
    </>,
    true
  );
}
