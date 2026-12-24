/**
 * For sounds that the account's service makes for a project: signed requests to it, and the folder on this computer where they
 * are kept. They are not in the project's file: another computer does not have them.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Agent } from 'undici';
import { getConsistentUserDataPath } from '../../shared/paths';
import type { TransitionStore } from '../../shared/sasplay/transition-book';
import { GATEWAY_URL } from '../../shared/types/gateway-client.types';
import { assertOnline } from './trial-offline';

/** Whole or not at all: an app that ends meanwhile leaves the old one. */
async function replaceFile(file: string, content: string | Uint8Array): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const fresh = `${file}.new`;
  await fs.promises.writeFile(fresh, content);
  await fs.promises.rename(fresh, file);
}

/** Its own folder beside the app's other data. `gone` is said when a sound is not there any more. */
export function madeSoundStore(name: string, gone: string): TransitionStore {
  const folder = (): string => path.join(getConsistentUserDataPath(), name);
  const listFile = (projectId: string): string => path.join(folder(), `${encodeURIComponent(projectId)}.json`);
  const soundFile = (sound: string): string => path.join(folder(), `${path.basename(sound)}.wav`);
  return {
    index: (projectId) => fs.promises.readFile(listFile(projectId), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }),
    keepIndex: (projectId, text) => replaceFile(listFile(projectId), text),
    write: async (sound, bytes) => { await replaceFile(soundFile(sound), bytes); return 'file'; },
    read: async (sound) => {
      const bytes = await fs.promises.readFile(soundFile(sound)).catch(() => { throw Error(gone); });
      return new Uint8Array(bytes);
    },
    remove: (sound) => fs.promises.rm(soundFile(sound), { force: true }),
  };
}

export interface AccountService { signedIn(): Promise<boolean>; request(address: string, init: RequestInit): Promise<Response> }

/** `what` names the requests where a trial run without network refuses them. An answer may take `longestMs`. */
export function accountService(what: string, longestMs: number): AccountService {
  // A request ends after five minutes by itself, whatever is asked here.
  const patient = longestMs > 300_000 ? { dispatcher: new Agent({ headersTimeout: longestMs, bodyTimeout: longestMs }) } : {};
  return {
    // As getValidAuthToken: the sign-in may also come with the environment.
    signedIn: async () => !!process.env.CLERK_AUTH_TOKEN || (await import('../auth/token-storage')).hasToken(),
    request: async (address, init) => {
      assertOnline(what);
      const token = await (await import('../auth/clerk-oauth')).getValidAuthToken();
      if (!token) return new Response('{}', { status: 401 });
      return fetch(`${process.env.SAS_GATEWAY_URL || GATEWAY_URL}${address}`, {
        ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(longestMs)]),
        ...patient,
      });
    },
  };
}
