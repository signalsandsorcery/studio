#!/usr/bin/env node

/**
 * Update Download Links Script
 * 
 * This creates/updates a downloads.json file that can be fetched
 * by the documentation site without needing to rebuild the docs
 */

const fs = require('fs');
const path = require('path');

class DownloadLinksUpdater {
  constructor() {
    // The reference copy in sas-app. The public downloads.json is the docs repo's (src/.vuepress/public), published to
    // gh-pages by the docs CI; this script never writes into the gh-pages repo (it is no longer a submodule here).
    this.localDownloadsPath = path.join(__dirname, '..', 'downloads.json');
  }

  updateLinks(version, urls) {
    const downloads = {
      latest: {
        version,
        date: new Date().toISOString(),
        urls
      },
      // Keep history of releases
      releases: []
    };

    // Load existing data if it exists
    if (fs.existsSync(this.localDownloadsPath)) {
      const existing = JSON.parse(fs.readFileSync(this.localDownloadsPath, 'utf8'));
      if (existing.releases) {
        downloads.releases = existing.releases;
      }
    }

    // Add current release to history
    downloads.releases.unshift({
      version,
      date: new Date().toISOString(),
      urls
    });

    // Keep only last 20 releases
    downloads.releases = downloads.releases.slice(0, 20);

    fs.writeFileSync(this.localDownloadsPath, JSON.stringify(downloads, null, 2));

    console.log('✅ Download links updated');
    console.log(`   Local: ${this.localDownloadsPath}`);
  }
}

// Export for use in other scripts
module.exports = { DownloadLinksUpdater };

// Run if called directly
if (require.main === module) {
  const updater = new DownloadLinksUpdater();
  
  // Example usage
  const version = process.argv[2];
  const url = process.argv[3];
  
  if (!version || !url) {
    console.log('Usage: node update-download-links.js <version> <url>');
    process.exit(1);
  }
  
  updater.updateLinks(version, {
    mac: {
      arm64: url
    }
  });
}