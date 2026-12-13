// Test-only projection of the D-865 site (docs main 9300a86f), rendered from a manifest: the homepage's Mac button
// (mac.arm64's URL, else the downloads page) and the downloads page's installer links.
const { PLATFORM_KEYS } = require('../../studio-download-controls');

function homepageMarkup(manifest) {
  const mac = manifest.platforms.mac?.arm64?.url ?? '/downloads/#macos';
  return `<div class="hero"><p class="actions"><a class="external-link action-button primary" href="${mac}" aria-label="Download for Mac">Download for Mac</a>` +
    '<a href="/downloads/" class="action-button secondary" aria-label="Windows / Linux">Windows / Linux</a></p></div>';
}

function downloadsPageMarkup(manifest) {
  return Object.entries(PLATFORM_KEYS).map(([platform, keys]) => {
    const rows = keys.map(arch => manifest.platforms[platform]?.[arch]).filter(entry => entry?.url)
      .map(entry => `<li class="sas-download"><a href="${entry.url}">${platform} installer</a> (v${entry.version})</li>`);
    return `<h2 id="${platform}">${platform}</h2>` + (rows.length ? `<ul class="sas-downloads">${rows.join('')}</ul>` : '<p>Coming soon.</p>');
  }).join('');
}

/** Both pages in one document: what a request double serves for the homepage and for /downloads/. */
function studioDownloadMarkup(manifest) {
  return homepageMarkup(manifest) + downloadsPageMarkup(manifest);
}

module.exports = { studioDownloadMarkup, homepageMarkup, downloadsPageMarkup };
