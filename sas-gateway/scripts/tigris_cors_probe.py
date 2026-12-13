#!/usr/bin/env python3
"""Post-deploy check that the web origin can still fetch presigned Tigris
objects cross-origin (runbook §4). Runs the in-image probe over `fly ssh`
(the machine holds the bucket credentials) and exits 1 unless it reports ok.

    scripts/tigris_cors_probe.py [--app sas-gateway] [--machine <id>] [--origin https://sas-gateway.fly.dev]

Needs `fly auth login` (run unsandboxed). Read-only: it presigns, it never writes.
"""
import argparse
import subprocess
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description="Tigris CORS post-deploy probe")
    parser.add_argument("--app", default="sas-gateway")
    parser.add_argument("--machine", default=None, help="an app machine id (default: fly picks one)")
    parser.add_argument("--origin", default="https://sas-gateway.fly.dev")
    args = parser.parse_args()
    cmd = ["fly", "ssh", "console", "-a", args.app]
    if args.machine:
        cmd += ["--machine", args.machine]
    cmd += ["-C", f"python -m app.services.arranger.cors_probe --origin {args.origin}"]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    out = "\n".join(line for line in proc.stdout.splitlines() if not line.startswith("Connecting"))
    print(out)
    if proc.returncode != 0 and proc.stderr:
        print(proc.stderr[-1000:], file=sys.stderr)
    # fly ssh's exit status isn't a reliable relay of the remote one: trust the verdict line.
    return 0 if "RESULT: ok" in out else 1


if __name__ == "__main__":
    sys.exit(main())
