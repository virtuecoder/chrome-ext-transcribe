import Foundation

final class ListenerDelegate: NSObject, NSXPCListenerDelegate {
    private let host = NativeHost()

    func listener(_ listener: NSXPCListener,
                  shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.exportedInterface = NSXPCInterface(with: NativeHostProtocol.self)
        connection.exportedObject = host
        connection.resume()
        return true
    }
}

let delegate = ListenerDelegate()
let listener = NSXPCListener.service()
listener.delegate = delegate
listener.resume()
