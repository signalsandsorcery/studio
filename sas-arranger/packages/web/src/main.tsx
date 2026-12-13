import { ClerkProvider } from '@clerk/clerk-react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';

import { App } from './App';
import { CLERK_PUBLISHABLE_KEY } from './config';
import './styles.css';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

/**
 * Clerk UI wears the app's Magic Terminal palette (sas-app tailwind tokens).
 * This themes the IN-PAGE components (sign-in modal, user button popover) —
 * Clerk's hosted pages are themed separately in the dashboard.
 */
const clerkAppearance = {
  variables: {
    colorPrimary: '#6af2c5',
    colorBackground: '#0c1016',
    colorText: '#f7fffb',
    colorTextSecondary: '#aab8c7',
    colorInputBackground: '#121822',
    colorInputText: '#f7fffb',
    colorDanger: '#ff5c7a',
    colorNeutral: '#f7fffb',
    borderRadius: '4px',
    fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace",
  },
  elements: {
    card: { border: '1px solid #1f2a3a', boxShadow: '0 0 40px rgba(106, 242, 197, 0.08)' },
    formButtonPrimary: { color: '#050608', fontWeight: 600 },
  },
};

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <ClerkProvider publishableKey={CLERK_PUBLISHABLE_KEY} appearance={clerkAppearance}>
      <QueryClientProvider client={queryClient}>
        {/* Trailing slash stripped: basename '/arranger/' silently fails to
            match the slashless '/arranger' URL (router renders null, no
            warning in prod builds — the black-page bug). '/arranger' matches
            both forms. */}
        <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </ClerkProvider>
  </StrictMode>
);
