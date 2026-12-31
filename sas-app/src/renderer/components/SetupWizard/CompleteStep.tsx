import React, { useState } from 'react';
import { CheckCircle, ChevronRight, Music2, Music, Zap, Terminal } from 'lucide-react';
import { WizardStepProps } from './types';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import { plainError } from '../../../shared/plain-error';
import { ArcaneCrest, ArcaneSpinner } from '../ArcaneSpinner';

const IS_MAC = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC');
const IS_WINDOWS = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().startsWith('WIN');

export const CompleteStep: React.FC<WizardStepProps> = ({ onNext, dependencyStatus }) => {
  // Default on — the `sas` CLI is the official way to drive the app
  // from scripts/agents. User can uncheck if they don't want it.
  const [installCli, setInstallCli] = useState<boolean>(true);
  const [busy, setBusy] = useState(false);
  const [installMessage, setInstallMessage] = useState<string | null>(null);

  const handleFinish = async (): Promise<void> => {
    if ((IS_MAC || IS_WINDOWS) && installCli) {
      setBusy(true);
      setInstallMessage(IS_MAC ? 'Installing sas CLI — approve the admin prompt…' : 'Installing sas CLI…');
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cli = (window.electronAPI as any)?.cli as
          | {
              install: () => Promise<{ ok: boolean; error?: string; code?: string; installedAt?: string }>;
              installUserLocal: () => Promise<{ ok: boolean; error?: string; code?: string; installedAt?: string }>;
            }
          | undefined;
        if (cli) {
          const result = await cli.install();
          if (!result.ok && result.code === 'denied') {
            // User declined admin. Fall back to user-local — no prompt,
            // wrapper lands at ~/.local/bin/sas. The user will need to
            // add that to PATH themselves, which we tell them clearly.
            setInstallMessage('Admin declined — installing for your account only…');
            const fallback = await cli.installUserLocal();
            if (fallback.ok) {
              setInstallMessage(
                `Installed at ${fallback.installedAt}. ` +
                  `\`~/.local/bin\` isn't on PATH by default — add ` +
                  `\`export PATH="$HOME/.local/bin:$PATH"\` to your shell profile, or ` +
                  `invoke the CLI by full path. You can re-enable the system-wide ` +
                  `install later from Settings → Developer Tools.`
              );
              // Fall through — we're proceeding to the workstation, just
              // with a user-local install instead. Give the user a beat
              // to read the message.
              await new Promise((r) => setTimeout(r, 3500));
            } else {
              setInstallMessage(
                `It was not installed for your account. ${plainError(fallback.error)} ` +
                  `You can retry later from Settings → Developer Tools.`
              );
              setBusy(false);
              return;
            }
          } else if (!result.ok) {
            setInstallMessage(
              `It was not installed. ${plainError(result.error)} You can retry later from Settings → Developer Tools.`
            );
            setBusy(false);
            return;
          }
        }
      } catch (err) {
        console.error('[CompleteStep] CLI install failed:', err);
        setInstallMessage('Install failed. You can retry later from Settings → Developer Tools.');
        setBusy(false);
        return;
      }
    }
    onNext();
  };

  return (
    <div className="flex flex-col items-center justify-center min-h-[420px] text-center px-8 py-10">
      {/* Celebration medallion */}
      <div className="mb-6 p-4 bg-sas-accent/15 border border-sas-accent/40 rounded-full shadow-[0_0_28px_rgba(125,227,180,0.18)]">
        <ArcaneCrest size={48} />
      </div>

      {/* Headline */}
      <h2 className="font-display text-2xl sm:text-3xl text-sas-text tracking-wide mb-3">
        Setup complete!
      </h2>

      <p className="text-sas-muted max-w-md mb-7 leading-relaxed">
        One more step — sign in or create a free account to unlock AI composition.
        Takes 30 seconds, no credit card.
      </p>

      {/* Success checklist */}
      <div className="bg-sas-panel-alt/90 border border-sas-border rounded-md p-4 max-w-md w-full mb-6">
        <div className="space-y-3">
          {/* Audio Engine */}
          <div className="flex items-center gap-3">
            <div className="p-1.5 bg-sas-accent/15 border border-sas-accent/25 rounded-full">
              <Music2 className="w-4 h-4 text-sas-accent" />
            </div>
            <div className="flex items-center gap-2 flex-1">
              <span className="text-sm text-sas-text">Audio Engine</span>
              <CheckCircle className="w-4 h-4 text-sas-accent ml-auto" />
            </div>
          </div>

          {/* Surge XT */}
          <div className="flex items-center gap-3">
            <div className="p-1.5 bg-sas-accent/15 border border-sas-accent/25 rounded-full">
              <Music className="w-4 h-4 text-sas-accent" />
            </div>
            <div className="flex items-center gap-2 flex-1">
              <span className="text-sm text-sas-text">
                {dependencyStatus.surge.pluginsDisabled
                  ? 'Plugins disabled for this launch'
                  : dependencyStatus.surge.builtInDefault
                    ? 'Sound Engine (Simulacrum)'
                    : 'Sound Engine (Surge XT)'}
              </span>
              <CheckCircle className="w-4 h-4 text-sas-accent ml-auto" />
            </div>
          </div>

          {/* Ready */}
          <div className="flex items-center gap-3">
            <div className="p-1.5 bg-sas-accent/15 border border-sas-accent/25 rounded-full">
              <Zap className="w-4 h-4 text-sas-accent" />
            </div>
            <div className="flex items-center gap-2 flex-1">
              <span className="text-sm text-sas-text">Ready to Create</span>
              <CheckCircle className="w-4 h-4 text-sas-accent ml-auto" />
            </div>
          </div>
        </div>
      </div>

      {/* Optional: install the `sas` CLI on PATH */}
      {(IS_MAC || IS_WINDOWS) && (
        <div className="bg-sas-panel-alt/90 border border-sas-border rounded-md p-4 max-w-md w-full mb-6 text-left">
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={installCli}
              onChange={(e) => setInstallCli(e.target.checked)}
              disabled={busy}
              className="mt-1"
            />
            <div className="flex-1">
              <div className="flex items-center gap-2 mb-1">
                <Terminal className="w-4 h-4 text-sas-brass" />
                <span className="text-sm font-medium text-sas-text">
                  Add <code className="font-mono text-sas-accent">sas</code> command to your terminal (recommended)
                </span>
              </div>
              <p className="text-xs text-sas-muted">
                Drives {APP_DISPLAY_NAME} from any terminal — no Node.js required.
                {IS_MAC && <>You&apos;ll see one admin prompt. </>}You can change this later in
                Settings → Developer Tools.
              </p>
            </div>
          </label>
        </div>
      )}

      {installMessage && (
        <p className="text-xs text-sas-muted mb-4 max-w-md">{installMessage}</p>
      )}

      {/* CTA Button */}
      <button
        onClick={handleFinish}
        disabled={busy}
        className="flex items-center gap-2 px-8 py-3 bg-sas-accent text-sas-bg font-semibold rounded-md hover:bg-sas-accent-hover shadow-[0_0_20px_rgba(125,227,180,0.18)] transition-all disabled:opacity-60"
      >
        {busy && <ArcaneSpinner size="xs" />}
        {busy ? 'Installing CLI…' : 'Continue to sign in'}
        <ChevronRight className="w-5 h-5" />
      </button>
    </div>
  );
};

export default CompleteStep;
