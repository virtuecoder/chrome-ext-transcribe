#!/bin/sh
# Copy the current extension files from the repo root into the Safari app's
# Resources folder, then rebuild the app. Run this after changing
# background.js / content.js / popup.* / manifest.json for the Chrome build.
set -e

cd "$(dirname "$0")"
RESOURCES="Just Transcribe/Just Transcribe Extension/Resources"

for f in manifest.json background.js content.js popup.html popup.js icon16.png icon48.png icon128.png; do
  cp "../$f" "$RESOURCES/$f"
done

echo "Synced. Rebuilding..."
cd "Just Transcribe"
xcodebuild -scheme "Just Transcribe" -configuration Debug build >/dev/null
echo "Built: $(xcodebuild -scheme 'Just Transcribe' -configuration Debug -showBuildSettings 2>/dev/null | awk '/ BUILT_PRODUCTS_DIR/{print $3}')/Just Transcribe.app"
