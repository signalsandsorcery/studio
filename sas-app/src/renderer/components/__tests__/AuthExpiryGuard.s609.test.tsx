/**
 * S-609: the start-up profile check runs on mount even with NO project bound, so a first run's
 * signup gate can show before the Project Selector (it used to wait for `canOperate`).
 */
import React from 'react';
import { render } from '@testing-library/react';

const mockUseBinding = jest.fn();
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => mockUseBinding(),
}));

const mockDispatch = jest.fn((action: unknown) => ({ action, catch: jest.fn() }));
jest.mock('../../store/hooks', () => ({
  useAppDispatch: () => mockDispatch,
}));

const mockFetchUserProfile = jest.fn(() => ({ type: 'auth/fetchUserProfile' }));
jest.mock('../../store/slices/authSlice', () => ({
  fetchUserProfile: () => mockFetchUserProfile(),
  clearClerkUser: () => ({ type: 'auth/clearClerkUser' }),
}));

import { AuthExpiryGuard } from '../AuthExpiryGuard';

describe('AuthExpiryGuard (S-609)', () => {
  let onAuthExpired: jest.Mock;
  beforeEach(() => {
    jest.clearAllMocks();
    onAuthExpired = jest.fn(() => () => undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).electronAPI = { gateway: { onAuthExpired } };
  });

  it('checks the profile on mount with no project bound (first run)', () => {
    mockUseBinding.mockReturnValue({ canOperate: false });
    render(<AuthExpiryGuard />);
    expect(mockFetchUserProfile).toHaveBeenCalledTimes(1);
    expect(mockDispatch).toHaveBeenCalledWith({ type: 'auth/fetchUserProfile' });
    // the runtime expiry listener (it toasts "Session Expired") still waits for a project
    expect(onAuthExpired).not.toHaveBeenCalled();
  });

  it('checks once: binding a project later does not re-run the start-up check', () => {
    mockUseBinding.mockReturnValue({ canOperate: false });
    const { rerender } = render(<AuthExpiryGuard />);
    mockUseBinding.mockReturnValue({ canOperate: true });
    rerender(<AuthExpiryGuard />);
    expect(mockFetchUserProfile).toHaveBeenCalledTimes(1);
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
  });
});
