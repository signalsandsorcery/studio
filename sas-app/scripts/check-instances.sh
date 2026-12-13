#!/bin/bash

# Check for running Electron instances

echo "=== Checking for Electron Instances ==="
echo ""

# Count processes
ELECTRON_PROCS=$(ps aux | grep -i electron | grep -v grep | wc -l | tr -d ' ')
echo "Total Electron-related processes: $ELECTRON_PROCS"
echo ""

# Show detailed process list
echo "=== Process Details ==="
ps aux | grep -i "[E]lectron" | head -20

echo ""
echo "=== App-Specific Processes ==="
ps aux | grep -i "[s]ignals-and-sorcery" | head -20

echo ""
echo "=== Listening on port 5173 (Vite dev server) ==="
lsof -i :5173 2>/dev/null || echo "Nothing listening on port 5173"

echo ""
echo "=== Open Windows ==="
osascript -e 'tell application "System Events" to get name of every process whose background only is false' | grep -i electron || echo "No Electron windows found"
