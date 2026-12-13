/**
 * SceneMeterSelect — the Contract panel's Meter control (Migration 078).
 *
 * Pins the P7 visible-enable contract:
 *  - renders ALL 11 curated meters as options (per-option testids)
 *  - reflects the scene's current meter as the select value
 *  - unlocked: picking a meter fires onChange with the new value
 *  - locked (scene has tracks — the Bars picker's exact lock): select is
 *    disabled with the 🔒 treatment, and clicking the row raises the
 *    "Meter Locked" toast instead of firing onChange
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { SceneMeterSelect } from '../SceneMeterSelect';
import { ALLOWED_TIME_SIGNATURES } from '../../../shared/utils/time-signature';

type MockToast = {
  success: jest.Mock;
  error: jest.Mock;
  warning: jest.Mock;
  info: jest.Mock;
};

function installMockToast(): MockToast {
  const toast: MockToast = {
    success: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
  };
  (window as unknown as { toast?: MockToast }).toast = toast;
  return toast;
}

afterEach(() => {
  delete (window as unknown as { toast?: MockToast }).toast;
});

describe('SceneMeterSelect', () => {
  it('renders all 11 curated meters as options', () => {
    render(<SceneMeterSelect value="4/4" locked={false} onChange={jest.fn()} />);

    const select = screen.getByTestId('scene-timesig-select') as HTMLSelectElement;
    expect(select.querySelectorAll('option')).toHaveLength(11);
    expect(ALLOWED_TIME_SIGNATURES).toHaveLength(11);
    for (const ts of ALLOWED_TIME_SIGNATURES) {
      const option = screen.getByTestId(`scene-timesig-option-${ts}`) as HTMLOptionElement;
      expect(option.value).toBe(ts);
      expect(option.textContent).toBe(ts);
    }
  });

  it('reflects the scene meter as the select value', () => {
    render(<SceneMeterSelect value="6/8" locked={false} onChange={jest.fn()} />);
    expect((screen.getByTestId('scene-timesig-select') as HTMLSelectElement).value).toBe('6/8');
  });

  it('fires onChange with the newly picked meter when unlocked', () => {
    const onChange = jest.fn();
    render(<SceneMeterSelect value="4/4" locked={false} onChange={onChange} />);

    fireEvent.change(screen.getByTestId('scene-timesig-select'), { target: { value: '3/4' } });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('3/4');
  });

  it('disables the select and shows the 🔒 when locked', () => {
    render(<SceneMeterSelect value="4/4" locked={true} onChange={jest.fn()} />);

    const select = screen.getByTestId('scene-timesig-select') as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.className).toContain('cursor-not-allowed');
    expect(screen.getByTitle('Delete tracks to unlock').textContent).toBe('🔒');
  });

  it('hides the 🔒 when unlocked', () => {
    render(<SceneMeterSelect value="4/4" locked={false} onChange={jest.fn()} />);
    expect(screen.queryByTitle('Delete tracks to unlock')).toBeNull();
    expect((screen.getByTestId('scene-timesig-select') as HTMLSelectElement).disabled).toBe(false);
  });

  it('raises the Meter Locked toast on a locked click (and never onChange)', () => {
    const toast = installMockToast();
    const onChange = jest.fn();
    render(<SceneMeterSelect value="4/4" locked={true} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('scene-timesig-row'));

    expect(toast.warning).toHaveBeenCalledWith(
      'Meter Locked',
      'Delete all tracks in this scene to change the meter'
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not toast on click while unlocked', () => {
    const toast = installMockToast();
    render(<SceneMeterSelect value="4/4" locked={false} onChange={jest.fn()} />);

    fireEvent.click(screen.getByTestId('scene-timesig-row'));

    expect(toast.warning).not.toHaveBeenCalled();
  });
});
