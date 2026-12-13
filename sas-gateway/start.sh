#!/bin/bash
set -e

echo "Running database migrations..."
alembic upgrade head

echo "Starting application..."
# 2 workers: matches the 2-vCPU Fly VM. Each worker has its own DB pool of
# pool_size=5 + max_overflow=10, so total possible connections = 30. Confirm
# this stays under your Postgres max_connections before bumping further.
exec uvicorn app.main:app --host 0.0.0.0 --port 8080 --workers 2
