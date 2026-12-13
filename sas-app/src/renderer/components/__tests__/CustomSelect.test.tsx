/**
 * CustomSelect — DOM-based dropdown that replaces the native <select> so an
 * open menu survives the page repaints (100–200ms performance-deck polls) that
 * dismiss a macOS native <select> popup. These tests pin the behaviour the
 * wizard relies on: open/close, selection, outside-dismiss, keyboard nav, and
 * the core guarantee that it is NOT a native <select>.
 */

import React, { useState } from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { CustomSelect, type CustomSelectOption } from '../CustomSelect';

const OPTIONS: CustomSelectOption[] = [
  { value: 'skip', label: '— skip —' },
  { value: 'bass', label: 'bass' },
  { value: 'kicks', label: 'kicks' },
  { value: 'snares', label: 'snares' },
];

/** Controlled wrapper so a selection actually updates the displayed value. */
function Harness({ initial = 'bass' }: { initial?: string }): JSX.Element {
  const [v, setV] = useState(initial);
  return <CustomSelect value={v} options={OPTIONS} onChange={setV} ariaLabel="Role" />;
}

const trigger = (): HTMLElement => screen.getByRole('button', { name: 'Role' });

describe('CustomSelect', () => {
  it('renders as a DOM control, not a native <select>', () => {
    const { container } = render(
      <CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />,
    );
    // The whole point: no OS-drawn <select> popup to be dismissed by repaints.
    expect(container.querySelector('select')).toBeNull();
    expect(trigger()).toBeTruthy();
  });

  it('shows the selected option label on the trigger', () => {
    render(<CustomSelect value="kicks" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    expect(trigger().textContent).toContain('kicks');
  });

  it('is closed initially (no listbox, aria-expanded=false)', () => {
    render(<CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('opens on click and lists every option', () => {
    render(<CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    fireEvent.click(trigger());
    const listbox = screen.getByRole('listbox');
    expect(within(listbox).getAllByRole('option')).toHaveLength(OPTIONS.length);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
  });

  it('marks the current value as aria-selected', () => {
    render(<CustomSelect value="kicks" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    fireEvent.click(trigger());
    expect(screen.getByRole('option', { selected: true }).textContent).toContain('kicks');
  });

  it('calls onChange and closes when an option is clicked', () => {
    const onChange = jest.fn();
    render(<CustomSelect value="bass" options={OPTIONS} onChange={onChange} ariaLabel="Role" />);
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('option', { name: 'snares' }));
    expect(onChange).toHaveBeenCalledWith('snares');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('reflects the new value on the trigger after a selection (controlled round-trip)', () => {
    render(<Harness initial="bass" />);
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('option', { name: 'kicks' }));
    expect(trigger().textContent).toContain('kicks');
  });

  it('toggles closed when the trigger is clicked again', () => {
    render(<CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    fireEvent.click(trigger());
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.click(trigger());
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('closes on an outside mousedown without selecting', () => {
    const onChange = jest.fn();
    render(
      <div>
        <button>outside</button>
        <CustomSelect value="bass" options={OPTIONS} onChange={onChange} ariaLabel="Role" />
      </div>,
    );
    fireEvent.click(trigger());
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.mouseDown(screen.getByText('outside'));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('closes on Escape', () => {
    render(<CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    fireEvent.click(trigger());
    fireEvent.keyDown(trigger(), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('stays open while its own option list scrolls', () => {
    // The wizard's role menu (≈24 drum roles) is scrollable — scrolling it must
    // NOT dismiss it, even though we close on ancestor scroll.
    render(<CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    fireEvent.click(trigger());
    fireEvent.scroll(screen.getByRole('listbox'));
    expect(screen.queryByRole('listbox')).toBeTruthy();
  });

  it('closes when an ancestor scroll container moves', () => {
    render(<CustomSelect value="bass" options={OPTIONS} onChange={() => {}} ariaLabel="Role" />);
    fireEvent.click(trigger());
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.scroll(window);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('supports keyboard: ArrowDown opens, ArrowDown moves, Enter selects', () => {
    const onChange = jest.fn();
    render(<CustomSelect value="bass" options={OPTIONS} onChange={onChange} ariaLabel="Role" />);
    fireEvent.keyDown(trigger(), { key: 'ArrowDown' }); // opens; active = selected (bass, idx 1)
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(trigger(), { key: 'ArrowDown' }); // active → kicks (idx 2)
    fireEvent.keyDown(trigger(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('kicks');
  });

  it('does nothing when disabled', () => {
    const onChange = jest.fn();
    render(
      <CustomSelect value="bass" options={OPTIONS} onChange={onChange} ariaLabel="Role" disabled />,
    );
    fireEvent.click(trigger());
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
