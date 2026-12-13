// MCP Protocol Types
export interface MCPRequest {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params?: any;
}

export interface MCPResponse {
  jsonrpc: '2.0';
  id: string;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

export interface MCPNotification {
  jsonrpc: '2.0';
  method: string;
  params?: any;
}

// MCP Methods
export interface MCPCapabilities {
  tools?: boolean;
  prompts?: boolean;
  resources?: boolean;
}

export interface InitializeParams {
  protocolVersion: string;
  capabilities: MCPCapabilities;
  clientInfo?: {
    name: string;
    version: string;
  };
}

export interface InitializeResult {
  protocolVersion: string;
  capabilities: MCPCapabilities;
  serverInfo?: {
    name: string;
    version: string;
  };
}

export interface Tool {
  name: string;
  description?: string;
  inputSchema?: any;
}

export interface ListToolsResult {
  tools: Tool[];
}

export interface CallToolParams {
  name: string;
  arguments?: any;
}

export interface CallToolResult {
  content: any[];
  isError?: boolean;
}