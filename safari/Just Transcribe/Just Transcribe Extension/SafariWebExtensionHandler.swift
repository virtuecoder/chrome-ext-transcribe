//
//  SafariWebExtensionHandler.swift
//  Just Transcribe Extension
//
//  Bridges extension messages to the existing Python native-messaging host
//  used by the Chrome build (~/work/toolkit/scripts/just-transcribe-host).
//
//  Safari has no Chrome-style stdio host manifest: browser.runtime
//  .sendNativeMessage always routes to this handler inside the containing
//  app. To reuse the Chrome host unchanged, the handler speaks Chrome's
//  native-messaging wire format to it: a little-endian UInt32 length prefix
//  followed by JSON on stdin, the same framing back on stdout. The host
//  handles exactly one request per process, which matches Safari's one
//  beginRequest/completeRequest per sendNativeMessage - and one process per
//  request means parallel transcriptions stay parallel, just like Chrome.
//

import Foundation
import SafariServices
import os.log

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    private let pythonPath = "/usr/local/bin/python3"
    private let hostPath = "/Users/jk/work/toolkit/scripts/just-transcribe-host"

    // Keep above the client-side watchdog in content.js (2 hours) so the
    // host's own timeout error is what the user sees, not a bridge timeout.
    private let replyTimeout: TimeInterval = 2 * 60 * 60 + 300

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message = request?.userInfo?[SFExtensionMessageKey]

        os_log(
            "Received native message: %{public}@", type: .debug,
            String(describing: message)
        )

        // Transcriptions can run for hours; do the blocking host round-trip
        // off the main thread and complete the request exactly once, from
        // there.
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            let result = runHost(with: message)
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: result]
            context.completeRequest(
                returningItems: [response], completionHandler: nil
            )
        }
    }

    // MARK: - Host bridge

    private func runHost(with message: Any?) -> [String: Any] {
        let payload: Data
        do {
            payload = try JSONSerialization.data(
                withJSONObject: message ?? [:]
            )
        } catch {
            return [
                "status": "error",
                "message": "Message is not JSON-serializable: \(error.localizedDescription)",
            ]
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: pythonPath)
        process.arguments = [hostPath]

        // App extension processes get a minimal PATH; the host shells out to
        // `just`, `open`, VS Code etc., so give it the usual tool directories.
        var environment = ProcessInfo.processInfo.environment
        let extraPaths =
            "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        environment["PATH"] = extraPaths + ":" + (environment["PATH"] ?? "")
        process.environment = environment

        let inPipe = Pipe()
        let outPipe = Pipe()
        process.standardInput = inPipe
        process.standardOutput = outPipe
        // The host writes its own log file; ignore stderr so it can never
        // fill an unread pipe and deadlock the bridge.
        process.standardError = FileHandle.nullDevice

        do {
            try process.run()
        } catch {
            return [
                "status": "error",
                "message": "Could not launch native host: \(error.localizedDescription)",
            ]
        }

        // Watchdog: kill the host if it never replies. The content script's
        // own watchdog gives up before this fires, so this is a safety net.
        let timeoutLock = NSLock()
        var timedOut = false
        DispatchQueue.global().asyncAfter(
            deadline: .now() + replyTimeout
        ) { [weak process] in
            timeoutLock.lock()
            timedOut = true
            timeoutLock.unlock()
            guard let process, process.isRunning else { return }
            process.terminate()
        }

        defer {
            if process.isRunning {
                process.terminate()
            }
        }

        // Write the framed request, then close stdin (the host reads exactly
        // one message; EOF afterwards is expected and harmless).
        do {
            let writeHandle = inPipe.fileHandleForWriting
            var header = UInt32(payload.count).littleEndian
            try withUnsafeBytes(of: &header) { buffer in
                try writeHandle.write(contentsOf: Data(buffer))
            }
            try writeHandle.write(contentsOf: payload)
            try writeHandle.close()
        } catch {
            return [
                "status": "error",
                "message": "Could not send message to native host: \(error.localizedDescription)",
            ]
        }

        // Read the framed reply (blocking on this background thread).
        let readHandle = outPipe.fileHandleForReading
        let headerData = readHandle.readData(ofLength: 4)
        guard headerData.count == 4 else {
            timeoutLock.lock()
            let wasTimeout = timedOut
            timeoutLock.unlock()
            if wasTimeout {
                return [
                    "status": "error",
                    "message": "Native host timed out after \(Int(replyTimeout / 60)) minutes",
                ]
            }
            return [
                "status": "error",
                "message": "Native host disconnected without a reply",
            ]
        }

        var length: UInt32 = 0
        for (index, byte) in headerData.enumerated() {
            length |= UInt32(byte) << (8 * UInt32(index))
        }

        let body = readHandle.readData(ofLength: Int(length))
        guard body.count == Int(length) else {
            return [
                "status": "error",
                "message": "Native host reply was truncated",
            ]
        }

        timeoutLock.lock()
        let wasTimeout = timedOut
        timeoutLock.unlock()
        if wasTimeout {
            return [
                "status": "error",
                "message": "Native host timed out after \(Int(replyTimeout / 60)) minutes",
            ]
        }

        guard
            let json = try? JSONSerialization.jsonObject(with: body),
            let dict = json as? [String: Any]
        else {
            return [
                "status": "error",
                "message": "Native host reply was not valid JSON",
            ]
        }
        return dict
    }
}
