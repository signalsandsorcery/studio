const TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  return crc;
});

/**
 * Shared pure IEEE 802.3 CRC32 helper (zero external/Node dependencies).
 * Used by .sasplay and .sasseed ZIP container exporters/importers across
 * Web Studio and Electron. `before`: the checksum of what comes before `data`, for a file that is read in pieces.
 */
export function crc32(data: Uint8Array, before = 0): number {
  let crc = before ^ 0xffffffff;
  for (let i = 0; i < data.length; i += 1) crc = (crc >>> 8) ^ TABLE[(crc ^ data[i]) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}
