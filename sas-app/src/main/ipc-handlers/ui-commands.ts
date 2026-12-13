/**
 * The visible command layer's IPC (S-390): the renderer posts its command catalogue on boot (`ui:catalogue`) and
 * answers the CommandGateway's `ui:command` requests (`ui:commandResult`, correlated by id).
 */
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { CommandGateway } from '../services/command-gateway';

export function registerUiCommandHandlers(): void {
  ipcMain.handle('ui:catalogue', (event: IpcMainInvokeEvent, post: unknown): { accepted: number; agentCommands: string[] } =>
    CommandGateway.getInstance().acceptCatalogue(event.sender.id, post)
  );
  ipcMain.handle('ui:commandResult', (event: IpcMainInvokeEvent, reply: unknown): boolean =>
    CommandGateway.getInstance().handleReply(event.sender.id, reply)
  );
}
