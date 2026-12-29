import React from 'react';
import ReactDOM from 'react-dom/client';
import { Provider } from 'react-redux';
import { HashRouter } from 'react-router-dom';
import App from './App';
import { store } from './store';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles/index.css';
import './services/browserElectronApiShim'; // Browser-mode window.electronAPI shim (no-op inside Electron)
import { installDesktopPresetPrefsBridge } from './services/desktopPresetPrefsBridge';
installDesktopPresetPrefsBridge();
import { initBrowserClerk } from './services/browserClerkLoader';
import './services/electronApi'; // Import the compatibility layer
void initBrowserClerk();
import './plugin-sdk-globals'; // Expose React + SDK components as globals for plugin UMD bundles
import { watchSliderPresses } from './services/slider-press';
watchSliderPresses(); // One press of a slider is one Undo step

console.log('main.tsx loading...');

// Global error handler to prevent crashes
window.addEventListener('error', (event) => {
  console.error('Global error caught:', event.error);
  event.preventDefault();
});

window.addEventListener('unhandledrejection', (event) => {
  console.error('Unhandled promise rejection:', event.reason);
  event.preventDefault();
});

const rootElement = document.getElementById('root');
console.log('Root element:', rootElement);

if (!rootElement) {
  console.error('Root element not found!');
} else {
  try {
    ReactDOM.createRoot(rootElement).render(
    <ErrorBoundary>
      <Provider store={store}>
        <HashRouter>
          <App />
        </HashRouter>
      </Provider>
    </ErrorBoundary>
    );
    console.log('React app rendered successfully');
  } catch (error) {
    console.error('Error rendering React app:', error);
  }
}