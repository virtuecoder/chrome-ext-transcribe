import Foundation
import XPC

// The Safari extension is sandboxed. Only this private XPC helper launches
// the existing host, which needs the user's normal CLI environment.
final class NativeHost: NSObject, NativeHostProtocol {
    private let pythonPath = "/usr/local/bin/python3"
    private let hostPath = "/Users/jk/work/toolkit/scripts/just-transcribe-host"
    private let replyTimeout: TimeInterval = 2 * 60 * 60 + 300

    private struct Job {
        let url: String
        var result: Data?
    }

    // Safari creates a new XPC connection (and therefore a new NativeHost)
    // for every sendNativeMessage, so the job started by one request is only
    // visible to the later status polls if the registry is shared. The XPC
    // service itself is a single process (ServiceType = Application).
    private static let jobsLock = NSLock()
    private static var jobs: [String: Job] = [:]

    func request(_ data: Data, withReply reply: @escaping (Data) -> Void) {
        guard let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            reply(encode(["status": "error", "message": "Invalid native host request"]))
            return
        }
        switch message["action"] as? String {
        case "safari_start_transcribe":
            reply(startTranscription(
                url: message["url"] as? String,
                browser: message["browser"] as? String
            ))
        case "safari_transcribe_status":
            reply(transcriptionStatus(id: message["jobId"] as? String))
        default:
            DispatchQueue.global(qos: .userInitiated).async { [self] in
                reply(encode(runHost(with: message)))
            }
        }
    }

    private func startTranscription(url: String?, browser: String?) -> Data {
        guard let url, !url.isEmpty else {
            return encode(["status": "error", "message": "Missing video URL"])
        }

        let id = UUID().uuidString
        let started = Self.jobsLock.withLock {
            guard !Self.jobs.values.contains(where: { $0.url == url && $0.result == nil }) else {
                return false
            }
            Self.jobs[id] = Job(url: url)
            return true
        }
        guard started else {
            return encode(["status": "error", "message": "This video is already transcribing — wait for it to finish."])
        }

        // Keep the service alive after the start request replies. Retain the
        // result briefly in case Safari delays a poll in a background tab.
        xpc_transaction_begin()
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            let result = encode(runHost(with: ["url": url, "browser": browser ?? "safari"]))
            Self.jobsLock.withLock { Self.jobs[id]?.result = result }
            DispatchQueue.global().asyncAfter(deadline: .now() + 300) {
                _ = Self.jobsLock.withLock { Self.jobs.removeValue(forKey: id) }
                xpc_transaction_end()
            }
        }
        return encode(["status": "pending", "jobId": id])
    }

    private func transcriptionStatus(id: String?) -> Data {
        guard let id, let job = Self.jobsLock.withLock({ Self.jobs[id] }) else {
            return encode(["status": "error", "message": "Transcription job is no longer available"])
        }
        return job.result ?? encode(["status": "pending", "jobId": id])
    }

    private func encode(_ response: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: response))
            ?? Data(#"{"status":"error","message":"Invalid native host response"}"#.utf8)
    }

    func runHost(with message: Any?) -> [String: Any] {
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
