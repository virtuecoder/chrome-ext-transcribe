import Foundation

@objc protocol NativeHostProtocol {
    func request(_ data: Data, withReply reply: @escaping (Data) -> Void)
}
