/**
 * HTTP client for the SAS API server
 */
/** Test seam — reset the once-per-session handled latch. */
export declare function _resetManifestStaleWarningForTests(): void;
export interface ApiEnvelope<T = unknown> {
    success: boolean;
    data?: T;
    error?: string;
    /**
     * Tool-set hash from the server's X-Tool-Manifest-Hash response header.
     * The server stamps every reply with this; the CLI uses it to detect
     * a stale `~/.sas/actions-manifest.json` cache and prompt for
     * `sas refresh`. See C-3 in
     * `sas-app/docs/chat-cli-architecture.md`.
     */
    manifestHash?: string;
}
/**
 * Default request headers. `SAS_RUN_ID` binds every call of this invocation to an open run (the app records it
 * as `X-SAS-Run-Id`; an unknown run is answered with an `X-SAS-Run-Warning` header, never refused).
 */
export declare function requestHeaders(token: string | undefined, env?: NodeJS.ProcessEnv): Record<string, string>;
export declare class SASClient {
    private http;
    /**
     * Most-recently-observed `X-Tool-Manifest-Hash` header from the server.
     * Read by the cache-staleness check in `generated-commands.ts`.
     */
    lastManifestHash: string | undefined;
    constructor(opts?: {
        host?: string;
        port?: number;
        token?: string;
        verbose?: boolean;
    });
    /** `--verbose`: each request and what came of it, on stderr, so the output stays as it is. */
    private sayRequests;
    /** Extract X-Tool-Manifest-Hash from response headers + stash on this client. */
    private rememberManifestHash;
    get<T = unknown>(path: string): Promise<ApiEnvelope<T>>;
    post<T = unknown>(path: string, body?: unknown): Promise<ApiEnvelope<T>>;
    put<T = unknown>(path: string, body?: unknown): Promise<ApiEnvelope<T>>;
    delete<T = unknown>(path: string): Promise<ApiEnvelope<T>>;
    /**
     * Dispatch an action via POST /api/v1/execute.
     *
     * This is the path the design doc (§23.2) recommends for programmatic
     * invocation of registered tools. Subcommands that wrap a specific
     * ToolRegistry action should prefer this over direct REST endpoints so
     * the CLI surface stays aligned with the tool surface.
     */
    execute<T = unknown>(action: string, params?: Record<string, unknown>): Promise<ApiEnvelope<T>>;
    /**
     * Long-poll: GET with extended timeout
     */
    wait<T = unknown>(path: string, timeoutMs?: number): Promise<ApiEnvelope<T>>;
    getBaseURL(): string;
    private handleError;
}
//# sourceMappingURL=client.d.ts.map