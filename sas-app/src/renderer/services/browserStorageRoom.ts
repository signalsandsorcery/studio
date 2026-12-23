/** How much of the room for songs is used. The browser refuses a change once it is full, and tells nobody before. */

/** Characters one site may keep in localStorage: Chrome's limit of 10 MB, at two bytes each. The browser's own estimate leaves localStorage out. */
export const SONG_ROOM = 5 * 1024 * 1024;
/** From here on the page says so: a song that is open is kept twice, so the next one can take a large part at once. */
export const ROOM_WARNING = 0.6;

/** The used share, from 0 to 1, of all songs and settings of this site. Null when the storage cannot be read. */
export function usedSongRoom(): number | null {
  try {
    let used = 0;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key !== null) used += key.length + (localStorage.getItem(key)?.length ?? 0);
    }
    return Math.min(1, used / SONG_ROOM);
  } catch {
    return null;
  }
}
