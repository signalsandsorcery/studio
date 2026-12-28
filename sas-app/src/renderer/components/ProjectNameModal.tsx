import React, { useEffect, useRef, useState } from 'react';

export interface ProjectNameModalProps {
  isOpen: boolean;
  mode: 'create' | 'rename';
  initialName?: string;
  isSubmitting?: boolean;
  error?: string | null;
  onSubmit: (name: string) => void | Promise<void>;
  onCancel: () => void;
}

export const ProjectNameModal: React.FC<ProjectNameModalProps> = ({
  isOpen,
  mode,
  initialName = '',
  isSubmitting = false,
  error = null,
  onSubmit,
  onCancel,
}) => {
  const [name, setName] = useState(initialName);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName(mode === 'create' ? '' : initialName);
    const timer = window.setTimeout(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      if (mode === 'rename' && input.value) {
        input.select();
      }
    }, 10);
    return () => window.clearTimeout(timer);
  }, [isOpen, mode, initialName]);

  if (!isOpen) return null;

  const trimmed = name.trim();
  const canSubmit =
    !isSubmitting &&
    trimmed.length > 0 &&
    (mode === 'create' || trimmed !== initialName.trim());

  const handleFormSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!canSubmit) return;
    void onSubmit(trimmed);
  };

  const title = mode === 'create' ? 'New Project' : 'Rename Project';
  const subtitle =
    mode === 'create'
      ? 'Give your project a name before starting.'
      : 'Enter a new name for this project.';
  const submitLabel =
    mode === 'create'
      ? isSubmitting
        ? 'Creating…'
        : 'Create Project'
      : isSubmitting
        ? 'Saving…'
        : 'Rename';

  return (
    <div
      className="fixed inset-0 z-[120] bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
      data-testid={mode === 'create' ? 'new-project-modal' : 'rename-project-modal'}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) {
          onCancel();
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !isSubmitting) {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <form
        onSubmit={handleFormSubmit}
        className="w-full max-w-md rounded-2xl sm:rounded-md bg-sas-panel border border-sas-border shadow-2xl p-5 flex flex-col gap-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold font-mono uppercase tracking-wider text-sas-text">
              {title}
            </h2>
            <p className="text-xs text-sas-muted mt-0.5">{subtitle}</p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            aria-label="Close"
            className="w-8 h-8 flex items-center justify-center rounded-full sm:rounded-sm text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="sas-project-name-input"
            className="text-[11px] font-mono uppercase tracking-wider text-sas-muted"
          >
            Project Name
          </label>
          <input
            ref={inputRef}
            id="sas-project-name-input"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={isSubmitting}
            maxLength={120}
            autoComplete="off"
            placeholder="e.g. Midnight Acid, Velvet Chords…"
            data-testid={mode === 'create' ? 'new-project-name-input' : 'rename-project-name-input'}
            className="sas-input w-full px-3.5 py-2.5 text-base sm:text-sm font-mono rounded-xl sm:rounded-sm"
          />
          {error && (
            <p className="text-xs text-sas-danger font-mono mt-0.5" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            data-testid={mode === 'create' ? 'new-project-cancel-button' : 'rename-project-cancel-button'}
            className="min-h-[44px] sm:min-h-[36px] px-4 py-2 text-xs font-mono rounded-xl sm:rounded-sm border border-sas-border bg-sas-panel-alt text-sas-muted hover:text-sas-text transition-colors disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            data-testid={mode === 'create' ? 'new-project-submit-button' : 'rename-project-submit-button'}
            className="min-h-[44px] sm:min-h-[36px] px-5 py-2 text-xs font-mono font-bold rounded-xl sm:rounded-sm border border-sas-accent bg-sas-accent text-sas-bg hover:brightness-110 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
};

export default ProjectNameModal;
