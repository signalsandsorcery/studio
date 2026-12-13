# Join-v3: required packaged metadata helper (parent relay to Mencius)

Supersedes join-v2 only for the mandatory metadataHelper descriptor and acknowledgement echo. JSON schema remains 1; join-v3 names this coordinated source revision, not a new optional wire field. Old contracts without metadataHelper must be refused. Mode, nonce, root/layout, exact ports, authentication, supervision and safety evidence requirements remain unchanged. No candidate launch authorization or gate removal.

Required contract AND bootstrap-ready acknowledgement field:

```json
{"metadataHelper":{"schema":1,"relativePath":"release-smoke/arm64/owned-process-metadata","sha256":"<64 lowercase hex signed executable bytes>","stageReceiptSha256":"<64 lowercase hex staged-from.json exact bytes>"}}
```

No extra descriptor keys. Resolve only under validated app Contents/Resources; no environment helper or arbitrary absolute path. Hegel emitter calls Mencius-owned process-metadata-artifact.validate(appRoot, resources, true) after canonical scratch/candidate path validation and before runtime creation. This validates current source/staging/signed-byte inventory. Descriptor is copied into immutable contract bytes. Adapter validates it again before launch, requires exact acknowledgement echo, binds it into the final headless receipt, and revalidates it after process cleanup along with bundle/DMG/source pins. Missing/stale helper fails before port reservation; changed helper cannot yield passing receipt.

Mencius owns strict TS schema, helper resolution/invocation, numeric birth identity, observer filtering and ack emission. TS implementation must require this descriptor before bootstrap and echo the validated value. Hegel edits no app src. The existing strict TS schema may reject this new mandatory field until the coordinated join lands: that is an explicit version mismatch, not permission for fallback.

Mock fixtures now carry explicit inert descriptor hashes; no native fixture source/profile was changed. Source tests do not prove helper execution, libproc semantics or candidate launch safety. Candidate launch refusal remains held pending parent review and required native acceptance. Authoritative helper design/source packet: /private/tmp/mac-a-s855-helper-native-review.md.
