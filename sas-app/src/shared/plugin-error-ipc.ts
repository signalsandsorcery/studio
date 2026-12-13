/**
 * S-349: a PluginError's code and details across the `pluginHost:invoke` IPC.
 *
 * Electron passes only an Error's message across `ipcMain.handle` (and logs every throw to the main
 * process console as "Error occurred in handler for …"), so a renderer plugin used to get a plain
 * Error: no `code`, no `details`, no `instanceof PluginError` — every documented host error contract
 * was unreachable. Instead of throwing, the main handler RESOLVES with this envelope when the host
 * threw a PluginError; RendererPluginHost decodes it and throws the SDK's own PluginError. The
 * envelope is a structured key, never text, so it cannot leak into a log, a toast or a panel.
 * Any other error still rejects exactly as before.
 */

/** The envelope's key — the marker the renderer looks for. */
export const PLUGIN_ERROR_IPC_KEY = '__sasPluginError';

export interface PluginErrorIpcPayload {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type PluginErrorIpcEnvelope = { [PLUGIN_ERROR_IPC_KEY]: PluginErrorIpcPayload };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Details that survive the IPC's structured clone as plain data, or undefined (a non-JSON value is dropped). */
function plainDetails(details: unknown): Record<string, unknown> | undefined {
  if (!isRecord(details)) return undefined;
  try {
    const copy: unknown = JSON.parse(JSON.stringify(details));
    return isRecord(copy) ? copy : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The envelope for a thrown PluginError (`name === 'PluginError'` with a string `code` — both the
 * app's and the SDK's class), or null for anything else (those keep rejecting as before).
 */
export function encodePluginErrorForIpc(error: unknown): PluginErrorIpcEnvelope | null {
  if (!(error instanceof Error) || error.name !== 'PluginError') return null;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code !== 'string' || code.length === 0) return null;
  const details = plainDetails((error as Error & { details?: unknown }).details);
  return {
    [PLUGIN_ERROR_IPC_KEY]: { code, message: error.message, ...(details ? { details } : {}) },
  };
}

/** The PluginError a `pluginHost:invoke` answer carries, or null when it is an ordinary result. */
export function decodePluginErrorFromIpc(value: unknown): PluginErrorIpcPayload | null {
  if (!isRecord(value)) return null;
  const payload = value[PLUGIN_ERROR_IPC_KEY];
  if (!isRecord(payload)) return null;
  if (typeof payload.code !== 'string' || typeof payload.message !== 'string') return null;
  return {
    code: payload.code,
    message: payload.message,
    ...(isRecord(payload.details) ? { details: payload.details } : {}),
  };
}
