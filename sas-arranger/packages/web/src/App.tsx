import { SignedIn, SignedOut, SignInButton, UserButton } from '@clerk/clerk-react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Route, Routes, useMatch } from 'react-router-dom';

import { HostProjectFollower } from './components/HostProjectFollower';
import { IS_EMBEDDED, hostBridge, onHostRefresh } from './embed';
import { ArrangementPage } from './pages/ArrangementPage';
import { PlayerPage } from './pages/PlayerPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { SharedMixPage } from './pages/SharedMixPage';

function AppRoutes(): JSX.Element {
  return (
    <Routes>
      <Route path="/" element={<ProjectsPage />} />
      <Route path="/p/:projectId" element={<PlayerPage />} />
      {/* D-051: the project's one desktop arrangement, directly (the id route keeps old links working). */}
      <Route path="/p/:projectId/arrangement" element={<ArrangementPage />} />
      <Route path="/p/:projectId/a/:arrangementId" element={<ArrangementPage />} />
    </Routes>
  );
}

/**
 * Stability AI attribution — a Community License requirement for hosting
 * Stable Audio (the seam-bed inpainting model), not decoration. Renders in
 * BOTH shells; keep the exact phrase "Powered by Stability AI".
 */
function AppFooter(): JSX.Element {
  return (
    <footer className="app-footer">
      <span>
        Seam transitions <a href="https://stability.ai" target="_blank" rel="noreferrer">
          Powered by Stability AI
        </a>
      </span>
    </footer>
  );
}

/**
 * Desktop-embedded shell: the HOST app is the auth authority (see embed.ts).
 * No Clerk UI at all — sign-in/out happens in the app, and this frame follows
 * whatever the app session does: token refreshes flow in silently, sign-out
 * flips us to a "sign in from the app" notice, and any identity change
 * (sign-out OR account switch) clears the query cache so one account's
 * projects are never shown under another's session.
 */
function EmbeddedApp(): JSX.Element {
  const auth = useSyncExternalStore(hostBridge.subscribe, hostBridge.getSnapshot);
  const queryClient = useQueryClient();
  const lastSub = useRef<string | null>(auth.sub);

  useEffect(() => {
    if (auth.sub !== lastSub.current) {
      lastSub.current = auth.sub;
      queryClient.clear();
    }
  }, [auth.sub, queryClient]);

  // Host pushed new state (a Freeze & Push sealed): every cached view —
  // project list, project detail, freshness — is now stale. Invalidate all
  // queries; active ones refetch immediately. Peaks are exempt: they are
  // immutable per draft, and refetching them repainted the waveform (and,
  // before <audio src> was bound per draft, restarted playback) on every
  // push.
  useEffect(
    () =>
      onHostRefresh(
        () =>
          void queryClient.invalidateQueries({
            predicate: (query) => query.queryKey[0] !== 'peaks',
          })
      ),
    [queryClient]
  );

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">Signals &amp; Sorcery Arranger</span>
        <span className="topbar-right">
          {auth.status === 'signed_in' && (
            <span className="host-identity" title="Signed in through the desktop app">
              {auth.email ?? 'app session'}
            </span>
          )}
        </span>
      </header>
      {auth.status === 'signed_in' ? (
        <>
          <AppRoutes />
          {/* Keyed by identity: an account switch resets the follow state in
              step with the query-cache clear above. */}
          <HostProjectFollower key={auth.sub ?? 'host'} />
        </>
      ) : (
        <div className="signin">
          <p>
            {auth.status === 'loading'
              ? 'Connecting to the app session…'
              : 'Sign in from the Signals & Sorcery app to see your projects.'}
          </p>
        </div>
      )}
      <AppFooter />
    </div>
  );
}

/** A public share link (J18): no sign-in, no project list — just the mix. */
function SharedApp(): JSX.Element {
  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">Signals &amp; Sorcery</span>
      </header>
      <Routes>
        <Route path="/s/:token" element={<SharedMixPage />} />
      </Routes>
      <AppFooter />
    </div>
  );
}

export function App(): JSX.Element {
  const shared = useMatch('/s/:token');
  if (shared) return <SharedApp />;
  if (IS_EMBEDDED) return <EmbeddedApp />;
  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">Signals &amp; Sorcery Arranger</span>
        <span className="topbar-right">
          <SignedIn>
            <UserButton />
          </SignedIn>
        </span>
      </header>
      <SignedOut>
        <div className="signin">
          <p>Listen to cloud arrangements of your projects.</p>
          <SignInButton mode="modal">
            <button className="primary">Sign in</button>
          </SignInButton>
        </div>
      </SignedOut>
      <SignedIn>
        <AppRoutes />
      </SignedIn>
      <AppFooter />
    </div>
  );
}
