/**
 * CLI configuration — reads/writes ~/.sas/config.json
 */
export interface CLIConfig {
    host: string;
    port: number;
    defaultOutputFormat: 'human' | 'json';
    token?: string;
}
type DiscoveryEnv = Readonly<Record<string, string | undefined>>;
/**
 * Where the app writes its discovery files, readers first (the same rule as sas-app shared/paths
 * `runtimeDirsUnder`; `runtime-paths.json` holds the cases): `~/.signals-and-sorcery` on macOS and Windows; on Linux
 * `$XDG_RUNTIME_DIR/signals-and-sorcery` (an absolute value only), then the fallback
 * `$XDG_STATE_HOME/signals-and-sorcery/run` (default `~/.local/state/...`), for a reader whose runtime folder differs
 * from the app's (a container, cron, `su`, a service).
 */
export declare function runtimeDirsUnder(homeDir: string, platform?: NodeJS.Platform, env?: DiscoveryEnv): string[];
/** The folder the app writes to: the first of [runtimeDirsUnder]. */
export declare function runtimeDirUnder(homeDir: string, platform?: NodeJS.Platform, env?: DiscoveryEnv): string;
/** The discovery files to try, in order: `SAS_API_DISCOVERY_FILE` alone when set, else `api.json` in each folder. */
export declare function discoveryFileCandidates(env?: NodeJS.ProcessEnv): string[];
/**
 * The first discovery file that parses and whose writer still runs, or undefined (no app running, an older app). A
 * file naming a dead `pid` (an app that crashed before removing it) is skipped; one without a `pid` is taken.
 */
export declare function readDiscoveryFile(env?: NodeJS.ProcessEnv): unknown;
/**
 * S-387 (chat-to-DAW M0): the app's door discovery file. The app writes it at boot (0600) with this boot's bearer
 * token; sending it VERIFIES the caller to the app (it never changes what the call may do). `SAS_API_DISCOVERY_FILE`
 * overrides the path (tests).
 */
export declare function discoveryFilePath(env?: NodeJS.ProcessEnv): string;
/** The door token from the discovery file, if the app is running and wrote one. */
export declare function readDoorToken(env?: NodeJS.ProcessEnv): string | undefined;
export declare function getConfig(): CLIConfig;
export declare function saveConfig(updates: Partial<CLIConfig>): void;
export declare function saveToken(token: string): void;
export declare function clearToken(): void;
export {};
//# sourceMappingURL=config.d.ts.map