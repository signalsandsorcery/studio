#!/usr/bin/env bash
# The Linux x86-64 release plugin host (summoner-host) and its build inventory, from the sas-host-child revision
# linux-payload.json selects (hostChild: commit, sourceTree, lockSha256): the reviewed standalone producer, in-repo.
#
#   scripts/build-linux-host.sh <sas-host-child checkout at hostChild.commit> <VST3 SDK cache> <new output directory>
#
# Writes <out>/summoner-host and <out>/inventory.json (kind summoner-linux-build-inventory). #526: the inventory also
# records the protocol table the host compiled in (summoner-proto's codec.rs at the child's sas-engine-core pin, through
# linux-protocol-kinds.js), so staging can require it to cover the core's. Needs native Linux x86-64, the pinned Rust,
# git, readelf, python3 and node (12 or later).
set -euo pipefail
export LC_ALL=C
umask 077

die() { printf 'summoner-linux-build: %s\n' "$*" >&2; exit 2; }
digest() { sha256sum -- "$1" | cut -d' ' -f1; }
[[ $# -eq 3 ]] || die 'usage: build-linux-host.sh <source checkout> <VST3 SDK cache> <new output directory>'
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || die 'requires native Linux x86-64'
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
payload="$here/linux-payload.json"
kinds_reader="$here/linux-protocol-kinds.js"
[[ -f $payload && -f $kinds_reader ]] || die 'run from a sas-app checkout (scripts/linux-payload.json, linux-protocol-kinds.js)'
command -v node >/dev/null || die 'node is required (the protocol table reader)'
[[ -z ${SUMMONER_DEV_PLUGIN_ROOTS+x} ]] || die 'unset SUMMONER_DEV_PLUGIN_ROOTS for release-loading'
for name in RUSTFLAGS CARGO_ENCODED_RUSTFLAGS RUSTC RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER CARGO_BUILD_TARGET CC CXX AR CFLAGS CXXFLAGS LDFLAGS; do
  [[ -z ${!name+x} ]] || die "unset build override $name"
done
if compgen -e | grep -E '^CARGO_(PROFILE_|TARGET_)' >/dev/null; then
  die 'unset Cargo profile/target overrides'
fi

source=$(realpath -e -- "$1") || die 'source checkout does not exist'
sdk=$(realpath -e -- "$2") || die 'VST3 SDK cache does not exist'
out=$(realpath -m -- "$3")
parent=$(dirname -- "$out")
[[ -d $parent && ! -e $out && ! -L $out ]] || die 'output must be a new directory under an existing parent'
case "$out/" in "$source/"*|"$sdk/"*) die 'output must be outside the source checkout and SDK cache' ;; esac

# The selected source (linux-payload.json hostChild); the SDK pin file and the toolchain stay reviewed here.
read -r want_commit want_tree want_lock want_core_pin < <(python3 -I - "$payload" <<'PY'
import json, re, sys
h = json.load(open(sys.argv[1]))["selection"]["hostChild"]
c, t, l, p = h.get("commit", ""), h.get("sourceTree", ""), h.get("lockSha256", ""), h.get("corePin", "")
if not (re.fullmatch(r"[0-9a-f]{40}", c) and re.fullmatch(r"[0-9a-f]{40}", t) and re.fullmatch(r"[0-9a-f]{64}", l)
        and re.fullmatch(r"[0-9a-f]{40}", p)):
    sys.exit("linux-payload.json hostChild lacks a commit, sourceTree, lockSha256 or corePin")
print(c, t, l, p)
PY
) || die 'cannot read the selected host source from linux-payload.json'
want_sdk_pins=a4fbce599ca1f340587b1cc25872db297daf5f5787e12707b8844dc1269769e0
want_rust=58cf8f9c35b355199727627d07ae34a4e2846d67
git_at() { git -c core.fsmonitor=false -C "$1" "${@:2}"; }
clean() {
  local status
  status=$(git_at "$1" status --porcelain=v1 --untracked-files=all --ignored=matching) || return 1
  [[ -z $status ]]
}
[[ $(git_at "$source" rev-parse --show-toplevel) == "$source" ]] || die 'source must be the checkout root'
[[ $(git_at "$source" rev-parse HEAD) == "$want_commit" ]] || die "source HEAD is not the selected $want_commit"
[[ $(git_at "$source" rev-parse 'HEAD^{tree}') == "$want_tree" ]] || die "source tree does not match reviewed $want_tree"
clean "$source" || die 'source checkout is dirty or has extra files'
[[ $(digest "$source/Cargo.lock") == "$want_lock" ]] || die 'Cargo.lock differs from the reviewed lock'
pins="$source/testkit/plugins/vst3-sdk.pins"
[[ $(digest "$pins") == "$want_sdk_pins" ]] || die 'VST3 SDK pin file differs from review'
rust=$(cd "$source" && rustc -vV)
grep -Fxq "commit-hash: $want_rust" <<<"$rust" || die 'requires the pinned Rust 1.99.1 compiler (rust-toolchain.toml)'
grep -Fxq 'host: x86_64-unknown-linux-gnu' <<<"$rust" || die 'wrong Rust target host'

# Validate precisely the detached inputs the upstream helper will resolve.
while read -r name origin revision license; do
  case "$name" in ''|'#'*) continue ;; esac
  suffix=; [[ $name == vst3sdk ]] || suffix="-$name"
  found=
  for candidate in "$sdk"/.fetch-*"$suffix"; do
    [[ -d $candidate/.git ]] || continue
    if [[ -z $suffix && $candidate =~ -(pluginterfaces|base|public\.sdk)$ ]]; then continue; fi
    [[ $(cat "$candidate/.git/HEAD") == "$revision" ]] || continue
    clean "$candidate" || die "VST3 SDK input $name is dirty or has extra files"
    [[ -z $found ]] || die "VST3 SDK input $name is ambiguous"
    found=$candidate
  done
  [[ -n $found ]] || die "pinned VST3 SDK input $name is missing"
