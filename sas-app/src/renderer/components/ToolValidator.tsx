import React, { useState, useEffect } from 'react';
import { electronAPI } from '../services/electronApi';

export const ToolValidator: React.FC = () => {
  const [tools, setTools] = useState<any[]>([]);
  const [mismatches, setMismatches] = useState<any[]>([]);
  const [report, setReport] = useState<string>('');
  const [mappings, setMappings] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    loadTools();
  }, []);

  const loadTools = async () => {
    setLoading(true);
    try {
      // Get available tools
      if (electronAPI.mcp.getTools) {
        const toolsResult = await electronAPI.mcp.getTools();
        if (toolsResult.success) {
          setTools(toolsResult.tools || []);
        }
      }

      // Get mismatches
      if (electronAPI.mcp.getToolMismatches) {
        const mismatchResult = await electronAPI.mcp.getToolMismatches();
        if (mismatchResult.success) {
          setMismatches(mismatchResult.mismatches || []);
        }
      }

      // Get validation report
      if (electronAPI.mcp.getToolValidationReport) {
        const reportResult = await electronAPI.mcp.getToolValidationReport();
        if (reportResult.success) {
          setReport(reportResult.report || '');
        }
      }

      // Get mappings
      if (electronAPI.mcp.exportToolMappings) {
        const mappingsResult = await electronAPI.mcp.exportToolMappings();
        if (mappingsResult.success) {
          setMappings(mappingsResult.mappings || {});
        }
      }
    } catch (error) {
      console.error('Error loading tool validation data:', error);
    } finally {
      setLoading(false);
    }
  };

  const copyMappings = () => {
    const mappingCode = Object.entries(mappings)
      .map(([key, value]) => `  '${key}': '${value}',`)
      .join('\n');
    
    navigator.clipboard.writeText(mappingCode);
    alert('Mappings copied to clipboard!');
  };

  if (loading) {
    return <div className="p-4">Loading tool validation data...</div>;
  }

  return (
    <div className="p-4 space-y-6">
      <h2 className="text-2xl font-bold">MCP Tool Validator</h2>
      
      {/* Available Tools */}
      <div>
        <h3 className="text-lg font-semibold mb-2">Available Tools ({tools.length})</h3>
        <div className="bg-sas-panel p-4 rounded max-h-60 overflow-y-auto">
          <ul className="text-sm font-mono">
            {tools.map((tool, index) => (
              <li key={index}>{tool.name}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Mismatches */}
      {mismatches.length > 0 && (
        <div>
          <h3 className="text-lg font-semibold mb-2">Tool Mismatches ({mismatches.length})</h3>
          <div className="bg-sas-danger/10 border border-sas-danger p-4 rounded space-y-2">
            {mismatches.map((mismatch, index) => (
              <div key={index} className="text-sm">
                <div className="font-mono">
                  <span className="text-sas-danger">Requested:</span> {mismatch.requested}
                </div>
                {mismatch.suggestion && (
                  <div className="font-mono ml-4">
                    <span className="text-sas-jade">Suggestion:</span> {mismatch.suggestion}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Suggested Mappings */}
      {Object.keys(mappings).length > 0 && (
        <div>
          <h3 className="text-lg font-semibold mb-2">Suggested Mappings</h3>
          <div className="bg-sas-panel p-4 rounded">
            <pre className="text-sm font-mono overflow-x-auto">
              {Object.entries(mappings)
                .map(([key, value]) => `'${key}': '${value}',`)
                .join('\n')}
            </pre>
            <button
              onClick={copyMappings}
              className="mt-2 px-4 py-2 bg-sas-accent hover:bg-sas-accent-hover text-sas-bg rounded text-sm"
            >
              Copy Mappings
            </button>
          </div>
        </div>
      )}

      {/* Full Report */}
      {report && (
        <div>
          <h3 className="text-lg font-semibold mb-2">Validation Report</h3>
          <div className="bg-sas-panel p-4 rounded max-h-96 overflow-y-auto">
            <pre className="text-sm whitespace-pre-wrap">{report}</pre>
          </div>
        </div>
      )}

      <button
        onClick={loadTools}
        className="px-4 py-2 bg-sas-border hover:bg-sas-panel-alt rounded"
      >
        Refresh
      </button>
    </div>
  );
};