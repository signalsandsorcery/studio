const AGAIN_MS = 2000;

const comesLater = (error: unknown): boolean =>
  (error as { details?: { retryable?: unknown } } | null | undefined)?.details?.retryable === true;

/**
 * A list of plug-ins, once there is one. While the host still looks for the computer's plug-ins it refuses with
 * `details.retryable`: the list is asked for again until it is there, or until `over` says that nobody waits for it.
 */
export async function whenScanned<T>(read: () => Promise<T>, over: () => boolean): Promise<T> {
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (!comesLater(error) || over()) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, AGAIN_MS));
      if (over()) throw error;
    }
  }
}
