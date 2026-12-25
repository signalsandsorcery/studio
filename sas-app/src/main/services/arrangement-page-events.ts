/** What the arrangement's page is told by the main process. */
export type Broadcast = (channel: string, payload: unknown) => void;

export function toEveryPage(channel: string, payload: unknown): void {
  void import('electron')
    .then(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload);
      }
    })
    .catch(() => undefined);
}
