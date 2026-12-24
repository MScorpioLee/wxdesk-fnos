import Foundation

@main
struct MountedAttachmentTests {
    struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ message: String) { description = message }
    }

    static func main() throws {
        let fm = FileManager.default
        let sandbox = fm.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("wxdesk-mount-test-" + UUID().uuidString, isDirectory: true)
        func directory(_ url: URL) throws {
            try fm.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        func file(_ parent: URL, _ name: String) throws -> URL {
            let url = parent.appendingPathComponent(name, isDirectory: false)
            try Data("fixture".utf8).write(to: url, options: .withoutOverwriting)
            try fm.setAttributes([.posixPermissions: 0o400], ofItemAtPath: url.path)
            return url
        }
        try directory(sandbox)
        defer { try? fm.removeItem(at: sandbox) }
        let root = sandbox.appendingPathComponent("自定义附件共享 1", isDirectory: true)
        let month = root.appendingPathComponent("2026-12", isDirectory: true)
        try directory(root)
        try directory(month)
        let direct = try file(root, "plain.txt")
        let monthly = try file(month, "聊天 01+2.pdf")
        let nested = try file(month, "plain.txt")
        let outside = try file(sandbox, "outside.txt")
        let prefix = "file:///config/xwechat_files/wxid_fixture/msg/file/"
        let encoded = "2026-12/%E8%81%8A%E5%A4%A9%2001%2B2.pdf"

        guard MountedFolder(root: root) == nil,
              MountedFolder(root: direct, allowLocalForTesting: true) == nil,
              MountedFolder(root: sandbox.appendingPathComponent("missing"), allowLocalForTesting: true) == nil,
              let folder = MountedFolder(root: root, allowLocalForTesting: true)
        else { throw Failure("Local folders must be explicitly enabled for the fixture only") }
        func accept(_ suffix: String, _ expected: URL) throws {
            guard let resolved = folder.resolve(prefix + suffix), resolved.isFileURL,
                  resolved.path == expected.path, resolved.query == nil, resolved.fragment == nil,
                  try Data(contentsOf: resolved) == Data("fixture".utf8)
            else { throw Failure("Valid read-only attachment rejected: " + suffix) }
        }
        func reject(_ uri: String) throws {
            guard folder.resolve(uri) == nil else { throw Failure("Unexpected attachment: " + uri) }
        }
        try accept("plain.txt", direct)
        try accept("2026-12/plain.txt", nested)
        try accept(encoded, monthly)
        try accept("2026-12/%E8%81%8A%E5%A4%A9%2001+2.pdf", monthly)

        // Give invalid inputs real targets in the disposable tree so the
        // tests distinguish policy checks from an incidental missing file.
        for name in [".hidden", "bad\\name.txt"] { _ = try file(root, name) }
        for invalid in ["2026-00", "2026-13", "2026-1", "not-a-month"] {
            let dir = root.appendingPathComponent(invalid, isDirectory: true)
            try directory(dir)
            _ = try file(dir, "plain.txt")
            try reject(prefix + invalid + "/plain.txt")
        }
        for suffix in [
            "", "missing.txt", "2026-12", "2026-12/", "plain.txt/", "/plain.txt",
            "../outside.txt", "%2e%2E/outside.txt", "..%2Foutside.txt", "%252e%252e%252foutside.txt",
            "./plain.txt", "2026-12/../plain.txt", "2026-12%2Fplain.txt", "%2Fplain.txt",
            ".hidden", "%2Ehidden", "bad\\name.txt", "bad%5Cname.txt", "plain.txt%00",
            "plain%FF.txt", "plain%ZZ.txt", "plain.txt?download=1", "plain.txt#name"
        ] { try reject(prefix + suffix) }
        for uri in [
            direct.path, direct.absoluteString, "/config/xwechat_files/wxid_fixture/msg/file/plain.txt",
            "file://host.invalid/config/xwechat_files/wxid_fixture/msg/file/plain.txt",
            "https://host.invalid/config/xwechat_files/wxid_fixture/msg/file/plain.txt",
            "file:///config/xwechat_files//msg/file/plain.txt",
            "file:///config/xwechat_files/%2e%2e/msg/file/plain.txt",
            "file:///config/xwechat_files/wxid_fixture/msg/video/2026-12/plain.txt",
            "file:///config/xwechat_files/wxid_fixture/msg/image/plain.txt"
        ] { try reject(uri) }

        let alias = sandbox.appendingPathComponent("alias", isDirectory: true)
        try fm.createSymbolicLink(at: alias, withDestinationURL: root)
        guard MountedFolder(root: alias, allowLocalForTesting: true) == nil else { throw Failure("Symlink root") }
        try fm.createSymbolicLink(at: root.appendingPathComponent("shortcut.txt"), withDestinationURL: outside)
        try fm.createSymbolicLink(at: root.appendingPathComponent("2026-11"), withDestinationURL: month)
        try fm.linkItem(at: outside, to: month.appendingPathComponent("linked.txt"))
        try reject(prefix + "shortcut.txt")
        try reject(prefix + "2026-11/plain.txt")
        try reject(prefix + "2026-12/linked.txt")
        try accept("plain.txt", direct)
        try accept(encoded, monthly)

        // A stale grant must not silently follow a replacement at the same path.
        let old = sandbox.appendingPathComponent("old", isDirectory: true)
        try fm.moveItem(at: root, to: old)
        try directory(root)
        _ = try file(root, "plain.txt")
        try reject(prefix + "plain.txt")
        guard try Data(contentsOf: outside) == Data("fixture".utf8),
              try fm.attributesOfItem(atPath: old.appendingPathComponent("plain.txt").path)[.posixPermissions] as? Int == 0o400
        else { throw Failure("Resolution modified the test files") }
        print("Mounted attachment tests passed")
    }
}
