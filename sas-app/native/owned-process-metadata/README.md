# Owned process metadata

MIT-authored, public-SDK libproc inspector; source review and mocked checks do not authorize compilation or execution.

Minimum: the app declares macOS 13.0 (package.json build.mac.minimumSystemVersion, Electron 45's own LSMinimumSystemVersion; #579). This release is arm64-only. The helper explicitly targets macOS 11.0, the arm64 platform floor, rather than the local SDK default; resource verification in the producer workspace fails if any staged native (this helper included) needs a newer macOS than the app declares.

Build command shape (review before native execution):

    <xcrun --sdk macosx --find clang> -arch arm64 -isysroot <xcrun --sdk macosx --show-sdk-path> -mmacosx-version-min=11.0 -std=c11 -Wall -Wextra -Werror -O2 -fstack-protector-strong owned-process-metadata.c -lproc -o <owned-private-staging>/owned-process-metadata

The builder records exact resolved compiler, SDK version/build, arguments and source hashes. Only the staged binary and explicit receipts ship. No Apple utility is copied; no privilege bits or entitlement exceptions are needed.

Protocol 1: --pid <known PID> or --owned-group, JSON <=64KiB. observer is a full process record, including numeric birth and executable, not merely a PID. The adapter must match its spawned inspector PID and exact observer record before filtering that one group member. The group includes the invoking app and may include its supervisor and Electron helpers. No name-based filtering.

The helper returns only successful metadata, never absence. ESRCH emits PID_UNAVAILABLE_UNWITNESSED and fails: only an independent exact-handle exit witness could establish absence, and this protocol does not take one. EPERM, changed samples, capacity saturation and incomplete group inspection all fail. Non-ASCII executable paths are currently explicitly refused rather than lossy encoded. No partial JSON is emitted for inspection failures.

Source/native acceptance and separate listener controls remain required. The early candidate launch refusal stays in place.
