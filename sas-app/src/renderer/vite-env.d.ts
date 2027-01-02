/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SAS_API_URL: string
  readonly VITE_AUTH_URL: string
  readonly VITE_OAUTH_CLIENT_ID: string
  readonly VITE_MCP_SERVER_PATH: string
  readonly VITE_DEV_MODE: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// The binding state the renderer polls (binding:getState; S-591C: a new-engine project or none)
interface BindingAPIResult {
  success: boolean;
  error?: string;
  state?: string;
  boundProject?: {
    projectId: string;
    projectName: string;
    /** The open `.sasproject` package. */
    path?: string | null;
    /** Desktop→cloud join key for the arranger: document_id || project id. */
    documentId?: string;
    /** S-483: a core (.sasproject) project. */
    kind?: 'core';
    origin?: 'cloud' | 'local';
    formatVersion?: number;
    readOnly?: boolean;
    banner?: { severity: 'error' | 'warning' | 'info'; title: string; message: string } | null;
  } | null;
  /** The engine process runs. */
  engineConnected?: boolean;
  canOperate?: boolean;
  requiredAction?: string;
}

// Project Selector types
interface SavedProjectInfo {
  id: string;
  name: string;
  boundProjectPath?: string;
  updatedAt: string;
  fileExists: boolean;
  /** S-483 (doc 12 §2.5): present when the engine flag is on. */
  kind?: 'legacy' | 'core';
  origin?: 'cloud' | 'local';
  formatVersion?: number;
  openable?: boolean;
  refusal?: string;
  engineLabel?: string;
  engineTooltip?: string;
}

interface ListProjectsResult {
  success: boolean;
  error?: string;
  projects: SavedProjectInfo[];
  /** Web: nobody has made a song in this browser yet. */
  firstVisit?: boolean;
}

interface OpenProjectResult {
  success: boolean;
  error?: string;
  projectPath?: string;
  projectId?: string;
  projectNotFound?: boolean;
  mayWorkLater?: true;
  /** Web: nothing was opened. Ask which one, then open it with `unsaved`. */
  unsavedHere?: { name: string };
  switchedTab?: boolean;
}

interface RemoveProjectResult {
  success: boolean;
  error?: string;
}

interface BindingAPI {
  getState: () => Promise<BindingAPIResult>;
  launchProject: () => Promise<BindingAPIResult>;
  // Project Selector methods
  listProjects: () => Promise<ListProjectsResult>;
  openProject: (projectId: string, unsaved?: 'keep' | 'account') => Promise<OpenProjectResult>;
  removeProject: (projectId: string) => Promise<RemoveProjectResult>;
  newProject: (options?: { name?: string; firstVisit?: true }) => Promise<{ success: boolean; error?: string; errorCode?: string; cancelled?: boolean; kind?: 'core'; projectId?: string; projectPath?: string; projectName?: string }>;
  renameProject?: (projectId: string, newName: string) => Promise<{ success: boolean; projectId?: string; projectName?: string; error?: string }>;
  exportSasplayFile?: () => Promise<{ success: boolean; filePath?: string; error?: string }>;
}

// Note: Window.electronAPI type is declared in src/preload/index.ts
// The BindingAPI interface above is kept for reference and documentation