/**
 * #561: the macOS arm64 adapter for the shared publication flow (release-platform.js). Its steps are the release
 * manager's own methods, in the order release.js ran them before the flow was shared: the docs checkout synced and the
 * release notes live before any upload, the DMG uploaded, the bucket's downloads.json written and verified, the docs
 * deployed and verified, the version sources checked again, then the commit and tag.
 */

const publication = require('./release-publication');

/**
 * @param manager a ReleaseManager (release.js)
 * @param release `{ version, artifacts, publishCurrent, platform }`: the version being published, the verified DMG
 *   path(s), whether this run publishes the current version without a bump, and the release platform ('mac')
 */
function macAdapter(manager, { version, artifacts, publishCurrent, platform = 'mac' }) {
  const arch = publication.releaseArch(platform);
  return {
    platform,
    keys: [[platform, arch]],

    async beforeUpload() {
      // 9. Sync the clean docs checkout before publishing the version's notes.
      // 9b. S-903 (review MED-1): then the release notes go live on the docs site and are verified there, BEFORE the
      // DMG or downloads.json (the URL every installed app polls) is uploaded. A failure here uploads nothing.
      const docsSynced = await manager.syncDocsRepo();
      if (!docsSynced) throw new Error('Required docs sync did not complete');
      const releaseNotes = await manager.publishReleaseNotes(version);
      manager.releaseNotesUrl = releaseNotes ? releaseNotes.pageUrl : null;
    },

    recoverBeforeUpload() {
      manager.logRecoveryBeforeUpload(version, !publishCurrent);
    },

    async upload() {
      const uploadResults = [];
      for (const artifact of artifacts) {
        const result = await manager.uploadToGCP(artifact, version);
        if (!result) throw new Error('Required upload did not complete');
        uploadResults.push(result);
      }
      if (uploadResults.length !== 1) throw new Error('Exactly one arm64 upload is required');
      return uploadResults.map(entry => ({ key: [platform, arch], entry: { ...entry, version } }));
    },

    async manifest(uploads) {
      // The docs build renders its platform links from the manifest.
      manager.updateDownloadsJSON(version, uploads.map(u => u.entry), platform, manager.releaseNotesUrl);
      const source = uploads[0].entry.sourceUrl;
      if (manager.downloadPreview && manager.downloadPreview.entry?.sourceUrl !== source) {
        throw new Error(`The manifest entry does not name the installer's source (${source}): update release.js`);
      }
      // Pre-publish gate: validate the local manifest references this platform's artifact at the expected version
      // BEFORE pushing to GCP. Closes the v2.45.0 gap where a partial release silently published an incomplete
      // manifest; the post-flight verify caught it but the broken manifest was already live. Throws on inconsistency.
      manager.verifyLocalDownloadsManifest(version, platform);
      await manager.uploadDownloadsManifest(version, platform);
      return { writes: manager.manifestPublication?.writes };
    },

    async docs() {
      await manager.deployDocs(platform);
    },

    async afterDocs() {
      // 11b. Post-step: re-verify all sources agree on the new version. Catches cases where one of the writes
      // silently no-op'd (regex didn't match, partial commit, etc.): same class of bug as the 2.43.0 incident, just
      // on the way out instead of on the way in.
      manager.log('\n🔎 Post-step: verifying version consistency at v' + version + '...', 'cyan');
      const postcheck = manager.verifyVersionConsistency(version, platform);
      if (!postcheck.ok) {
        manager.log('\n❌ Post-release version consistency check FAILED', 'red');
        for (const err of postcheck.errors) {
          manager.log(`   • ${err}`, 'red');
        }
        manager.log('\nThe release pipeline left the workspace in an inconsistent state.', 'red');
        manager.log('Inspect the failures above and run npm run verify:versions after fixing.', 'yellow');
        throw new Error('Post-release version consistency check failed');
      }
      manager.log(`  ✅ All sources confirmed at v${version}`, 'green');
    },

    // 12. Commit + tag the version bump now that the artifact + manifest are live, so the OTHER platform can
    // `git pull` the bump and publish this version with bump type `current`. Publish-current verifies the shared tag
    // already on origin. A pending push needs fresh consent.
    finalize: () => manager.commitAndTag(version),
  };
}

module.exports = { macAdapter };
