#!/bin/sh
set -eu
cd "$(dirname "$0")"
APP="$PWD/Just Transcribe/build/Build/Products/Release/Just Transcribe.app"
EXT="$APP/Contents/PlugIns/Just Transcribe Extension.appex"
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT
codesign --verify --deep --strict "$APP"
for BUNDLE in "$APP" "$EXT"; do
    codesign -d --entitlements :- "$BUNDLE" > "$TMP_DIR/entitlements.plist" 2>/dev/null
    if [ "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.get-task-allow' "$TMP_DIR/entitlements.plist" 2>/dev/null)" = true ]; then
        echo "Release bundle allows debugger attachment: $BUNDLE" >&2
        exit 1
    fi
done
[ "$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.app-sandbox' "$TMP_DIR/entitlements.plist")" = true ]

PROBE="$TMP_DIR/Probe.app"
mkdir -p "$PROBE/Contents/MacOS" "$PROBE/Contents/XPCServices"
ditto "$EXT/Contents/XPCServices/com.jk.Just-Transcribe.NativeHost.xpc" "$PROBE/Contents/XPCServices/com.jk.Just-Transcribe.NativeHost.xpc"
xcrun swiftc NativeHost/NativeHostProtocol.swift NativeHost/Probe.swift -o "$PROBE/Contents/MacOS/Probe"
cat > "$PROBE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.jk.Just-Transcribe.BridgeProbe</string>
<key>CFBundleExecutable</key><string>Probe</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
cat > "$TMP_DIR/sandbox.plist" <<'PLIST'
<?xml version="1.0"?><plist version="1.0"><dict>
<key>com.apple.security.app-sandbox</key><true/>
</dict></plist>
PLIST
codesign --force --sign "Developer ID Application" --entitlements "$TMP_DIR/sandbox.plist" --timestamp=none "$PROBE"
"$PROBE/Contents/MacOS/Probe"
