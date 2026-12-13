/**
 * S-199 (web parity P2): every desktop call to the gateway's arranger API says who is calling —
 * `X-SAS-Client: desktop` and `X-SAS-Device: <a friendly OS label>` (never the hostname: it can
 * carry a person's name). The gateway records them (its migration 015); until then they are ignored.
 */

/** A friendly OS label for the device header: "Mac", "Windows", "Linux" — never the hostname. */
export function friendlyDeviceLabel(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case 'darwin':
      return 'Mac';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return 'Desktop';
  }
}

/** The attribution headers every arranger API call carries. */
export function clientAttributionHeaders(platform: NodeJS.Platform = process.platform): Record<string, string> {
  return { 'X-SAS-Client': 'desktop', 'X-SAS-Device': friendlyDeviceLabel(platform) };
}
