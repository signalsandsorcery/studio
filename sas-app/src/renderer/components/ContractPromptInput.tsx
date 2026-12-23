/**
 * ContractPromptInput Component
 *
 * A text input that allows users to describe musical characteristics
 * (e.g., "slow dark jazz") and have the LLM generate appropriate
 * BPM, key, and chord progression settings.
 */

import React, { useState, useCallback } from 'react';
import { isComposingKey } from '../services/edit-command-router';

/**
 * Loading spinner SVG component
 */
const LoadingSpinner: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    className={`animate-spin ${className || ''}`}
    xmlns="http://www.w3.org/2000/svg"
    fill="none"
    viewBox="0 0 24 24"
  >
    <circle
      className="opacity-25"
      cx="12"
      cy="12"
      r="10"
      stroke="currentColor"
      strokeWidth="4"
    />
    <path
      className="opacity-75"
      fill="currentColor"
      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
    />
  </svg>
);

export interface ContractPromptInputProps {
  /** Whether the input is locked (tracks exist) */
  isLocked: boolean;
  /** Whether a generation is in progress */
  isGenerating: boolean;
  /** Callback when the user submits a prompt */
  onSubmit: (prompt: string) => Promise<void>;
}

export const ContractPromptInput: React.FC<ContractPromptInputProps> = ({
  isLocked,
  isGenerating,
  onSubmit,
}) => {
  const [inputValue, setInputValue] = useState('');

  const handleSubmit = useCallback(async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const trimmedPrompt = inputValue.trim();
    if (!trimmedPrompt || isLocked || isGenerating) {
      return;
    }
    await onSubmit(trimmedPrompt);
    // Clear input after successful submission
    setInputValue('');
  }, [inputValue, isLocked, isGenerating, onSubmit]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(e.nativeEvent)) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const form = e.currentTarget.form;
      if (form) {
        form.requestSubmit();
      }
    }
  }, []);

  const isDisabled = isLocked || isGenerating;
  const placeholder = isLocked
    ? 'Delete tracks to unlock'
    : 'Describe the mood (e.g., "slow dark jazz")';

  return (
    <form onSubmit={handleSubmit} className="mb-2 w-full min-w-0">
      <div className="flex gap-2 min-w-0">
        <input
          type="text"
          enterKeyHint="send"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          disabled={isDisabled}
          data-testid="contract-prompt-input"
          className={`flex-1 min-w-0 px-2 py-1.5 sm:py-1 text-base sm:text-xs rounded-sm border transition-colors ${
            isDisabled
              ? 'bg-sas-panel border-sas-border text-sas-muted cursor-not-allowed'
              : 'bg-sas-panel-alt border-sas-border text-sas-text placeholder-sas-muted/60 focus:border-sas-accent focus:outline-none'
          }`}
        />
        <button
          type="submit"
          disabled={isDisabled || !inputValue.trim()}
          data-testid="contract-prompt-submit"
          className={`shrink-0 min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-3 py-1.5 sm:py-1 text-xs font-medium rounded-sm border transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
            isDisabled || !inputValue.trim()
              ? 'bg-sas-panel border-sas-border text-sas-muted cursor-not-allowed'
              : 'bg-sas-accent border-sas-accent text-sas-bg hover:bg-sas-accent/80'
          }`}
        >
          {isGenerating ? (
            <>
              <LoadingSpinner className="w-3 h-3" />
              <span>...</span>
            </>
          ) : (
            'Generate'
          )}
        </button>
      </div>
    </form>
  );
};

export default ContractPromptInput;
