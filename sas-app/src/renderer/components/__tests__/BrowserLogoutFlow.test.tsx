import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import authReducer from '../../store/slices/authSlice';
import TitleBar from '../TitleBar';

function loadFreshShim() {
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;
  delete win.__SAS_CLERK_LOGOUT__;

  const shimPath = path.resolve(__dirname, '../../services/browserElectronApiShim.ts');
  const raw = fs.readFileSync(shimPath, 'utf8').replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(raw, {
    fileName: shimPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });

  const shimDir = path.dirname(shimPath);
  const jestRequire = (id: string): unknown =>
    id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(jestRequire, cjsModule, cjsExports);
  return win.electronAPI as {
    auth: { hasToken: () => Promise<{ success: boolean; hasToken: boolean }> };
  };
}

describe('Browser mode full Logout flow (TitleBar green dot -> Logout)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
    delete win.__SAS_CLERK_GET_TOKEN__;
    delete win.__SAS_CLERK_LOGOUT__;
    delete win.Clerk;
    jest.restoreAllMocks();
  });

  it('clears cached token, calls Clerk.signOut(), resets clerkUser to null, and shows Sign up / Sign in', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const api = loadFreshShim();

    localStorage.setItem('sas-auth_token', JSON.stringify('tok-secret-123'));
    const signOutMock = jest.fn(async () => {});
    (window as unknown as { Clerk: { signOut: () => Promise<void> } }).Clerk = {
      signOut: signOutMock,
    };

    expect((await api.auth.hasToken()).hasToken).toBe(true);

    const store = configureStore({
      reducer: { auth: authReducer },
      preloadedState: {
        auth: {
          clerkUser: {
            id: 'usr_1',
            email: 'steve@example.com',
            firstName: 'Steve',
            lastName: null,
            plan: 'pro',
            tokenBalance: 1000,
          },
          isAuthenticated: true,
          isAuthenticating: false,
          authState: 'authenticated',
          needsLoginAttention: false,
          loginError: null,
          error: null,
        } as never,
      },
    });

    render(
      <Provider store={store}>
        <TitleBar />
      </Provider>,
    );

    expect(screen.queryByText('Sign up / Sign in')).toBeNull();

    // Click green dot menu trigger (has title="steve@example.com")
    fireEvent.click(screen.getByTitle('steve@example.com'));
    const logoutBtn = screen.getByRole('button', { name: 'Logout' });
    fireEvent.click(logoutBtn);

    await waitFor(() => {
      expect(screen.getByText('Sign up / Sign in')).toBeTruthy();
    });

    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('sas-auth_token')).toBeNull();
    expect((await api.auth.hasToken()).hasToken).toBe(false);
    expect(store.getState().auth.clerkUser).toBeNull();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('signs out in-place in browserClerkLoader.ts without redirectUrl reload loop', () => {
    const loaderSrc = fs.readFileSync(
      path.resolve(__dirname, '../../services/browserClerkLoader.ts'),
      'utf8',
    );
    expect(loaderSrc).toContain('await clerk.signOut();');
    expect(loaderSrc).not.toContain('clerk.signOut({ redirectUrl:');
  });
});
