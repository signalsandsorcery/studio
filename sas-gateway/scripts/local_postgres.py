"""A disposable local PostgreSQL 16 for deploy verification (S-074).

No Docker, no Homebrew server: pgserver (requirements-dev.txt) ships the
Postgres binaries in a wheel and runs them from a user-level data directory
over a unix socket. Nothing touches prod or any shared database.

    .venv/bin/python scripts/local_postgres.py start [DATA_DIR]   # prints the URL
    .venv/bin/python scripts/local_postgres.py stop  [DATA_DIR]

Then, e.g.:
    SAS_TEST_POSTGRES_URL="$(… start)" .venv/bin/python -m pytest tests/test_arranger_postgres.py -q
The tests create and drop their own databases on that server.
"""
import os
import sys

DEFAULT_DIR = os.path.join(os.path.expanduser("~"), ".cache", "sas-gateway-pg")


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] not in ("start", "stop"):
        print(__doc__, file=sys.stderr)
        return 2
    import pgserver

    data_dir = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else DEFAULT_DIR)
    if sys.argv[1] == "start":
        server = pgserver.get_server(data_dir, cleanup_mode=None)
        print(server.get_uri())
        return 0
    server = pgserver.get_server(data_dir, cleanup_mode="stop")
    server.cleanup()
    print(f"stopped {data_dir}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
