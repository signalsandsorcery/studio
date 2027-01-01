import React, { Component, ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('ErrorBoundary caught an error:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-sas-bg flex items-center justify-center p-4" data-testid="error-boundary">
          <div className="bg-sas-panel rounded-lg p-8 max-w-md w-full border border-sas-danger/20">
            <h1 className="text-2xl font-bold text-sas-danger mb-4">Something went wrong</h1>
            <p className="text-sas-text mb-4">
              {this.state.error?.message || 'An unexpected error occurred'}
            </p>
            <details className="mb-4">
              <summary className="cursor-pointer text-sas-muted hover:text-sas-text">
                Error details
              </summary>
              <pre className="mt-2 text-xs text-sas-muted overflow-auto bg-sas-bg p-2 rounded">
                {this.state.error?.stack}
              </pre>
            </details>
            <button
              onClick={() => window.location.reload()}
              className="w-full bg-sas-accent hover:bg-sas-accent-hover text-sas-bg py-2 px-4 rounded transition-colors"
            >
              Reload App
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}