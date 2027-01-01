import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { SceneTab } from '../SceneTab';

describe('SceneTab', () => {
  describe('source variant', () => {
    it('renders scene name when sourceSceneName is provided', () => {
      render(<SceneTab variant="source" sourceSceneName="my-scene" />);
      expect(screen.getByText('SELECTED SCENE:')).toBeTruthy();
      expect(screen.getByText('my-scene')).toBeTruthy();
    });

    it('returns null when no sourceSceneName and no onSelectScene', () => {
      const { container } = render(<SceneTab variant="source" />);
      expect(container.firstChild).toBeNull();
    });

    it('renders "SELECT A SCENE" CTA when no sourceSceneName but onSelectScene provided', () => {
      const onSelectScene = jest.fn();
      render(<SceneTab variant="source" onSelectScene={onSelectScene} />);
      expect(screen.getByText('SELECT A SCENE')).toBeTruthy();
    });

    it('fires onSelectScene callback when CTA is clicked', () => {
      const onSelectScene = jest.fn();
      render(<SceneTab variant="source" onSelectScene={onSelectScene} testIdPrefix="test" />);
      fireEvent.click(screen.getByTestId('test-source-cta'));
      expect(onSelectScene).toHaveBeenCalledTimes(1);
    });

    it('fires onSelectScene callback on Enter key', () => {
      const onSelectScene = jest.fn();
      render(<SceneTab variant="source" onSelectScene={onSelectScene} testIdPrefix="test" />);
      fireEvent.keyDown(screen.getByTestId('test-source-cta'), { key: 'Enter' });
      expect(onSelectScene).toHaveBeenCalledTimes(1);
    });

    it('fires onSelectScene callback on Space key', () => {
      const onSelectScene = jest.fn();
      render(<SceneTab variant="source" onSelectScene={onSelectScene} testIdPrefix="test" />);
      fireEvent.keyDown(screen.getByTestId('test-source-cta'), { key: ' ' });
      expect(onSelectScene).toHaveBeenCalledTimes(1);
    });

    it('renders scene name when onSelectScene is provided and hasContract is true', () => {
      const onSelectScene = jest.fn();
      render(<SceneTab variant="source" sourceSceneName="my-scene" onSelectScene={onSelectScene} hasContract={true} />);
      expect(screen.getByText('SELECTED SCENE:')).toBeTruthy();
      expect(screen.getByText('my-scene')).toBeTruthy();
      expect(screen.queryByText('SELECT A SCENE')).toBeNull();
    });

    it('renders "FIRST, CREATE A CHORD PROGRESSION" CTA when scene selected but no contract', () => {
      const onGenerateContract = jest.fn();
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={false} onGenerateContract={onGenerateContract} />
      );
      expect(screen.getByText('FIRST, CREATE A CHORD PROGRESSION')).toBeTruthy();
      expect(screen.queryByText('SELECTED SCENE:')).toBeNull();
    });

    it('fires onGenerateContract callback when contract CTA is clicked', () => {
      const onGenerateContract = jest.fn();
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={false} onGenerateContract={onGenerateContract} testIdPrefix="test" />
      );
      fireEvent.click(screen.getByTestId('test-source-contract-cta'));
      expect(onGenerateContract).toHaveBeenCalledTimes(1);
    });

    it('fires onGenerateContract on Enter key', () => {
      const onGenerateContract = jest.fn();
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={false} onGenerateContract={onGenerateContract} testIdPrefix="test" />
      );
      fireEvent.keyDown(screen.getByTestId('test-source-contract-cta'), { key: 'Enter' });
      expect(onGenerateContract).toHaveBeenCalledTimes(1);
    });

    it('fires onGenerateContract on Space key', () => {
      const onGenerateContract = jest.fn();
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={false} onGenerateContract={onGenerateContract} testIdPrefix="test" />
      );
      fireEvent.keyDown(screen.getByTestId('test-source-contract-cta'), { key: ' ' });
      expect(onGenerateContract).toHaveBeenCalledTimes(1);
    });

    it('shows "SELECTED SCENE:" when hasContract is true even with onGenerateContract', () => {
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={true} onGenerateContract={jest.fn()} />
      );
      expect(screen.getByText('SELECTED SCENE:')).toBeTruthy();
      expect(screen.queryByText('FIRST, CREATE A CHORD PROGRESSION')).toBeNull();
    });

    it('falls back to "SELECTED SCENE:" when no onGenerateContract callback', () => {
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={false} />
      );
      expect(screen.getByText('SELECTED SCENE:')).toBeTruthy();
      expect(screen.queryByText('FIRST, CREATE A CHORD PROGRESSION')).toBeNull();
    });

    it('renders contractSummary next to scene name when provided', () => {
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={true} contractSummary="D minor · 85 BPM" testIdPrefix="test" />
      );
      expect(screen.getByText('my-scene')).toBeTruthy();
      expect(screen.getByTestId('test-contract-summary')).toBeTruthy();
      expect(screen.getByText('D minor · 85 BPM')).toBeTruthy();
    });

    it('does not render contractSummary when not provided', () => {
      render(
        <SceneTab variant="source" sourceSceneName="my-scene" hasContract={true} testIdPrefix="test" />
      );
      expect(screen.queryByTestId('test-contract-summary')).toBeNull();
    });
  });

  describe('target variant', () => {
    it('renders scene name when targetSceneName is provided', () => {
      render(<SceneTab variant="target" targetSceneName="target-scene" />);
      expect(screen.getByText('TARGET')).toBeTruthy();
      expect(screen.getByText('target-scene')).toBeTruthy();
    });

    it('returns null when no targetSceneName', () => {
      const { container } = render(<SceneTab variant="target" />);
      expect(container.firstChild).toBeNull();
    });
  });

  describe('contract prompt caption', () => {
    it('source: renders the generation prompt under the scene name when provided', () => {
      render(
        <SceneTab
          variant="source"
          sourceSceneName="Funky B"
          hasContract={true}
          contractPrompt="Funky Break Beats in Emin"
          testIdPrefix="test"
        />
      );
      const caption = screen.getByTestId('test-contract-prompt');
      expect(caption).toBeTruthy();
      // Full prompt is available on hover via the title, even when the visible text is truncated.
      expect(caption.getAttribute('title')).toBe('Funky Break Beats in Emin');
      expect(caption.textContent).toContain('Funky Break Beats in Emin');
      // The display name still renders alongside the prompt caption.
      expect(screen.getByText('Funky B')).toBeTruthy();
    });

    it('source: renders the prompt caption together with the contract summary', () => {
      render(
        <SceneTab
          variant="source"
          sourceSceneName="Funky B"
          hasContract={true}
          contractSummary="E minor · 120 BPM"
          contractPrompt="Funky Break Beats in Emin"
          testIdPrefix="test"
        />
      );
      expect(screen.getByTestId('test-contract-summary')).toBeTruthy();
      expect(screen.getByTestId('test-contract-prompt')).toBeTruthy();
    });

    it('source: does not render the prompt caption when contractPrompt is absent', () => {
      render(
        <SceneTab variant="source" sourceSceneName="Funky B" hasContract={true} testIdPrefix="test" />
      );
      expect(screen.queryByTestId('test-contract-prompt')).toBeNull();
    });

    it('source: does not render the prompt caption when contractPrompt is whitespace only', () => {
      render(
        <SceneTab
          variant="source"
          sourceSceneName="Funky B"
          hasContract={true}
          contractPrompt="   "
          testIdPrefix="test"
        />
      );
      expect(screen.queryByTestId('test-contract-prompt')).toBeNull();
    });

    it('target: renders the generation prompt under the scene name when provided', () => {
      render(
        <SceneTab
          variant="target"
          targetSceneName="Dark Pad"
          contractPrompt="Dark ambient pads in C minor"
          testIdPrefix="test"
        />
      );
      const caption = screen.getByTestId('test-contract-prompt');
      expect(caption.getAttribute('title')).toBe('Dark ambient pads in C minor');
      expect(screen.getByText('Dark Pad')).toBeTruthy();
    });

    it('target: does not render the prompt caption when contractPrompt is absent', () => {
      render(<SceneTab variant="target" targetSceneName="Dark Pad" testIdPrefix="test" />);
      expect(screen.queryByTestId('test-contract-prompt')).toBeNull();
    });
  });
});