done < "$pins"

export SUMMONER_VST3_SDK_CACHE="$sdk"
export CARGO_INCREMENTAL=0
verified_sdk=$("$source/tools/vst3-sdk.sh")
[[ $verified_sdk == "$sdk/root" ]] || die 'unexpected verified VST3 SDK root'

work=$(mktemp -d "${TMPDIR:-/tmp}/summoner-linux-build.XXXXXX")
# #532: reproducible bytes. rustc names each codegen unit's LLVM module by its object path in the target directory,
# and LLVM derives the `.llvm.<hash>` suffix of promoted local symbols (and so the linker's build ID) from it;
# --remap-path-prefix does not reach those names. So the target directory is ONE fixed absolute path on every machine,
# made here exclusively (an existing one is refused, never reused or removed), and the host is built twice, from
# clean, in it: the two must be byte-identical or nothing is produced.
build_root=/tmp/summoner-linux-host-build
mkdir -m 0700 -- "$build_root" 2>/dev/null ||
  die "$build_root exists (another build is running, or a stale one was left: remove it yourself)"
trap 'rm -rf -- "$build_root"' EXIT
export CARGO_TARGET_DIR="$build_root/target"
export CARGO_ENCODED_RUSTFLAGS
CARGO_ENCODED_RUSTFLAGS=$("$source/tools/release-remap.sh" | paste -sd $'\x1f' -)
args=(build --locked --offline --release --target x86_64-unknown-linux-gnu
  -p summoner-host --no-default-features --features release-loading --bin summoner-host
  --message-format=json-render-diagnostics)
host="$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/summoner-host"
for pass in 1 2; do
  rm -rf -- "$CARGO_TARGET_DIR"
  (cd "$source"; cargo "${args[@]}") > "$work/cargo-$pass.json"
  clean "$source" || die 'source checkout changed during build'
  [[ -f $host && ! -L $host && -x $host ]] || die 'expected ELF is missing'
  install -m 0755 -- "$host" "$work/summoner-host-$pass"
done
first=$(digest "$work/summoner-host-1")
second=$(digest "$work/summoner-host-2")
[[ $first == "$second" ]] || die "not reproducible: two clean builds of one source differ ($first, $second)"
cp -- "$work/cargo-2.json" "$work/cargo.json"
"$source/tools/no-home-paths.sh" "$host"
expected_source=$("$source/tools/source-hash.sh")

# #526: the protocol table this host compiled in. summoner-proto comes from the child's ONE sas-engine-core pin;
# Cargo's resolved copy of it (cargo metadata, locked and offline) must be that commit, read through git at it.
core_revs=$(sed -n 's/^[a-z0-9_-]* = { git = "ssh:\/\/git@github.com\/shiehn\/sas-engine-core.git", rev = "\([0-9a-f]\{40\}\)".*/\1/p' "$source/Cargo.toml" | sort -u)
[[ -n $core_revs && $(wc -l <<<"$core_revs") -eq 1 ]] || die 'the child must pin sas-engine-core at exactly one rev'
[[ $core_revs == "$want_core_pin" ]] || die "the child pins sas-engine-core $core_revs, not the selected corePin $want_core_pin"
(cd "$source"; cargo metadata --locked --offline --format-version 1) > "$work/metadata.json"
proto_root=$(python3 -I - "$work/metadata.json" "$core_revs" <<'PY'
import json, os, sys
meta, rev = json.load(open(sys.argv[1])), sys.argv[2]
found = [p for p in meta["packages"] if p["name"] == "summoner-proto"]
if len(found) != 1:
    sys.exit(f"expected one summoner-proto package, found {len(found)}")
p = found[0]
if not (p.get("source") or "").startswith("git+") or (p["source"].rsplit("#", 1) + [""])[1] != rev:
    sys.exit(f"summoner-proto does not come from the child's core pin {rev}: {p.get('source')}")
root = os.path.dirname(os.path.dirname(os.path.dirname(p["manifest_path"])))
if p["manifest_path"] != os.path.join(root, "crates", "summoner-proto", "Cargo.toml"):
    sys.exit("summoner-proto is not at crates/summoner-proto in its repository")
print(root)
PY
) || die 'cannot resolve summoner-proto at the child core pin'
node "$kinds_reader" --git "$proto_root" "$core_revs" > "$work/protocol.json" || die 'cannot read the protocol table at the child core pin'

