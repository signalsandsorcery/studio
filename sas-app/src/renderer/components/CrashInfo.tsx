import React, { useState } from 'react';
import { FiAlertTriangle, FiFolder, FiX } from 'react-icons/fi';
import { pathToFileUrl } from '../../shared/file-url';

const CrashInfo: React.FC = () => {
  const [showInfo, setShowInfo] = useState(false);
  const [logPath, setLogPath] = useState<string>('');
  
  React.useEffect(() => {
    // Get log path from main process
    window.electronAPI?.getLogPath?.().then((path: string) => {
      setLogPath(path);
    }).catch(() => {
      // Fallback for browser mode
      setLogPath('Logs not available in browser mode');
    });
  }, []);
  
  const openLogFolder = () => {
    if (window.electronAPI?.openLogFolder) {
      window.electronAPI.openLogFolder();
    } else if (logPath && logPath !== 'Logs not available in browser mode') {
      // Try to open in browser. pathToFileUrl, not string concatenation —
      // `file://C:\…` parses the drive letter as the URL host on Windows.
      try {
        window.open(pathToFileUrl(logPath), '_blank');
      } catch {
        // Non-absolute placeholder text — nothing to open.
      }
    }
  };
  
  if (!showInfo) {
    return (
      <button
        onClick={() => setShowInfo(true)}
        className="fixed top-20 left-4 p-2 bg-yellow-600 hover:bg-yellow-700 text-white rounded-lg shadow-lg flex items-center gap-2 text-sm z-50"
        title="View crash logs"
      >
        <FiAlertTriangle className="w-4 h-4" />
        Crash Logs
      </button>
    );
  }
  
  return (
    <div className="fixed top-20 left-4 bg-gray-800 border border-gray-700 rounded-lg shadow-lg p-4 max-w-md z-50">
      <div className="flex items-start justify-between mb-2">
        <h3 className="text-sm font-semibold text-yellow-400 flex items-center gap-2">
          <FiAlertTriangle className="w-4 h-4" />
          Crash Log Location
        </h3>
        <button
          type="button"
          aria-label="Close crash log location"
          onClick={() => setShowInfo(false)}
          aria-label="Close"
          className="text-gray-400 hover:text-gray-200"
        >
          <FiX className="w-4 h-4" />
        </button>
      </div>
      
      <p className="text-xs text-gray-300 mb-3">
        If the app crashes, logs are saved here:
      </p>
      
      <div className="bg-gray-900 rounded p-2 mb-3">
        <code className="text-xs text-gray-200 break-all">{logPath}</code>
      </div>
      
      <button
        onClick={openLogFolder}
        className="flex items-center gap-2 text-xs bg-gray-700 hover:bg-gray-600 text-gray-200 px-3 py-1.5 rounded transition-colors"
      >
        <FiFolder className="w-3 h-3" />
        Open Log Folder
      </button>
      
      <p className="text-xs text-gray-400 mt-3">
        Look for <code className="text-yellow-400">latest.log</code> or crash-*.log files
      </p>
    </div>
  );
};

export default CrashInfo;