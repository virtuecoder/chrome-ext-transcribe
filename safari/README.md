# Safari build (Just Transcribe app)

## Build and install

From the repository root:

```sh
just safari-build    # sync browser resources; build, embed and sign native code
just safari-check    # signature/sandbox checks + real sandboxed XPC → Python request
just safari-install  # build and install /Applications/Just Transcribe.app
just safari          # build, install and launch the app
```

The build uses the existing Developer ID Application signing identity. Xcode
and its command-line tools must be installed, with access to the signing key.
Build through these recipes or `./safari/sync-extension.sh`: Xcode alone does
not embed the native host helper.

In Safari Settings → Extensions, enable **YouTube Transcribe** and grant access
to `www.youtube.com`. For a local build, enable **Allow unsigned extensions** in
Safari Settings → Developer after each Safari restart. To install a notarized build
that works across restarts, use `just safari-install <notary-profile>` with a
Keychain profile configured through `xcrun notarytool store-credentials`.

## Native messaging

Safari routes `runtime.sendNativeMessage` to `SafariWebExtensionHandler.swift`;
it does not use Chrome's stdio native-host manifest. macOS requires this app
extension to have the App Sandbox entitlement; without it PlugInKit rejects
registration with “plug-ins must be sandboxed”.

The sandboxed handler sends JSON through a private, embedded XPC service
(`com.jk.Just-Transcribe.NativeHost`). That helper runs outside the extension
sandbox and invokes the same Python host as Chrome:
`~/work/toolkit/scripts/just-transcribe-host` using `/usr/local/bin/python3`.
The helper is bundled under the extension's `Contents/XPCServices`; it has no
network listener or globally registered Mach service.

The helper starts each transcription in a separate Python process using
Chrome's UInt32 little-endian length-prefixed JSON protocol. Safari polls the
helper for the result using short native messages, so a long transcription
can finish after Safari would expire a single reply. The helper keeps jobs
parallel and rejects duplicate requests for the same video while it runs.
Transcription, model selection and summaries stay in the Python host.

`just safari-check` builds a temporary sandboxed client with the actual helper
and requests `get_model`. This verifies both the sandbox boundary and Python
host access without starting a transcription. Full video transcription is a
separate manual check.

## Updating browser code

The Safari bundle contains copies of the root extension resources. After
changing `background.js`, `content.js`, `popup.*` or `manifest.json`, rebuild
and reinstall using `just safari-install`.
