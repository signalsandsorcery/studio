/**
 * Desktop's metronome button in the transport bar (#683 item 13). It calls the `metronome_get` and `metronome_set`
 * tools, the same path an agent uses (D-499), and shows what the engine answers: it never assumes a switch worked.
 * The click is the engine's; this file makes no sound. On an engine without a click the button is shown, disabled,
 * and says why. Web has its own button (BrowserMetronomeToggle); this one renders nothing there.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { isBrowserAudioActive } from '../services/browserConnectionStatus';

/** The `settings:changed` key a switch announces (main: services/metronome.ts METRONOME_SETTING_KEY). */
export const METRONOME_SETTING_KEY = 'transport.metronomeEnabled';

interface Shown {
  enabled: boolean;
  supported: boolean;
  /** Why the button is disabled, or why the last switch was refused. */
  note: string | null;
}

const LOADING: Shown = { enabled: false, supported: false, note: 'Reading the metronome…' };

function field(v: unknown, key: string): unknown {
  return typeof v === 'object' && v !== null && key in v ? (v as Record<string, unknown>)[key] : undefined;
}

/** A tool reply (`{ success, result: { success, message, changes } }`) as what the button shows; null for a refusal. */
function shownOf(reply: unknown): Shown | null {
  const result = field(reply, 'result');
  if (field(result, 'success') !== true) return null;
  const changes = field(result, 'changes');
  const enabled = field(changes, 'enabled');
  const supported = field(changes, 'supported');
  if (typeof enabled !== 'boolean' || typeof supported !== 'boolean') return null;
  const reason = field(changes, 'reason');
  return { enabled: supported && enabled, supported, note: supported ? null : typeof reason === 'string' ? reason : 'This audio engine has no metronome.' };
}

function refusalOf(reply: unknown): string {
  const message = field(field(reply, 'result'), 'message') ?? field(reply, 'error');
  return typeof message === 'string' && message !== '' ? message : 'The metronome did not answer.';
}

type Execute = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
type Subscribe = (type: string, cb: (event: { payload?: Record<string, unknown> }) => void) => () => void;

function door(): { execute: Execute; subscribe: Subscribe | null } | null {
  const api: unknown = (window as unknown as { electronAPI?: unknown }).electronAPI;
  const execute = field(field(api, 'tools'), 'execute');
  if (typeof execute !== 'function') return null;
  const subscribe = field(field(api, 'events'), 'onDomainEvent');
  return { execute: execute as Execute, subscribe: typeof subscribe === 'function' ? (subscribe as Subscribe) : null };
}

export interface DesktopMetronomeToggleProps {
  className?: string;
}

export function DesktopMetronomeToggle({ className = '' }: DesktopMetronomeToggleProps): React.ReactElement | null {
  const desktop = !isBrowserAudioActive() && door() !== null;
  const [shown, setShown] = useState<Shown>(LOADING);
  const [busy, setBusy] = useState(false);

  const read = useCallback(async (): Promise<void> => {
    const d = door();
    if (!d) return;
    try {
      const reply = await d.execute('metronome_get', {});
      setShown(shownOf(reply) ?? { enabled: false, supported: false, note: refusalOf(reply) });
    } catch (err) {
      setShown({ enabled: false, supported: false, note: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    if (!desktop) return undefined;
    void read();
    // An agent's switch reaches the button by the same event every setting uses.
    const off = door()?.subscribe?.('settings:changed', (event) => {
      if (event?.payload?.key === METRONOME_SETTING_KEY) void read();
    });
    return () => { off?.(); };
  }, [desktop, read]);

  if (!desktop) return null;

  const handleToggle = async (): Promise<void> => {
    const d = door();
    if (!d || busy || !shown.supported) return;
    setBusy(true);
    try {
      const reply = await d.execute('metronome_set', { enabled: !shown.enabled });
      const next = shownOf(reply);
      // A refusal leaves the button where the engine is, and says why.
      if (next) setShown(next);
      else setShown((prev) => ({ ...prev, note: refusalOf(reply) }));
    } catch (err) {
      setShown((prev) => ({ ...prev, note: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const title = shown.note ?? (shown.enabled ? 'Metronome on' : 'Metronome off');
  return (
    <button
      type="button"
      data-testid="desktop-metronome-toggle"
      data-supported={shown.supported ? 'true' : 'false'}
      aria-label="Toggle metronome"
      aria-pressed={shown.enabled}
      aria-disabled={!shown.supported}
      disabled={!shown.supported || busy}
      onClick={() => { void handleToggle(); }}
      title={title}
      className={`inline-flex items-center gap-1 h-7 px-2 rounded-sm text-[11px] font-mono border transition-colors shrink-0 whitespace-nowrap ${
        shown.enabled
          ? 'border-sas-accent bg-sas-accent/20 text-sas-accent'
          : 'border-sas-border/60 bg-sas-surface/70 text-sas-muted hover:text-sas-text hover:bg-sas-surface'
      } ${shown.supported ? '' : 'opacity-50 cursor-not-allowed'} ${className}`.trim()}
    >
      <span aria-hidden="true" className="text-[10px] leading-none">
        {shown.enabled ? '●' : '○'}
      </span>
      <span className="hidden sm:inline">Click</span>
      <span className="sm:hidden">Clk</span>
    </button>
  );
}

export default DesktopMetronomeToggle;
