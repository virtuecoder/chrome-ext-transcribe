# Safari build (Just Transcribe app)

A Safari port of the YouTube Transcribe Chrome extension, packaged as a
macOS app via `safari-web-extension-converter`.

## How native messaging works here

Safari does **not** support Chrome-style stdio native-messaging hosts (the
`com.jk.just_transcribe.json` manifest is Chrome-only). In Safari,
`browser.runtime.sendNativeMessage` always routes to
`SafariWebExtensionHandler.swift` inside this app.

That handler is a bridge: it frames the message in Chrome's native-messaging
wire format (little-endian UInt32 length prefix + JSON) and feeds it to the
same Python host script the Chrome extension uses
(`~/work/toolkit/scripts/just-transcribe-host`). One host process per
request, so parallel transcriptions work the same way as in Chrome. All
transcription/summary/model logic stays in the Python host — nothing is
duplicated in Swift.

## Rebuilding after changing the extension

The Safari app embeds its **own copy** of the extension files in
`Just Transcribe/Just Transcribe Extension/Resources/`. After editing
`background.js`, `content.js`, `popup.*` or `manifest.json` at the repo
root, sync and rebuild:

```sh
./safari/sync-extension.sh
```

## Installing

1. Build: open `safari/Just Transcribe/Just Transcribe.xcodeproj` in Xcode
   and run the "Just Transcribe" scheme (or `xcodebuild` — the app lands in
   DerivedData `Debug/Just Transcribe.app`).
2. Launch the built `Just Transcribe.app` once (it registers with
   LaunchServices).
3. If you're not in a paid Apple Developer signing setup, enable unsigned
   extensions: Safari → **Develop → Allow Unsigned Extensions** (this needs
   to be re-done after Safari restarts).
4. Safari → **Settings → Extensions** → enable **Just Transcribe Extension**.
   Grant it access to `www.youtube.com` when prompted (or pre-approve in the
   extension's per-site settings).

## Differences vs. Chrome build

- Native messaging goes through a Swift bridge instead of the Chrome host
  manifest; messages are routed by app bundle (`com.jk.Just-Transcribe`),
  not by extension ID.
- `background.js` detects Safari via user agent and uses
  `sendNativeMessage` (request/reply, held open for the whole transcription)
  instead of `connectNative` ports — Safari's supported long-request path.
- Everything else (content script, popup, queue/parallel behavior, error
  toasts) is shared code.
