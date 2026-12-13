#!/bin/bash
echo "Checking release dependencies..."
echo ""

check_cmd() {
  if command -v $1 &> /dev/null; then
    echo "✅ $1: $(command -v $1)"
  else
    echo "❌ $1: NOT FOUND"
  fi
}

check_cmd node
check_cmd npm
check_cmd git
check_cmd python3
check_cmd xcode-select
check_cmd xcrun
check_cmd gcloud
check_cmd gsutil
check_cmd gh
check_cmd npx

echo ""
echo "Checking signing certificate..."
security find-identity -v -p codesigning | grep "Developer ID Application" || echo "❌ No Developer ID certificate found"

echo ""
echo "Checking notarization profile..."
xcrun notarytool history --keychain-profile "notarytool-password" &> /dev/null && echo "✅ Notarization profile configured" || echo "❌ Notarization profile not found"

echo ""
echo "Checking GCP authentication..."
gcloud auth list --filter=status:ACTIVE --format="value(account)" || echo "❌ Not authenticated with GCP"
