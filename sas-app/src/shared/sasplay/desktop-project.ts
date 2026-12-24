/** Is this file a project of Studio on the desktop? Studio Web opens none of them, not even in part. */

/** Said wherever somebody tries. */
export const DESKTOP_PROJECT_MESSAGE =
  "This is a Desktop project. It can use plug-ins installed on that computer, so it can't be opened in Studio Web. Studio Web opens .sasplay files.";

const PROJECT_NAME = /\.(sas|sasproj|sasproject|saspack)$/i;
export const hasDesktopProjectName = (fileName: string | undefined): boolean => PROJECT_NAME.test(fileName ?? '');

/** The names in a ZIP archive's list at its end, however it was packed. None when it is no ZIP archive. */
function* zipNames(bytes: Uint8Array): Generator<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder();
  // The end record is 22 bytes, with a comment of up to 64 KB behind it.
  let end = bytes.length - 22;
  while (end >= 0 && end > bytes.length - 22 - 65536 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) return;
  let at = view.getUint32(end + 16, true);
  while (at + 46 <= end && view.getUint32(at, true) === 0x02014b50) {
    const length = view.getUint16(at + 28, true);
    yield text.decode(bytes.subarray(at + 46, at + 46 + length));
    at += 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
}

/** A project's folder in the archive, or a file that only a project's folder has. A song of Web's has two files at its top. */
const PROJECT_FOLDER = /\.(sasproj|sasproject)\//i;
const PROJECT_PART = /(^|\/)(manifest\.prev\.json|\.commit\/|plugin-state\/|intent-data\/|freezes\/)/;
/** What a project's manifest says it is. It can be read where the archive is not compressed. */
const SCHEMA = new TextEncoder().encode('sas-project/');
const LOOKED_THROUGH = 1024 * 1024;

function holds(bytes: Uint8Array, wanted: Uint8Array): boolean {
  for (let i = bytes.indexOf(wanted[0]); i >= 0; i = bytes.indexOf(wanted[0], i + 1)) {
    if (wanted.every((byte, k) => bytes[i + k] === byte)) return true;
  }
  return false;
}

/** By what is in it, so a zipped or renamed one is known too. */
export function isDesktopProject(bytes: Uint8Array): boolean {
  let top = false;
  for (const name of zipNames(bytes)) {
    if (PROJECT_FOLDER.test(name) || PROJECT_PART.test(name)) return true;
    top ||= name === 'manifest.json';
  }
  return top && holds(bytes.subarray(0, LOOKED_THROUGH), SCHEMA);
}
