import React from 'react';
import { Wand2, ChevronRight } from 'lucide-react';
import { WizardStepProps } from './types';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';

export const WelcomeStep: React.FC<WizardStepProps> = ({ onNext }) => {
  return (
    <div className="flex flex-col items-center justify-center min-h-[400px] text-center px-8 py-8">
      {/* Logo/Icon */}
      <div className="mb-8 p-6 bg-sas-accent/20 rounded-full">
        <Wand2 className="w-16 h-16 text-sas-accent" />
      </div>

      {/* Headline */}
      <h1 className="text-3xl font-bold text-sas-text mb-3">
        Welcome to {APP_DISPLAY_NAME}
      </h1>

      {/* Value prop — what the app actually does */}
      <p className="text-lg text-sas-muted max-w-md mb-2">
        A generative audio workstation. Compose loops and scenes with AI,
        then arrange them into songs.
      </p>

      {/* Pricing clarity up front */}
      <p className="text-sas-accent text-xs font-mono uppercase tracking-wider mb-8">
        Free to try — no credit card required
      </p>

      {/* What to expect */}
      <div className="bg-sas-panel-alt border border-sas-border rounded-lg p-4 mb-8 max-w-md text-left">
        <p className="text-sm text-sas-muted mb-3">First, we&apos;ll make sure everything is installed:</p>
        <ul className="text-sm text-sas-text space-y-2">
          <li className="flex items-center gap-2">
            <span className="w-1.5 h-1.5 bg-sas-accent rounded-full"></span>
            Audio Engine
          </li>
          <li className="flex items-center gap-2">
            <span className="w-1.5 h-1.5 bg-sas-accent rounded-full"></span>
            Sound Engine (Surge XT)
          </li>
          <li className="flex items-center gap-2">
            <span className="w-1.5 h-1.5 bg-sas-accent rounded-full"></span>
            Network Connection
          </li>
        </ul>
      </div>

      {/* CTA Button */}
      <button
        onClick={onNext}
        className="flex items-center gap-2 px-8 py-3 bg-sas-accent text-sas-bg font-semibold rounded-lg hover:bg-sas-accent-soft transition-colors"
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
