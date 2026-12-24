import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Security

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

// Only a Secure Enclave key is eligible for device authorization. No software
// key, shared keychain group, login password, or persistent cookie is needed.
struct DeviceKey {
    private let key: SecureEnclave.P256.Signing.PrivateKey
    private static let unavailable = Notice("本机安全隔区不可用，请使用普通配对码。")
    private static func context() -> LAContext {
        let context = LAContext()
        context.interactionNotAllowed = true
        return context
    }

    init() throws {
        guard SecureEnclave.isAvailable,
              let policy = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                           .privateKeyUsage, nil),
              let signingKey = try? SecureEnclave.P256.Signing.PrivateKey(
                accessControl: policy, authenticationContext: Self.context()) else { throw Self.unavailable }
        key = signingKey
    }

    init(wrapped: Data) throws {
        guard SecureEnclave.isAvailable,
              let signingKey = try? SecureEnclave.P256.Signing.PrivateKey(
                dataRepresentation: wrapped, authenticationContext: Self.context()) else { throw Self.unavailable }
        key = signingKey
    }

    var wrapped: Data { key.dataRepresentation }
    var publicKey: String { key.publicKey.x963Representation.base64URL }

    func signature(_ message: String) throws -> String {
        guard let signature = try? key.signature(for: Data(message.utf8)) else { throw Self.unavailable }
        return signature.derRepresentation.base64URL
    }
}

struct DeviceGrant: Codable {
    let origin: String
    let id: String
    let wrapped: Data

    func matches(_ server: Endpoint) -> Bool {
        !server.isLANHTTP && origin == server.origin && id.utf8.count == 32 &&
        id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } &&
        !wrapped.isEmpty && wrapped.count <= 8192
    }
}

// One hardware-wrapped handle per validated HTTPS origin. An atomic rename
// only replaces the previous handle after the new login succeeded.
struct DeviceStore {
    private let root: URL
    private let failure = Notice("无法安全访问设备授权，请在飞牛核对授权并重新配对。")
    static let local = DeviceStore(root: FileManager.default.urls(for: .applicationSupportDirectory,
        in: .userDomainMask)[0].appendingPathComponent("WxDeskDevices", isDirectory: true))

    init(root: URL) { self.root = root }

    static func scope(_ server: Endpoint) -> String {
        SHA256.hash(data: Data(server.origin.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func directory(create: Bool) throws -> Int32? {
        if create {
            try FileManager.default.createDirectory(at:root.deletingLastPathComponent(),withIntermediateDirectories:true)
            if mkdir(root.path, 0o700) != 0 && errno != EEXIST { throw failure }
        }
        let fd = open(root.path, O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC)
        if fd == -1 && errno == ENOENT && !create { return nil }
        guard fd >= 0 else { throw failure }
        do {
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_uid == getuid(),
                  info.st_mode & 0o7777 == 0o700 else { throw failure }
            if create {
                var url = root
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try url.setResourceValues(values)
            }
            return fd
        } catch { close(fd); throw failure }
    }

    private func read(_ server: Endpoint, in folder: Int32) throws -> DeviceGrant? {
        let fd = openat(folder, Self.scope(server), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if fd == -1 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw failure }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o7777 == 0o600,
              (1...16384).contains(info.st_size),
              let data = try FileHandle(fileDescriptor: fd, closeOnDealloc: false).read(upToCount: 16385),
              data.count == info.st_size,
              let grant = try? JSONDecoder().decode(DeviceGrant.self, from: data), grant.matches(server)
        else { throw failure }
        return grant
    }

    func load(_ server: Endpoint) throws -> DeviceGrant? {
        guard !server.isLANHTTP, let folder = try directory(create: false) else { return nil }
        defer { close(folder) }
        return try read(server, in: folder)
    }

    func save(_ grant: DeviceGrant, for server: Endpoint) throws {
        guard grant.matches(server), let folder = try directory(create: true) else { throw failure }
        defer { close(folder) }
        let name = UUID().uuidString
        let fd = openat(folder, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw failure }
        defer { close(fd); unlinkat(folder, name, 0) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        try file.write(contentsOf: JSONEncoder().encode(grant))
        guard fchmod(fd, 0o600) == 0, fsync(fd) == 0,
              renameat(folder, name, folder, Self.scope(server)) == 0 else { throw failure }
    }

    func remove(_ grant: DeviceGrant, for server: Endpoint) throws {
        guard grant.matches(server), let folder = try directory(create: false) else { return }
        defer { close(folder) }
        guard try read(server, in: folder)?.id == grant.id else { return }
        guard unlinkat(folder, Self.scope(server), 0) == 0 || errno == ENOENT else { throw failure }
    }
}
