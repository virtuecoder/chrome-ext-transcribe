#!/bin/sh
# Build the sandboxed Safari extension and its private native-host XPC service.
set -eu
cd "$(dirname "$0")"
ROOT="$PWD"
NOTARY_PROFILE=${1:-}
TIMESTAMP=--timestamp=none
if [ -n "$NOTARY_PROFILE" ]; then
    xcrun notarytool history --keychain-profile "$NOTARY_PROFILE" --no-progress >/dev/null
    TIMESTAMP=--timestamp
fi

RESOURCES="Just Transcribe/Just Transcribe Extension/Resources"
for f in manifest.json background.js content.js popup.html popup.js icon16.png icon48.png icon128.png; do
    cp "../$f" "$RESOURCES/$f"
done

xcodebuild -quiet -project "Just Transcribe/Just Transcribe.xcodeproj" \
    -scheme "Just Transcribe" -configuration Release \
    -derivedDataPath "$ROOT/Just Transcribe/build" build

APP="$ROOT/Just Transcribe/build/Build/Products/Release/Just Transcribe.app"
EXT="$APP/Contents/PlugIns/Just Transcribe Extension.appex"
SERVICE="$EXT/Contents/XPCServices/com.jk.Just-Transcribe.NativeHost.xpc"
mkdir -p "$SERVICE/Contents/MacOS"
xcrun swiftc -O -target "$(uname -m)-apple-macos12.0" \
    NativeHost/NativeHostProtocol.swift NativeHost/NativeHost.swift NativeHost/main.swift \
    -o "$SERVICE/Contents/MacOS/NativeHost"
cat > "$SERVICE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.jk.Just-Transcribe.NativeHost</string>
<key>CFBundleExecutable</key><string>NativeHost</string>
<key>CFBundlePackageType</key><string>XPC!</string>
<key>CFBundleVersion</key><string>1</string>
<key>XPCService</key><dict><key>ServiceType</key><string>Application</string></dict>
</dict></plist>
PLIST

# Preserve Xcode's entitlements, particularly app-sandbox on the extension.
# Re-sign from the innermost bundle out after embedding the private service.
IDENTITY="Developer ID Application"
codesign --force --sign "$IDENTITY" --options runtime "$TIMESTAMP" "$SERVICE"
codesign --force --sign "$IDENTITY" --preserve-metadata=entitlements,requirements,flags "$TIMESTAMP" "$EXT"
codesign --force --sign "$IDENTITY" --preserve-metadata=entitlements,requirements,flags "$TIMESTAMP" "$APP"
codesign --verify --deep --strict "$APP"

if [ -n "$NOTARY_PROFILE" ]; then
    NOTARY_DIR=$(mktemp -d)
    trap 'rm -rf "$NOTARY_DIR"' EXIT
    ARCHIVE="$NOTARY_DIR/Just Transcribe.zip"
    ditto -c -k --keepParent "$APP" "$ARCHIVE"
    xcrun notarytool submit "$ARCHIVE" --keychain-profile "$NOTARY_PROFILE" --wait
    xcrun stapler staple "$APP"
    xcrun stapler validate "$APP"
fi
echo "Built: $APP"
