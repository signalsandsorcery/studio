import React from 'react';
import { ChevronRight } from 'lucide-react';
import { WizardStepProps } from './types';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import { ArcaneCrest } from '../ArcaneSpinner';

export const WelcomeStep: React.FC<WizardStepProps> = ({ onNext }) => {
  return (
    <div className="flex flex-col items-center justify-center min-h-[420px] text-center px-8 py-9">
      {/* Engraved Astrolabe Medallion */}
      <div className="mb-6 p-4 bg-sas-panel-alt/90 border border-sas-brass/35 rounded-full shadow-[0_0_28px_rgba(224,169,88,0.14)]">
        <ArcaneCrest size={52} />
      </div>

      {/* Headline — keep contiguous text node for SetupWizard tests */}
      <h1 className="font-display text-2xl sm:text-3xl text-sas-text tracking-wide mb-3">
        Welcome to {APP_DISPLAY_NAME}
      </h1>

      {/* Value prop — what the app actually does */}
      <p className="text-base text-sas-muted max-w-md mb-2 leading-relaxed">
        A generative audio workstation. Compose loops and scenes with AI,
        then arrange them into songs.
      </p>

      {/* Pricing clarity up front */}
      <p className="text-sas-brass text-[11px] font-mono uppercase tracking-[0.18em] mb-7">
        Free to try — no credit card required
      </p>

      {/* What to expect */}
      <div className="bg-sas-panel-alt/90 border border-sas-border rounded-md p-4 mb-7 max-w-md w-full text-left shadow-inner">
        <p className="text-xs font-mono uppercase tracking-wider text-sas-muted mb-3">
          First, we&apos;ll make sure everything is installed:
        </p>
        <ul className="text-sm text-sas-text space-y-2">
          <li className="flex items-center gap-2.5">
            <span className="text-[10px] text-sas-brass" aria-hidden="true">✦</span>
            Audio Engine
          </li>
          <li className="flex items-center gap-2.5">
            <span className="text-[10px] text-sas-brass" aria-hidden="true">✦</span>
            Sound Engine (Surge XT)
          </li>
          <li className="flex items-center gap-2.5">
            <span className="text-[10px] text-sas-brass" aria-hidden="true">✦</span>
            Network Connection
          </li>
        </ul>
      </div>

      {/* CTA Button */}
      <button
        onClick={onNext}
        className="flex items-center gap-2 px-8 py-3 bg-sas-accent text-sas-bg font-semibold rounded-md hover:bg-sas-accent-hover shadow-[0_0_20px_rgba(125,227,180,0.18)] transition-all"
      >
        Let&apos;s Go
        <ChevronRight className="w-5 h-5" />
      </button>

      {/* Reassurance text */}
      <p className="text-xs text-sas-muted mt-4">
        If something&apos;s already installed, we&apos;ll skip right past it
      </p>
    </div>
  );
};

export default WelcomeStep;
