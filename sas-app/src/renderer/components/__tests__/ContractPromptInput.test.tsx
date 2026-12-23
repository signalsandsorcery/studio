/**
 * Unit tests for ContractPromptInput component
 *
 * Tests the AI prompt input with:
 * - Basic rendering
 * - Locked state (disables input and shows correct placeholder)
 * - Loading state (shows spinner and disables submit)
 * - Form submission (calls onSubmit with trimmed prompt)
 * - Empty prompt handling
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ContractPromptInput } from '../ContractPromptInput';

describe('ContractPromptInput', () => {
  const defaultProps = {
    isLocked: false,
    isGenerating: false,
    onSubmit: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Rendering', () => {
    it('should render the input and button', () => {
      render(<ContractPromptInput {...defaultProps} />);

      expect(screen.getByTestId('contract-prompt-input')).toBeTruthy();
      expect(screen.getByTestId('contract-prompt-submit')).toBeTruthy();
    });

    it('should render with correct placeholder when not locked', () => {
      render(<ContractPromptInput {...defaultProps} />);

      const input = screen.getByTestId('contract-prompt-input');
      expect(input.getAttribute('placeholder')).toBe('Describe the mood (e.g., "slow dark jazz")');
    });

    it('should render Generate button text', () => {
      render(<ContractPromptInput {...defaultProps} />);

      expect(screen.getByText('Generate')).toBeTruthy();
    });
  });

  describe('Locked state', () => {
    it('should disable input when locked', () => {
      render(<ContractPromptInput {...defaultProps} isLocked={true} />);

      const input = screen.getByTestId('contract-prompt-input') as HTMLInputElement;
      expect(input.disabled).toBe(true);
    });

    it('should disable submit button when locked', () => {
      render(<ContractPromptInput {...defaultProps} isLocked={true} />);

      const button = screen.getByTestId('contract-prompt-submit') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it('should show locked placeholder when locked', () => {
      render(<ContractPromptInput {...defaultProps} isLocked={true} />);

      const input = screen.getByTestId('contract-prompt-input');
      expect(input.getAttribute('placeholder')).toBe('Delete tracks to unlock');
    });
  });

  describe('Loading state', () => {
    it('should disable input when generating', () => {
      render(<ContractPromptInput {...defaultProps} isGenerating={true} />);

      const input = screen.getByTestId('contract-prompt-input') as HTMLInputElement;
      expect(input.disabled).toBe(true);
    });

    it('should disable submit button when generating', () => {
      render(<ContractPromptInput {...defaultProps} isGenerating={true} />);

      const button = screen.getByTestId('contract-prompt-submit') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it('should show spinner when generating', () => {
      render(<ContractPromptInput {...defaultProps} isGenerating={true} />);

      // Look for the spinner SVG (has animate-spin class)
      const button = screen.getByTestId('contract-prompt-submit');
      const spinner = button.querySelector('svg.animate-spin');
      expect(spinner).toBeTruthy();
    });
  });

  describe('Form submission', () => {
    it('should call onSubmit with trimmed prompt when form is submitted', async () => {
      const onSubmit = jest.fn().mockResolvedValue(undefined);
      render(<ContractPromptInput {...defaultProps} onSubmit={onSubmit} />);

      const input = screen.getByTestId('contract-prompt-input');
      const button = screen.getByTestId('contract-prompt-submit');

      fireEvent.change(input, { target: { value: '  slow dark jazz  ' } });
      fireEvent.click(button);

      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledWith('slow dark jazz');
        expect(onSubmit).toHaveBeenCalledTimes(1);
      });
    });

    it('should clear input after successful submission', async () => {
      const onSubmit = jest.fn().mockResolvedValue(undefined);
      render(<ContractPromptInput {...defaultProps} onSubmit={onSubmit} />);

      const input = screen.getByTestId('contract-prompt-input') as HTMLInputElement;

      fireEvent.change(input, { target: { value: 'upbeat pop' } });
      fireEvent.click(screen.getByTestId('contract-prompt-submit'));

      await waitFor(() => {
        expect(input.value).toBe('');
      });
    });

    it('should not call onSubmit with empty prompt', async () => {
      const onSubmit = jest.fn().mockResolvedValue(undefined);
      render(<ContractPromptInput {...defaultProps} onSubmit={onSubmit} />);

      const button = screen.getByTestId('contract-prompt-submit');
      fireEvent.click(button);

      await waitFor(() => {
        expect(onSubmit).not.toHaveBeenCalled();
      });
    });

    it('should not call onSubmit with whitespace-only prompt', async () => {
      const onSubmit = jest.fn().mockResolvedValue(undefined);
      render(<ContractPromptInput {...defaultProps} onSubmit={onSubmit} />);

      const input = screen.getByTestId('contract-prompt-input');

      fireEvent.change(input, { target: { value: '   ' } });
      fireEvent.click(screen.getByTestId('contract-prompt-submit'));

      await waitFor(() => {
        expect(onSubmit).not.toHaveBeenCalled();
      });
    });

    it('should disable submit button when input is empty', () => {
      render(<ContractPromptInput {...defaultProps} />);

      const button = screen.getByTestId('contract-prompt-submit') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it('should enable submit button when input has content', () => {
      render(<ContractPromptInput {...defaultProps} />);

      const input = screen.getByTestId('contract-prompt-input');
      const button = screen.getByTestId('contract-prompt-submit') as HTMLButtonElement;

      fireEvent.change(input, { target: { value: 'test' } });

      expect(button.disabled).toBe(false);
    });

    it('the Enter that takes a word from an input method (Japanese, Chinese) submits nothing; the next one does', async () => {
      const onSubmit = jest.fn().mockResolvedValue(undefined);
      render(<ContractPromptInput {...defaultProps} onSubmit={onSubmit} />);
      const input = screen.getByTestId('contract-prompt-input');
      fireEvent.change(input, { target: { value: '静かなジャズ' } });
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
      fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 }); // Safari
      await waitFor(() => expect((input as HTMLInputElement).value).toBe('静かなジャズ'));
      expect(onSubmit).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    });

    it('should submit on Enter key press', async () => {
      const onSubmit = jest.fn().mockResolvedValue(undefined);
      render(<ContractPromptInput {...defaultProps} onSubmit={onSubmit} />);

      const input = screen.getByTestId('contract-prompt-input');

      fireEvent.change(input, { target: { value: 'fast electronic' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledWith('fast electronic');
      });
    });
  });

  describe('Combined states', () => {
    it('should prioritize locked over generating for placeholder', () => {
      render(<ContractPromptInput {...defaultProps} isLocked={true} isGenerating={true} />);

      const input = screen.getByTestId('contract-prompt-input');
      expect(input.getAttribute('placeholder')).toBe('Delete tracks to unlock');
    });

    it('should be disabled when both locked and generating', () => {
      render(<ContractPromptInput {...defaultProps} isLocked={true} isGenerating={true} />);

      const input = screen.getByTestId('contract-prompt-input') as HTMLInputElement;
      const button = screen.getByTestId('contract-prompt-submit') as HTMLButtonElement;

      expect(input.disabled).toBe(true);
      expect(button.disabled).toBe(true);
    });
  });
});
