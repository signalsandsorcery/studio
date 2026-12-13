import React from 'react';

interface OfflineIndicatorProps {
  serviceName?: string;
  message?: string;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({ 
  serviceName = 'API Server', 
  message 
}) => {
  return (
    <div className="fixed bottom-4 left-4 bg-yellow-900/20 border border-yellow-600/30 rounded-lg p-3 flex items-center space-x-2 max-w-sm">
      <svg 
        className="w-5 h-5 text-yellow-500 flex-shrink-0" 
        fill="none" 
        stroke="currentColor" 
        viewBox="0 0 24 24"
      >
        <path 
          strokeLinecap="round" 
          strokeLinejoin="round" 
          strokeWidth={2} 
          d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" 
        />
      </svg>
      <div className="flex-1">
        <p className="text-sm font-medium text-yellow-200">
          {serviceName} Offline
        </p>
        {message && (
          <p className="text-xs text-yellow-300/80 mt-0.5">
            {message}
          </p>
        )}
      </div>
    </div>
  );
};