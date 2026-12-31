/**
 * "Developer Tools — sas CLI" section of the Settings panel.
 *
 * Lets the user install, reinstall, or uninstall the `sas` command
 * line wrapper. On Windows that is Studio's folder on the user's own
 * PATH, with no admin prompt. On macOS there are two install paths:
 *
 *   1. System-wide (admin prompt) → /usr/local/bin/sas. Works from
 *      any terminal out of the box.
 *   2. User-local (no admin) → ~/.local/bin/sas. The wrapper is
 *      written but `~/.local/bin` isn't on PATH by default — we
 *      show the user how to add it or invoke by full path.
 *
 * Flow: the primary button tries (1). If the admin prompt is
 * declined we surface (2) as a follow-up offer rather than leaving
 * the user empty-handed.
 *
 * The heavy lifting lives in the main process — this component just
 * reflects status from `window.electronAPI.cli.getStatus()`.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import { ToolPortNotice, useToolPortNotice } from '../ToolPortNotice';
import { plainError } from '../../../shared/plain-error';

type InstallLocation = 'system' | 'user';

type CliStatus =
  | { state: 'not-installed' }
  | {
      state: 'installed';
      location: InstallLocation;
      installedAt: string;
      version: string | null;
      wrapperAppPath: string;
      wrapperCliEntry: string;
      requiresPathManualAdd: boolean;
      hiddenBy?: string | null;
    }
  | {
      state: 'stale';
      location: InstallLocation;
      reason: 'app-moved' | 'wrapper-missing' | 'wrapper-unparseable' | 'app-gone' | 'wrapper-not-executable' | 'cli-entry-unavailable';
      wrapperAppPath: string | null;
      currentAppPath: string;
    }
  | { state: 'foreign'; owner: string; target: string };

type InstallResult =
  | { ok: true; location: InstallLocation; installedAt: string }
  | { ok: false; error: string; code?: string };

interface CliBridge {
  getStatus: () => Promise<CliStatus>;
  install: () => Promise<InstallResult>;
  installUserLocal: () => Promise<InstallResult>;
  uninstall: () => Promise<InstallResult>;
  uninstallUserLocal: () => Promise<InstallResult>;
}

function getBridge(): CliBridge | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (window.electronAPI as any)?.cli as CliBridge | undefined;
  return api ?? null;
}

const IS_MAC = navigator.platform.toUpperCase().includes('MAC');
const IS_WINDOWS = navigator.platform.toUpperCase().startsWith('WIN');

export const CliIntegrationSection: React.FC = () => {
  const [status, setStatus] = useState<CliStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  /** When true we show the "install without admin?" follow-up. */
  const [offerFallback, setOfferFallback] = useState(false);

  const refresh = useCallback(async (): Promise<void> => {
    const bridge = getBridge();
    if (!bridge) return;
    try {
      setStatus(await bridge.getStatus());
    } catch (err) {
      console.error('[CliIntegration] getStatus failed:', err);
      setStatus({ state: 'not-installed' });
    }
  }, []);

  useEffect(() => {
    if (IS_MAC || IS_WINDOWS) refresh();
  }, [refresh]);

  const runSystemInstall = useCallback(
    async (verb: string) => {
      const bridge = getBridge();
      if (!bridge) return;
      setBusy(true);
      setMessage(null);
      setOfferFallback(false);
      try {
        const result = await bridge.install();
        if (result.ok) {
          setMessage({
            tone: 'ok',
            text: `${verb} succeeded. Open a new terminal and run \`sas --version\`.`,
          });
        } else if (result.code === 'denied') {
          // User declined admin. Offer the no-admin fallback.
          setMessage({
            tone: 'info',
            text: 'Admin was declined. You can still install for just your account — see below.',
          });
          setOfferFallback(true);
        } else {
          setMessage({ tone: 'error', text: `${verb} did not work. ${plainError(result.error)}` });
        }
      } catch (err) {
        setMessage({
          tone: 'error',
          text: `${verb} did not work. ${plainError(err)}`,
        });
      } finally {
        setBusy(false);
        await refresh();
      }
    },
    [refresh]
  );

  const runUserLocalInstall = useCallback(async () => {
    const bridge = getBridge();
    if (!bridge) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await bridge.installUserLocal();
      if (result.ok) {
        setMessage({
          tone: 'ok',
          text:
            `Installed at ${result.installedAt}. ` +
            `\`~/.local/bin\` isn't on PATH by default — either invoke by full path, ` +
            `or add this to your shell profile: \`export PATH="$HOME/.local/bin:$PATH"\`.`,
        });
        setOfferFallback(false);
      } else {
        setMessage({ tone: 'error', text: `It was not installed for your account. ${plainError(result.error)}` });
      }
    } catch (err) {
      setMessage({
        tone: 'error',
        text: `It was not installed for your account. ${plainError(err)}`,
      });
    } finally {
      setBusy(false);
      await refresh();
    }
  }, [refresh]);

  const toolPortTaken = useToolPortNotice(true);

  const runUninstall = useCallback(async () => {
    const bridge = getBridge();
    if (!bridge) return;
    setBusy(true);
    setMessage(null);
    try {
      // Uninstall handles both locations — picks the admin prompt
      // only if a system install is present.
      const result = await bridge.uninstall();
      if (result.ok) {
        setMessage({ tone: 'ok', text: 'Uninstall succeeded.' });
      } else if (result.code === 'denied') {
        setMessage({ tone: 'info', text: 'Admin prompt cancelled — nothing was changed.' });
      } else {
        setMessage({ tone: 'error', text: `It was not uninstalled. ${plainError(result.error)}` });
      }
    } catch (err) {
      setMessage({
        tone: 'error',
        text: `It was not uninstalled. ${plainError(err)}`,
      });
    } finally {
      setBusy(false);
      await refresh();
    }
  }, [refresh]);

  if (!IS_MAC && !IS_WINDOWS) {
    return (
      <div className="text-xs text-sas-muted leading-relaxed">
        On Linux the <code>sas</code> command comes with the .deb package. You can also drive{' '}
        {APP_DISPLAY_NAME} via the local HTTP API (<code>localhost:7655/api/v1/execute</code>)
        or MCP (<code>localhost:19100/sse</code>).
        <ToolPortNotice notice={toolPortTaken} />
      </div>
    );
  }

  const state = status?.state;
  return (
    <div className="space-y-3">
      <p className="text-xs text-sas-muted leading-relaxed">
        The <code>sas</code> command lets you drive {APP_DISPLAY_NAME} from any
        terminal. {IS_WINDOWS ? 'Installing puts it on your own PATH; it runs' : 'Installing adds a small wrapper that runs the CLI'} through
        this app — <span className="italic">no Node.js required</span>.
      </p>

      <StatusLine status={status} />

      <div className="flex flex-wrap gap-2">
        {state === 'not-installed' && !offerFallback && (
          <button
            type="button"
            disabled={busy}
            onClick={() => runSystemInstall('Install')}
            className="px-3 py-1.5 text-xs font-mono font-semibold bg-sas-accent hover:bg-sas-accent-hover text-sas-bg rounded disabled:opacity-50 transition-colors"
          >
            {busy ? 'Installing…' : IS_WINDOWS ? 'Install CLI' : 'Install CLI (admin required)'}
          </button>
        )}
        {offerFallback && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={runUserLocalInstall}
              className="px-3 py-1.5 text-xs font-mono font-semibold bg-sas-accent hover:bg-sas-accent-hover text-sas-bg rounded disabled:opacity-50 transition-colors"
            >
              {busy ? 'Installing…' : 'Install for just my account (no admin)'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => runSystemInstall('Install')}
              className="px-3 py-1.5 text-xs font-mono bg-sas-panel-alt border border-sas-border hover:border-sas-accent text-sas-text rounded disabled:opacity-50 transition-colors"
            >
              Retry with admin
            </button>
          </>
        )}
        {state === 'installed' && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => runSystemInstall('Reinstall')}
              className="px-3 py-1.5 text-xs font-mono bg-sas-panel-alt border border-sas-border hover:border-sas-accent text-sas-text rounded disabled:opacity-50 transition-colors"
            >
              {busy ? 'Working…' : 'Reinstall'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={runUninstall}
              className="px-3 py-1.5 text-xs font-mono bg-sas-danger/15 border border-sas-danger/50 hover:bg-sas-danger hover:text-sas-bg text-sas-danger rounded disabled:opacity-50 transition-colors"
            >
              {busy ? 'Working…' : 'Uninstall'}
            </button>
          </>
        )}
        {state === 'stale' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => runSystemInstall('Reinstall')}
            className="px-3 py-1.5 text-xs font-mono font-semibold bg-sas-brass hover:bg-sas-brass-soft text-sas-bg rounded disabled:opacity-50 transition-colors"
          >
            {busy ? 'Working…' : 'Reinstall'}
          </button>
        )}
        {state === 'foreign' && (
          <span className="text-xs text-sas-muted italic">
            Nothing to do here — remove the other <code>sas</code> first.
          </span>
        )}
      </div>

      {message && (
        <div
          className={`text-xs px-3 py-2 rounded border whitespace-pre-line ${
            message.tone === 'ok'
              ? 'border-sas-accent/40 bg-sas-accent/10 text-sas-accent'
              : message.tone === 'error'
                ? 'border-sas-danger/40 bg-sas-danger/10 text-sas-danger'
                : 'border-sas-brass/40 bg-sas-brass/10 text-sas-brass'
          }`}
        >
          {message.text}
        </div>
      )}
    </div>
  );
};

