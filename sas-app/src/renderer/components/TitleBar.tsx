import React, { useState, useEffect, useRef } from 'react';
import { useAppSelector, useAppDispatch } from '../store/hooks';
import { loginWithClerk, logoutFromClerk } from '../store/slices/authSlice';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { BrowserDiagnosticsToggle } from './BrowserDiagnosticsToggle';
import { ArcaneCrest } from './ArcaneSpinner';

const TitleBar: React.FC = () => {
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
  const dispatch = useAppDispatch();
  const { clerkUser, isAuthenticating, needsLoginAttention } = useAppSelector((state) => state.auth);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const diagnosticsAllowed = isBrowserMode && !!clerkUser?.id && clerkUser.studio_diagnostics_enabled === true;
  const menuRef = useRef<HTMLDivElement>(null);

  // Close menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowUserMenu(false);
      }
    };

    if (showUserMenu) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => {
        document.removeEventListener('mousedown', handleClickOutside);
      };
    }
  }, [showUserMenu]);

  const handleMinimize = () => {
    window.electronAPI.window.minimize();
  };

  const handleMaximize = () => {
    window.electronAPI.window.maximize();
  };

  const handleClose = () => {
    window.electronAPI.window.close();
  };

  const handleLogin = async () => {
    try {
      await dispatch(loginWithClerk()).unwrap();
    } catch (error) {
      console.error('Login failed:', error);
    }
  };

  const handleLogout = async () => {
    try {
      await dispatch(logoutFromClerk()).unwrap();
      setShowUserMenu(false);
    } catch (error) {
      console.error('Logout failed:', error);
    }
  };

  // An open menu lies above the list of projects, which begins below this bar.
  return (
    <div className={`relative ${showUserMenu ? 'z-[55]' : 'z-40'} h-10 w-full max-w-full bg-gradient-to-b from-[#111822] to-sas-panel border-b border-sas-border/90 text-sas-text flex items-center drag-region shadow-[inset_0_-1px_0_rgba(224,169,88,0.08)]`}>
      {/* Crest + Rye Wordmark - left side */}
      <div
        className="flex items-center gap-2 px-2.5 sm:px-4 min-w-0 flex-shrink"
        style={{ paddingLeft: isMac && !isBrowserMode ? '80px' : undefined }}
      >
        <ArcaneCrest size={18} />
        <span className="text-sas-text font-display text-[13px] sm:text-[15px] tracking-wide truncate drop-shadow-[0_0_10px_rgba(224,169,88,0.22)]">
          {APP_DISPLAY_NAME}
        </span>
      </div>

      {/* Spacer to push everything else to the right */}
      <div className="flex-1 min-w-2"></div>

      {/* Auth Section - compact indicator */}
      <div className={`flex items-center no-drag relative flex-shrink-0 ${isBrowserMode ? 'pr-2 sm:pr-3' : 'pr-1'}`}>
        {clerkUser ? (
          <div className="relative" ref={menuRef}>
            <button
              onClick={() => setShowUserMenu(!showUserMenu)}
              aria-label="Account menu"
              aria-expanded={showUserMenu}
              className="flex items-center gap-1.5 min-h-[32px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-2.5 py-1 rounded hover:bg-sas-panel-alt border border-sas-border/60 hover:border-sas-accent/50 transition-all"
              title={clerkUser.email || undefined}
            >
              {/* Glowing status pip */}
              <div className="w-2 h-2 rounded-full bg-sas-accent shadow-glow-soft"></div>
              <svg className="w-3 h-3 text-sas-muted" fill="currentColor" viewBox="0 0 20 20">
                <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>

            {/* User Menu Dropdown */}
            {(showUserMenu || diagnosticsAllowed) && (
              <div hidden={!showUserMenu} className="absolute right-0 top-full mt-1.5 w-52 sas-modal-frame rounded-md z-50 overflow-hidden">
                <div className="p-3 border-b border-sas-border/80">
                  <div className="text-[10px] text-sas-muted uppercase tracking-wider">Account</div>
                  <div className="text-xs text-sas-text font-mono truncate mt-0.5" title={clerkUser.email || undefined}>
                    {clerkUser.email}
                  </div>
                  <div className="inline-block text-[10px] text-sas-brass bg-sas-brass/10 border border-sas-brass/30 px-1.5 py-0.5 rounded font-mono mt-1.5">
                    {clerkUser.plan.toUpperCase()}
                  </div>
                </div>
                <button
                  onClick={() => {
                    window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user');
                    setShowUserMenu(false);
                  }}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors font-mono border-b border-sas-border/80 ${
                    clerkUser.plan === 'free'
                      ? 'text-sas-accent hover:text-sas-text hover:bg-sas-panel-alt'
                      : 'text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt'
                  }`}
                >
                  {clerkUser.plan === 'free' ? '✦ Upgrade to Paid' : 'Manage Billing'}
                </button>
                {diagnosticsAllowed && (
                  <BrowserDiagnosticsToggle key={clerkUser.id} account={clerkUser.id} visible={showUserMenu} />
                )}
                <button
                  onClick={handleLogout}
                  className="w-full text-left px-3 py-2 text-xs text-sas-muted hover:text-sas-danger hover:bg-sas-panel-alt transition-colors font-mono"
                >
                  Logout
                </button>
              </div>
            )}
          </div>
        ) : (
          <button
            onClick={handleLogin}
            disabled={isAuthenticating}
            className={`h-7 px-2.5 sm:px-3 text-[11px] font-mono font-semibold uppercase tracking-wider text-sas-accent hover:text-sas-bg bg-sas-accent/10 hover:bg-sas-accent border border-sas-accent/75 hover:border-sas-accent rounded transition-all disabled:opacity-50 flex items-center justify-center${
              needsLoginAttention ? ' animate-auth-attention' : ''
            }`}
          >
            {isAuthenticating ? '...' : 'Sign up / Sign in'}
          </button>
        )}
      </div>

      {/* Window controls - right side (desktop Electron only) */}
      {!isBrowserMode && (
      <div className="flex items-center no-drag">
        <button
          onClick={handleMinimize}
          aria-label="Minimize window"
          className="w-10 h-9 hover:bg-sas-panel-alt transition-colors flex items-center justify-center text-sas-muted hover:text-sas-text"
        >
          <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
            <path d="M3 10h14v1H3z"/>
          </svg>
        </button>

        <button
          onClick={handleMaximize}
          aria-label="Maximize window"
          className="w-10 h-9 hover:bg-sas-panel-alt transition-colors flex items-center justify-center text-sas-muted hover:text-sas-text"
        >
          <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
            <rect x="3" y="3" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2"/>
          </svg>
        </button>

        <button
          onClick={handleClose}
          aria-label="Close window"
          className="w-10 h-9 hover:bg-sas-danger transition-colors flex items-center justify-center text-sas-muted hover:text-sas-bg"
        >
          <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
            <path d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"/>
          </svg>
        </button>
      </div>
      )}
    </div>
  );
};

export default TitleBar;
