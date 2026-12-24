/**
 * Who this app is on the computer: the names of its folders, its ports and what it calls itself. A test build has another
 * file in the place of this one (scripts/trial-panels.js), so that it runs beside the normal app and never meets its data.
 * Nothing here may change for the published app: people's projects, settings and sign-in are found by these names.
 */
export interface AppIdentity {
  /** The data folder's name; with a dot before it, the folder in the home where the `sas` command finds the app. */
  readonly folder: string;
  readonly displayName: string;
  /** In Music: the folder for new projects, and the one for exports. */
  readonly projects: string;
  readonly exports: string;
  /** In the Mac's Logs folder. */
  readonly logs: string;
  /** The first port that is tried. The engine tries 13 in a row, the API 6. */
  readonly ports: { readonly engine: number; readonly api: number; readonly mcp: number };
  /** Built for trying something: it is not counted, not updated, and does not put its command in the place of the normal one. */
  readonly test: boolean;
}

export const IDENTITY: AppIdentity = {
  folder: 'signals-and-sorcery',
  displayName: 'Signals & Sorcery Studio',
  projects: 'Signals and Sorcery',
  exports: 'Signals & Sorcery Exports',
  logs: 'Signals & Sorcery',
  ports: { engine: 9998, api: 7655, mcp: 19100 },
  test: false,
};
