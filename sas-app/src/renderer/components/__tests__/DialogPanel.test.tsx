import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DialogPanel } from '../DialogPanel';
import { ProjectNameModal } from '../ProjectNameModal';
import { ownsEscape } from '../../hooks/useModalEscape';

const tab = (shiftKey = false): boolean => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', shiftKey });
const button = (name: string): HTMLElement => screen.getByRole('button', { name });

describe('the keyboard in the dialogs of a project', () => {
  it('stays in the dialog, and goes back to what opened it', () => {
    const page = (open: boolean): React.ReactElement => (
      <><button>Behind</button>{open && <DialogPanel><button>First</button><button>Last</button></DialogPanel>}</>
    );
    const { rerender } = render(page(false));
    button('Behind').focus();
    rerender(page(true));
    button('Last').focus();
    tab();
    expect(document.activeElement).toBe(button('First'));
    tab(true);
    expect(document.activeElement).toBe(button('Last'));
    rerender(page(false));
    expect(document.activeElement).toBe(button('Behind'));
  });

  it('with two dialogs open, Tab from nowhere goes into the upper one', () => {
    const page = (upper: boolean): React.ReactElement => (
      <><DialogPanel><button>In the list</button></DialogPanel>{upper && <DialogPanel><button>In the question</button></DialogPanel>}</>
    );
    const { rerender } = render(page(false));
    rerender(page(true));
    (document.activeElement as HTMLElement).blur();
    tab();
    expect(document.activeElement).toBe(button('In the question'));
    rerender(page(false));
    (document.activeElement as HTMLElement).blur();
    tab();
    expect(document.activeElement).toBe(button('In the list'));
  });

  it('the window for a name keeps Tab, and starts in the field', () => {
    jest.useFakeTimers();
    try {
      render(<><button>Behind</button><ProjectNameModal isOpen mode="rename" initialName="Dusk" onSubmit={jest.fn()} onCancel={jest.fn()} /></>);
      act(() => { jest.advanceTimersByTime(20); });
      expect(document.activeElement).toBe(screen.getByTestId('rename-project-name-input'));
      button('Cancel').focus(); // the last one that can be pressed: the name is unchanged
      tab();
      expect(document.activeElement).toBe(button('Close'));
    } finally {
      jest.useRealTimers();
    }
  });

  it('Escape belongs to a field that has its own use for it, and to a question above the list', () => {
    const { rerender } = render(<><input aria-label="name" data-own-escape /><input aria-label="search" /></>);
    expect(ownsEscape(screen.getByLabelText('name'))).toBe(true);
    expect(ownsEscape(screen.getByLabelText('search'))).toBe(false);
    rerender(<><input aria-label="search" /><div role="dialog" data-own-escape /></>);
    expect(ownsEscape(screen.getByLabelText('search'))).toBe(true);
  });
});