const StatusLine: React.FC<{ status: CliStatus | null }> = ({ status }) => {
  if (!status) {
    return <p className="text-xs text-sas-muted italic">Checking…</p>;
  }
  switch (status.state) {
    case 'not-installed':
      return (
        <p className="text-xs text-sas-muted">
          Status: <span className="text-sas-text">not installed</span>
        </p>
      );
    case 'installed':
      return (
        <div className="text-xs text-sas-muted">
          <p>
            Status: <span className="text-sas-jade font-medium">installed</span>
            {status.version ? <span className="ml-1 text-sas-muted">({status.version})</span> : null}
            <span className="ml-1 text-sas-muted">· {status.location === 'system' ? 'system-wide' : 'user-local'}</span>
          </p>
          {status.hiddenBy && (
            <p className="mt-1 text-sas-brass">
              Another program has a command of this name, and it runs first: <code>{status.hiddenBy}</code>. The full path of
              this one is <code>{status.installedAt}</code>.
            </p>
          )}
          {status.requiresPathManualAdd && (
            <p className="mt-1 text-sas-brass">
              Note: <code>~/.local/bin</code> isn&apos;t on PATH by default. Invoke by full
              path, or add <code>export PATH=&quot;$HOME/.local/bin:$PATH&quot;</code> to your shell profile.
            </p>
          )}
        </div>
      );
    case 'stale':
      return (
        <p className="text-xs text-sas-brass">
          Status: stale — {reasonLabel(status.reason)}.{' '}
          {status.reason === 'cli-entry-unavailable'
            ? `Update or reinstall ${APP_DISPLAY_NAME}, then reinstall the CLI.`
            : 'Reinstall to fix.'}
        </p>
      );
    case 'foreign':
      return (
        <p className="text-xs text-sas-danger">
          Status: <code>/usr/local/bin/sas</code> is managed by {status.owner}. Remove it first.
        </p>
      );
  }
};

function reasonLabel(reason: Extract<CliStatus, { state: 'stale' }>['reason']): string {
  switch (reason) {
    case 'app-moved':
      return 'the app moved since install';
    case 'wrapper-missing':
      return 'the wrapper is missing';
    case 'wrapper-unparseable':
      return 'the wrapper looks hand-edited';
    case 'app-gone':
      return 'the app is no longer at its installed location';
    case 'wrapper-not-executable':
      return 'the CLI wrapper cannot be executed';
    case 'cli-entry-unavailable':
      return 'the bundled CLI entry is unavailable';
  }
}

export default CliIntegrationSection;
