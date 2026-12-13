/**
 * ImportSamplesButton Component
 *
 * A button component that triggers sample import from a directory.
 * Opens a native folder picker and sends the selected path to the backend for import.
 */

import React, { useState, useCallback } from 'react';

export interface ImportSamplesButtonProps {
  /** Called after successful import with the result */
  onImportComplete?: (result: ImportResult) => void;
  /** Whether the button is disabled */
  disabled?: boolean;
}

export interface ImportResult {
  success: boolean;
  imported: number;
  skipped: number;
  errors: Array<{ file: string; error: string }>;
}

export const ImportSamplesButton: React.FC<ImportSamplesButtonProps> = ({
  onImportComplete,
  disabled = false,
}) => {
  const [isImporting, setIsImporting] = useState(false);

  const handleClick = useCallback(async (): Promise<void> => {
    if (disabled || isImporting) return;

    try {
      // Open directory picker
      const selectedPath = await window.electronAPI.invoke(
        'dialog:select-directory',
        {
          title: 'Select Samples Folder',
          buttonLabel: 'Import',
        }
      );

      if (!selectedPath) {
        // User cancelled
        return;
      }

      setIsImporting(true);

      // Import samples from selected directory
      const result = await window.electronAPI.invoke(
        'sample-library:import-directory',
        selectedPath
      ) as ImportResult & { error?: string };

      if (onImportComplete) {
        onImportComplete(result);
      }

      // Show summary message
      if (result.success) {
        console.log('[ImportSamplesButton] Import complete:', {
          imported: result.imported,
          skipped: result.skipped,
          errors: result.errors.length,
        });
      } else {
        console.error('[ImportSamplesButton] Import failed:', result.error);
      }
    } catch (error) {
      console.error('[ImportSamplesButton] Error during import:', error);
    } finally {
      setIsImporting(false);
    }
  }, [disabled, isImporting, onImportComplete]);

  return (
    <button
      data-testid="import-samples-button"
      onClick={handleClick}
      disabled={disabled || isImporting}
      className={`px-2 py-0.5 text-[10px] uppercase tracking-wide rounded-sm border transition-colors ${
        disabled || isImporting
          ? 'text-sas-muted/50 border-sas-border/50 cursor-not-allowed'
          : 'text-sas-muted hover:text-sas-accent border-sas-border hover:border-sas-accent'
      }`}
      title={isImporting ? 'Importing...' : 'Import samples from folder'}
    >
      {isImporting ? 'Importing...' : 'Import'}
    </button>
  );
};

export default ImportSamplesButton;
