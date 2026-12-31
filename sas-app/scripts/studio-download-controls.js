const { parse } = require('parse5');

const targets = [
  { platform: 'mac', arch: 'arm64', label: 'Mac (Apple silicon)', extension: '.dmg' },
  { platform: 'windows', arch: 'x64', label: 'Windows (64-bit)', extension: '.exe' },
  { platform: 'linux', arch: 'x64', label: 'Linux (64-bit .deb)', extension: '.deb' },
];
const platformArch = Object.freeze(Object.fromEntries(targets.map(({ platform, arch }) => [platform, arch])));

function downloadChoices(manifest) {
  if (!manifest?.platforms || typeof manifest.platforms !== 'object') throw new Error('Missing download platforms');
  return targets.map(({ platform, arch, label, extension }) => {
    const entry = manifest.platforms[platform]?.[arch];
    if (!entry?.url) return { platform, text: `${label} · coming soon` };
    const address = typeof entry.url === 'string' ? URL.parse(entry.url) : null;
    if (!address || address.protocol !== 'https:' || address.username || address.password ||
        !address.pathname.endsWith(extension) ||
        (entry.version && (typeof entry.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(entry.version)))) {
      throw new Error(`Invalid installer identity for ${platform}`);
    }
    return { platform, href: entry.url, text: entry.version ? `${label} · v${entry.version}` : label };
  });
}

const attr = (node, key) => node.attrs?.find(({ name }) => name === key)?.value;
const children = node => node.childNodes || [];
const elements = node => children(node).filter(child => child.tagName);
const visuallyHidden = node => attr(node, 'hidden') !== undefined ||
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i.test(attr(node, 'style') || '');
const inaccessible = node => visuallyHidden(node) || attr(node, 'inert') !== undefined ||
  attr(node, 'aria-hidden')?.toLowerCase() === 'true';
const normalized = text => text.replace(/\s+/g, ' ').trim();

function descendants(node, predicate) {
  const matches = [];
  const stack = [...children(node)];
  while (stack.length) {
    const child = stack.pop();
    if (predicate(child)) matches.push(child);
    for (const element of children(child)) stack.push(element);
  }
  return matches;
}

function controlText(node, accessibly = false) {
  if ((accessibly ? inaccessible(node) : visuallyHidden(node)) || ['script', 'style', 'template'].includes(node.tagName)) return '';
  return node.nodeName === '#text' ? node.value : children(node).map(child => controlText(child, accessibly)).join('');
}

/**
 * #561 (D-865): the site's download links. The homepage has one Mac button ("Download for Mac", its URL taken from
 * downloads.json mac.arm64 at build time; without that entry it links the downloads page), and /downloads/ renders
 * every platform's installers from downloads.json. A publication checks the links its own entries need.
 */
const PLATFORM_KEYS = Object.freeze({ mac: ['arm64'], windows: ['x64'], linux: ['x64', 'x64AppImage'] });
const MAC_HERO_LABEL = 'Download for Mac';

/** The links a reader can reach: every `a` with an href, none of its ancestors hidden, inert or aria-hidden. */
function reachableLinks(html) {
  return descendants(parse(html), node => node.tagName === 'a' && attr(node, 'href') !== undefined).filter(link => {
    for (let node = link; node; node = node.parentNode) {
      if (node.tagName && inaccessible(node)) return false;
    }
    return true;
  });
}

/** A platform's own installer URLs in a manifest (the entries that have one), by key. */
function platformUrls(manifest, platform) {
  if (!Object.hasOwn(PLATFORM_KEYS, platform)) throw new Error(`Unknown download platform: ${platform}`);
  return PLATFORM_KEYS[platform]
    .map(arch => [arch, manifest?.platforms?.[platform]?.[arch]?.url])
    .filter(([, url]) => typeof url === 'string' && url !== '');
}

/** The homepage's Mac button links mac.arm64's installer (or, with no Mac entry, the downloads page). */
function assertHomepageMacButton(html, manifest) {
  const buttons = reachableLinks(html).filter(link => normalized(attr(link, 'aria-label') ?? controlText(link, true)) === MAC_HERO_LABEL);
  if (buttons.length === 0) throw new Error(`Homepage "${MAC_HERO_LABEL}" button is missing`);
  const [[, url] = []] = platformUrls(manifest, 'mac');
  for (const button of buttons) {
    const href = attr(button, 'href');
    if (url ? href !== url : !href.startsWith('/downloads/')) {
      throw new Error(`Homepage "${MAC_HERO_LABEL}" button points to ${href}, not ${url ?? 'the downloads page'}`);
    }
  }
}

/** A platform's own source-tag URLs in a manifest (only entries that declare `sourceUrl`), by key. */
function platformSourceUrls(manifest, platform) {
  if (!Object.hasOwn(PLATFORM_KEYS, platform)) throw new Error(`Unknown download platform: ${platform}`);
  return PLATFORM_KEYS[platform]
    .map(arch => [arch, manifest?.platforms?.[platform]?.[arch]?.sourceUrl])
    .filter(([, url]) => typeof url === 'string' && url !== '');
}

/** /downloads/ links each of these platforms' installers (every entry with a URL) and any declared sourceUrl. */
function assertDownloadsPage(html, manifest, platforms = Object.keys(PLATFORM_KEYS)) {
  const hrefs = new Set(reachableLinks(html).map(link => attr(link, 'href')));
  for (const platform of platforms) {
    for (const [arch, url] of platformUrls(manifest, platform)) {
      if (!hrefs.has(url)) throw new Error(`Downloads page does not link ${platform}.${arch} (${url})`);
    }
    for (const [arch, sourceUrl] of platformSourceUrls(manifest, platform)) {
      if (!hrefs.has(sourceUrl)) throw new Error(`Downloads page does not link source for ${platform}.${arch} (${sourceUrl})`);
    }
  }
}

/** The site after one platform's publication: its installers on /downloads/, and for mac the homepage button. */
function assertSiteDownloads({ homepage, downloads }, manifest, platform) {
  if (platform === 'mac') assertHomepageMacButton(homepage, manifest);
  assertDownloadsPage(downloads, manifest, [platform]);
}

module.exports = { assertSiteDownloads, assertHomepageMacButton, assertDownloadsPage, platformSourceUrls, downloadChoices, platformArch, PLATFORM_KEYS, MAC_HERO_LABEL };
