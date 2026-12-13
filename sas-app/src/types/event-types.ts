/**
 * Event type definitions for all EventEmitter classes in the application
 * This provides type-safe event handling across the codebase
 */

import type { ConnectionStatus } from '../main/connection-manager';
import type { LoopProject, LoopTrack, ChordSymbol } from '../music-engine/models/LoopProject';

// The record shapes below came from the retired music DB's type module (#591); only this file names them.
/**
 * Helper type for database track with parsed fields
 */
export interface DbTrack {
  id: string;
  projectId: string;
  sceneId: string | null; // Migration 005: Scene membership
  transitionId: string | null; // Migration 013: Transition membership
  engineTrackId: string | null; // Migration 033: renamed from reaperGuid
  trackIndex: number | null; // Migration 033: renamed from reaperIndex
  displayName: string;
  prompt: string | null;
  role: string | null;
  contentType: string | null;
  bindingStatus: 'bound' | 'orphaned' | 'deleted';
  generationVersion: number | null;
  seed: number | null;
  midiHash: string | null;
  bars: number | null;
  pluginType: string | null;
  pluginPiid: number | null;
  pluginParams: Record<string, unknown> | null;
  rfxchainPath: string | null;
  color: string | null;
  // Track state - Engine is source of truth for mute/solo
  // volume/pan kept for backward compatibility fallback
  volume: number | null;
  pan: number | null;
  locked: boolean;
  presetState: string | null; // JSON: saved Surge XT preset state for persistence
  // Migration 021: Error tracking
  errorMessage: string | null; // Error message if track generation/loading failed
  errorAt: string | null; // Timestamp when error occurred
  // Migration 030: Engine item ID for stable references
  engineItemId: string | null; // The legacy engine's stable itemID
  // Migration 041: Transition track metadata
  transitionLayerId: string | null;
  sourceScene: string | null;
  // Migration 052: Plugin runtime requirement flag
  pluginRequiresRuntime: boolean;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Connection Manager Events
// ============================================================================

export interface ConnectionManagerEvents {
  [event: string]: (...args: any[]) => void;
  'status-change': (status: ConnectionStatus) => void;
  'error': (error: ConnectionStatus['lastError']) => void;
  'structure-violation': (data: {
    issues: string[];
    topLevelTracks: string[];
    nestedFolders: string[];
    blocked: boolean;
    message: string;
  }) => void;
  'structure-valid': () => void;
}

// ============================================================================
// Project Binding Service Events
// ============================================================================

export interface ProjectBindingServiceEvents {
  [event: string]: (...args: any[]) => void;
  'bound': (project: any) => void; // Can be Project or ProjectRow
  'unbound': () => void;
  'track-orphaned': (track: any) => void; // Flexible track type
  'project-switched': (data: {
    from: string | null;
    to: string;
    projectId?: string;
    tracks?: any[];
  }) => void;
  'new-project-detected': (data: {
    path: string;
    name: string;
  }) => void;
  'synced': (result: {
    success: boolean;
    changes: string[];
    errors: string[];
  }) => void;
  'out-of-sync': (syncStatus: {
    inSync: boolean;
    issues: string[];
  }) => void;
  'track-created': (track: any) => void; // id can be string or number
  'chord-progression-saved': (data: any) => void; // Flexible data type
  'structure-violation': (data: {
    issues: string[];
    topLevelTracks: string[];
    nestedFolders: string[];
    blocked: boolean;
    message: string;
  }) => void;
  'structure-valid': () => void; // Emitted when structure is valid after previous violation
}

// ============================================================================
// Loop Project Service Events (already defined in loop-project-service.ts)
// ============================================================================

export interface LoopProjectServiceEvents {
  [event: string]: (...args: any[]) => void;
  'project-created': (project: LoopProject) => void;
  'project-updated': (project: LoopProject) => void;
  'project-loaded': (project: LoopProject) => void;
  'project-saved': (project: LoopProject) => void;
  'project-deleted': (projectId: string) => void;
  'track-added': (track: LoopTrack) => void;
  'track-updated': (track: LoopTrack) => void;
  'track-removed': (trackId: string) => void;
  'chord-progression-updated': (chords: ChordSymbol[]) => void;
}

// ============================================================================
// Composition Project Service Events
// ============================================================================

export interface CompositionProjectServiceEvents {
  [event: string]: (...args: any[]) => void;
  'project:created': (project: { id: string; name: string }) => void;
  'project:updated': (project: { id: string; name: string }) => void;
  'project:deleted': (projectId: string) => void;
  'project:loaded': (project: { id: string; name: string }) => void;
  'track:created': (track: DbTrack) => void;
  'track:updated': (track: DbTrack) => void;
  'track:deleted': (trackId: number) => void;
}

// ============================================================================
// Plugin Connector Events
// ============================================================================

export interface PluginConnectorEvents {
  [event: string]: (...args: any[]) => void;
  'started': () => void;
  'stopped': () => void;
  'plugin:connected': (plugin: {
    piid: string;
    name: string;
    trackName: string;
  }) => void;
  'plugin:disconnected': (piid: string) => void;
  'error': (error: Error) => void;
  'status': (status: {
    running: boolean;
    connected: boolean;
    plugins: number;
  }) => void;
}

// ============================================================================
// Plugin Connector Telemetry Events
// ============================================================================

export interface PluginConnectorTelemetryEvents {
  [event: string]: (...args: any[]) => void;
  'metrics': (metrics: {
    timestamp: number;
    totalPlugins: number;
    activeConnections: number;
    messagesSent: number;
    messagesReceived: number;
  }) => void;
  'error': (error: { type: string; message: string; timestamp: number }) => void;
}

// ============================================================================
// Circuit Breaker Events (from self-healing.ts)
// ============================================================================

export interface CircuitBreakerEvents {
  [event: string]: (...args: any[]) => void;
  'open': () => void;
  'half-open': () => void;
  'closed': () => void;
  'failure': (error: Error) => void;
  'success': () => void;
}

// ============================================================================
// PIID Generator Events
// ============================================================================

export interface PIIDGeneratorEvents {
  [event: string]: (...args: any[]) => void;
  'registered': (piid: string) => void;
  'unregistered': (piid: string) => void;
  'collision': (piid: string) => void;
}

// ============================================================================
// Plugin Router Events
// ============================================================================

export interface PluginRouterEvents {
  [event: string]: (...args: any[]) => void;
  'plugin:registered': (piid: string, metadata: Record<string, unknown>) => void;
  'plugin:unregistered': (piid: string) => void;
  'message:routed': (data: { piid: string; messageId: string }) => void;
  'error': (error: Error) => void;
}

// ============================================================================
// Plugin Connection Events
// ============================================================================

export interface PluginConnectionEvents {
  [event: string]: (...args: any[]) => void;
  'connected': () => void;
  'disconnected': () => void;
  'message': (message: Record<string, unknown>) => void;
  'error': (error: Error) => void;
}

// ============================================================================
// Persistence Manager Events
// ============================================================================

export interface PersistenceManagerEvents {
  [event: string]: (...args: any[]) => void;
  'saved': (data: { piid: string; timestamp: number }) => void;
  'loaded': (data: { piid: string; timestamp: number }) => void;
  'deleted': (piid: string) => void;
  'error': (error: Error) => void;
}

// ============================================================================
// Preset Cache Manager Events
// ============================================================================

export interface PresetCacheManagerEvents {
  [event: string]: (...args: any[]) => void;
  'cache:hit': (presetName: string) => void;
  'cache:miss': (presetName: string) => void;
  'cache:updated': (stats: { size: number; hitRate: number }) => void;
  'error': (error: Error) => void;
}

// ============================================================================
// Tool Validator Events
// ============================================================================

export interface ToolValidatorEvents {
  [event: string]: (...args: any[]) => void;
  'validation:success': (toolName: string) => void;
  'validation:error': (data: { toolName: string; error: string }) => void;
}

// ============================================================================
// Project State Scanner Events
// ============================================================================

export interface ProjectStateScannerEvents {
  [event: string]: (...args: any[]) => void;
  'scan:start': () => void;
  'scan:complete': (data: { tracks: number; duration: number }) => void;
  'scan:error': (error: Error) => void;
  'state:changed': (changes: Record<string, unknown>) => void;
}
