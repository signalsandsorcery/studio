#!/bin/bash

# Script to clear Signals & Sorcery app data and cache

APP_NAME="signals-and-sorcery"
APP_SUPPORT_DIR="$HOME/Library/Application Support/$APP_NAME"

echo "================================================"
echo "Signals & Sorcery - Clear App Data"
echo "================================================"
echo ""
echo "This will clear all cached data including:"
echo "  - Saved API keys"
echo "  - Onboarding status"
echo "  - Browser cache and cookies"
echo "  - Session data"
echo ""
echo "App data location: $APP_SUPPORT_DIR"
echo ""
read -p "Are you sure you want to clear all app data? (y/N): " confirm

if [[ $confirm == [yY] || $confirm == [yY][eE][sS] ]]; then
    if [ -d "$APP_SUPPORT_DIR" ]; then
        echo "Removing app data..."
        rm -rf "$APP_SUPPORT_DIR"
        echo "✓ App data cleared successfully"
    else
        echo "No app data found to clear"
    fi
    
    # Also clear any old settings files
    rm -f "$HOME/Library/Application Support/Signals And Sorcery.settings" 2>/dev/null
    rm -f "$HOME/Library/Application Support/SignalsAndSorcery.settings" 2>/dev/null
    
    echo ""
    echo "The app will start fresh next time you launch it."
else
    echo "Cancelled - no data was cleared"
fi