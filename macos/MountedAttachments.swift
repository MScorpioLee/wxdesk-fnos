import Darwin
import Foundation

/// One explicitly selected, already-mounted msg/file folder. Never attach a
/// server, probe arbitrary shares or search for a matching basename.
struct MountedFolder: Sendable {
    let root: URL
    private let device: dev_t
    private let inode: ino_t
    private static let directoryFlags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW

    init?(root: URL, allowLocalForTesting: Bool = false) {
        guard root.isFileURL, root.host?.isEmpty != false, root.path != "/" else { return nil }
        let fd = open(root.path, Self.directoryFlags)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var fs = statfs(), info = stat()
        guard fstat(fd, &info) == 0, fstatfs(fd, &fs) == 0 else { return nil }
        let kind = withUnsafeBytes(of: fs.f_fstypename) {
            String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        #if WXDESK_MOUNT_TEST || WXDESK_SMOKE
        let fixture = allowLocalForTesting
        #else
        let fixture = false
        #endif
        guard fixture || (["smbfs", "webdav", "webdavfs"].contains(kind) &&
                          root.path.hasPrefix("/Volumes/")) else { return nil }
        self.root = root
        device = info.st_dev
        inode = info.st_ino
    }

    static func validName(_ name: String) -> Bool {
        !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !name.hasPrefix(".") &&
        name.utf8.count <= 255 && name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:")) == nil &&
        name.rangeOfCharacter(from: .controlCharacters) == nil &&
        name.range(of: "[\\u2028-\\u202e\\u2066-\\u2069\\ufffd]", options: .regularExpression) == nil
    }

    static func parse(_ uri: String) -> (path: String, name: String, folder: String, month: String?)? {
        let prefix = "file:///config/xwechat_files/"
        guard uri.utf8.count <= 8192, uri.utf8.starts(with: prefix.utf8),
              uri.rangeOfCharacter(from: CharacterSet(charactersIn: "?#")) == nil else { return nil }
        let parts = uri.dropFirst(prefix.count).split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 4 || parts.count == 5, parts[1] == "msg",
              let account = parts[0].removingPercentEncoding, validName(account),
              let name = parts[parts.count-1].removingPercentEncoding, validName(name),
              let path = uri.dropFirst("file://".count).removingPercentEncoding,
              path.range(of: "%[0-9a-fA-F]{2}", options: .regularExpression) == nil else { return nil }
        if parts.count == 4 {
            guard parts[2] == "file" else { return nil }
            return (path, name, "file", nil)
        }
        guard parts[2] == "file" || parts[2] == "video", parts[3].utf8.count == 7,
              parts[3].range(of: "^[0-9]{4}-(0[1-9]|1[0-2])$", options: .regularExpression) != nil
        else { return nil }
        return (path, name, String(parts[2]), String(parts[3]))
    }

    struct Match: Equatable, Sendable {
        let url: URL
        let size: Int64
        let inode: ino_t
        let prefix: Data
    }
    func resolve(_ uri: String) -> URL? { match(uri)?.url }

    func match(_ uri: String) -> Match? {
        guard let selected = Self.parse(uri), selected.folder == "file" else { return nil }
        let rootFD = open(root.path, Self.directoryFlags)
        guard rootFD >= 0 else { return nil }
        defer { Darwin.close(rootFD) }
        var info = stat()
        guard fstat(rootFD, &info) == 0, info.st_dev == device, info.st_ino == inode else { return nil }
        var parent = rootFD, folder = root
        defer { if parent != rootFD && parent >= 0 { Darwin.close(parent) } }
        if let month = selected.month {
            parent = openat(rootFD, month, Self.directoryFlags)
            guard parent >= 0, fstat(parent, &info) == 0, info.st_dev == device else { return nil }
            folder.appendPathComponent(month, isDirectory: true)
        }
        let fd = openat(parent, selected.name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | O_NOCTTY)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        let url = folder.appendingPathComponent(selected.name, isDirectory: false)
        guard fstat(fd, &info) == 0, info.st_dev == device,
              info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
              info.st_size > 0, info.st_size <= 512*1024*1024,
              url.lastPathComponent == selected.name, url.deletingLastPathComponent().path == folder.path
        else { return nil }
        var first = Data(count: min(4096, Int(info.st_size)))
        let count = first.withUnsafeMutableBytes { pread(fd, $0.baseAddress, $0.count, 0) }
        guard count == first.count else { return nil }
        return Match(url: url, size: info.st_size, inode: info.st_ino, prefix: first)
    }
}
