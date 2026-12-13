import React from 'react';
import { featureFlags, useFeatureFlags, FEATURE_FLAG_DESCRIPTIONS, FeatureFlags } from '../utils/feature-flags';

interface FeatureFlagsPanelProps {
  onClose?: () => void;
}

export const FeatureFlagsPanel: React.FC<FeatureFlagsPanelProps> = ({ onClose }) => {
  const flags = useFeatureFlags();

  const handleToggle = (feature: keyof FeatureFlags) => {
    featureFlags.setFlags({ [feature]: !flags[feature] });
  };

  const handleResetToDefaults = () => {
    if (confirm('Reset all feature flags to default values?')) {
      featureFlags.resetToDefaults();
    }
  };

  return (
    <div className="bg-gray-800 rounded-lg p-6 max-w-2xl mx-auto">
      <div className="flex justify-between items-center mb-6">
        <h2 className="text-xl font-semibold text-gray-100">Feature Flags</h2>
        {onClose && (
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-200 transition-colors"
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>

      <div className="space-y-4">
        {(Object.keys(flags) as Array<keyof FeatureFlags>).map((feature) => {
          const description = FEATURE_FLAG_DESCRIPTIONS[feature];
          return (
            <div key={feature} className="border border-gray-700 rounded-lg p-4">
              <label className="flex items-start justify-between cursor-pointer">
                <div className="flex-1 mr-4">
                  <h3 className="text-sm font-medium text-gray-100">{description.name}</h3>
                  <p className="text-xs text-gray-400 mt-1">{description.description}</p>
                  <span className="text-xs text-gray-500 mt-2 inline-block">
                    Feature key: <code className="bg-gray-900 px-1 py-0.5 rounded">{feature}</code>
                  </span>
                </div>
                <div className="flex items-center">
                  <input
                    type="checkbox"
                    checked={flags[feature]}
                    onChange={() => handleToggle(feature)}
                    className="w-5 h-5 text-blue-600 bg-gray-700 border-gray-600 rounded focus:ring-blue-500 focus:ring-2"
                  />
                </div>
              </label>
            </div>
          );
        })}
      </div>

      <div className="mt-6 flex justify-between">
        <button
          onClick={handleResetToDefaults}
          className="px-4 py-2 text-sm text-gray-400 hover:text-gray-200 transition-colors"
        >
          Reset to Defaults
        </button>
        {onClose && (
          <button
            onClick={onClose}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
          >
            Done
          </button>
        )}
      </div>

      <div className="mt-6 p-4 bg-gray-900 rounded-lg">
        <h3 className="text-sm font-medium text-gray-300 mb-2">Developer Info</h3>
        <div className="text-xs text-gray-500 space-y-1">
          <p>• Feature flags are stored in localStorage</p>
          <p>• Changes take effect immediately</p>
          <p>• Some features may require page reload</p>
          <p>• Press Cmd/Ctrl+Shift+F to toggle this panel</p>
        </div>
      </div>
    </div>
  );
};