stage=$(mktemp -d "$parent/.summoner-linux-stage.XXXXXX")
python3 -I - "$work/cargo.json" "$host" "$stage/inventory.json" "$source" "$want_tree" "$want_lock" \
  "$pins" "$want_sdk_pins" "$expected_source" "$work/protocol.json" "$core_revs" <<'PY'
import hashlib
import json
from pathlib import Path
import re
import struct
import subprocess
import sys

messages, host, inventory, source, tree, lock, pins, pin_digest, expected_source_id, protocol_file, core_rev = sys.argv[1:]
host = Path(host)
expected_features = {
    "summoner-host": {"release-loading"},
    # The child's host enables summoner-sys's `editor` on every OS (host.rs uses summoner_sys::editor; on Linux its
    # windows answer Unsupported), so a child-built release host carries it.
    "summoner_sys": {"editor", "release-loading", "vst3"},
}
selected = {}
with open(messages, encoding="utf-8") as stream:
    for line in stream:
        artifact = json.loads(line)
        if artifact.get("reason") != "compiler-artifact":
            continue
        target = artifact["target"]["name"]
        if target not in expected_features:
            continue
        if target in selected or set(artifact["features"]) != expected_features[target]:
            sys.exit(f"unexpected or ambiguous Cargo features for {target}: {artifact['features']}")
        if target == "summoner-host" and artifact.get("executable") != str(host):
            sys.exit("Cargo did not identify the expected executable")
        selected[target] = sorted(artifact["features"])
if selected.keys() != expected_features.keys():
    sys.exit("missing Cargo feature evidence")

data = host.read_bytes()
if data[:7] != b"\x7fELF\x02\x01\x01" or struct.unpack_from("<H", data, 18)[0] != 62:
    sys.exit("expected little-endian Linux x86-64 ELF")

def command(*args):
    return subprocess.check_output(args, encoding="utf-8").strip()

source_id = command(str(host), "--source-hash")
if source_id != expected_source_id or not re.fullmatch(r"[0-9a-f]{64}", source_id):
    sys.exit("embedded source ID mismatch")

dynamic = command("readelf", "--wide", "--dynamic", str(host))
if "(RPATH)" in dynamic or "(RUNPATH)" in dynamic:
    sys.exit("unexpected ELF runtime search path")
notes = command("readelf", "--notes", str(host))
loader = command("readelf", "--wide", "--program-headers", str(host))
dependencies = re.findall(r"\(NEEDED\).*?\[([^]]+)\]", dynamic)
build_id = re.search(r"Build ID: ([0-9a-f]+)", notes)
interpreter = re.search(r"Requesting program interpreter: ([^]]+)", loader)
if not build_id or not interpreter or not dependencies:
    sys.exit("incomplete ELF metadata")

protocol = json.loads(Path(protocol_file).read_text(encoding="utf-8"))
if protocol.get("commit") != core_rev or not protocol.get("kinds"):
    sys.exit("protocol table is not from the child's core pin")
missing = [name for name, _ in protocol["kinds"] if "." in name and name.encode() not in data]
if missing:
    sys.exit(f"the host executable lacks protocol kinds its table lists: {missing}")

sdk = {}
for line in Path(pins).read_text().splitlines():
    fields = line.split()
    if fields and not fields[0].startswith("#"):
        name, url, commit, license_sha256 = fields
        sdk[name] = {"repository": url, "commit": commit, "licenseSha256": license_sha256}

record = {
    "kind": "summoner-linux-build-inventory",
    "sourceTree": tree,
    "checkoutHead": command("git", "-C", source, "rev-parse", "HEAD"),
    "lockSha256": lock,
    "sdkPinsSha256": pin_digest,
    "sdk": sdk,
    "target": "x86_64-unknown-linux-gnu",
    "profile": "release",
    "cargoFeatures": selected,
    "toolchain": {
        "rustc": command("rustc", "-vV"),
        "cargo": command("cargo", "--version"),
        "cxx": command("c++", "--version").splitlines()[0],
        "ld": command("ld", "--version").splitlines()[0],
    },
    "elf": {
        "relativePath": "summoner-host",
        "machine": 62,
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "sourceId": source_id,
        "buildId": build_id.group(1),
        "interpreter": interpreter.group(1),
        "libraries": sorted(dependencies),
    },
    "protocol": protocol,
}
Path(inventory).write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")
PY
install -m 0755 "$host" "$stage/summoner-host"
mv -T --no-clobber -- "$stage" "$out"
[[ ! -e $stage ]] || die 'output was created by another process'
printf 'Linux build inventory at %s (reproducible: two clean builds %s; build logs retained at %s)\n' "$out" "$first" "$work"
