import Foundation
import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message = request?.userInfo?[SFExtensionMessageKey] ?? [:]
        guard let data = try? JSONSerialization.data(withJSONObject: message) else {
            context.cancelRequest(withError: NSError(domain: "JustTranscribe", code: 1))
            return
        }

        let connection = NSXPCConnection(serviceName: "com.jk.Just-Transcribe.NativeHost")
        connection.remoteObjectInterface = NSXPCInterface(with: NativeHostProtocol.self)
        let lock = NSLock()
        var finished = false
        let complete: ([String: Any]) -> Void = { result in
            lock.lock()
            guard !finished else { lock.unlock(); return }
            finished = true
            lock.unlock()
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: result]
            context.completeRequest(returningItems: [response], completionHandler: nil)
            connection.invalidationHandler = nil
            connection.interruptionHandler = nil
            connection.invalidate()
        }
        connection.invalidationHandler = {
            complete(["status": "error", "message": "Native host service disconnected"])
        }
        connection.interruptionHandler = {
            complete(["status": "error", "message": "Native host service interrupted"])
        }
        connection.resume()
        let proxy = connection.remoteObjectProxyWithErrorHandler { error in
            complete(["status": "error", "message": error.localizedDescription])
        }
        guard let host = proxy as? NativeHostProtocol else {
            complete(["status": "error", "message": "Native host service is unavailable"])
            return
        }
        host.request(data) { reply in
            guard let result = try? JSONSerialization.jsonObject(with: reply) as? [String: Any] else {
                complete(["status": "error", "message": "Invalid native host service reply"])
                return
            }
            complete(result)
        }
    }
}
