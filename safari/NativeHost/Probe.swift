import Foundation

// A sandboxed client exercises the same private XPC bridge as the extension.
@main struct Probe {
    static func main() {
        let connection = NSXPCConnection(serviceName: "com.jk.Just-Transcribe.NativeHost")
        connection.remoteObjectInterface = NSXPCInterface(with: NativeHostProtocol.self)
        connection.resume()
        let proxy = connection.remoteObjectProxyWithErrorHandler { error in
            fputs("XPC bridge failed: \(error)\n", stderr)
            exit(1)
        } as! NativeHostProtocol
        proxy.request(Data(#"{"action":"get_model"}"#.utf8)) { data in
            guard let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  result["status"] as? String != "error",
                  let current = result["current"] as? String, !current.isEmpty else {
                fputs("Native host probe failed: \(String(data: data, encoding: .utf8) ?? "invalid JSON")\n", stderr)
                exit(1)
            }
            print("Sandboxed XPC → Python host: OK (\(current))")
            connection.invalidate()
            exit(0)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) {
            fputs("XPC bridge timed out\n", stderr)
            exit(1)
        }
        dispatchMain()
    }
}
