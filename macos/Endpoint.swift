import Foundation

/// One trusted WebKit origin. Parse the original authority before URL can
/// normalize non-canonical IPv4 forms or an escaped host.
struct Endpoint {
    private static let root = "/app/wxdesk/"

    let base: URL
    let origin: String
    var isLANHTTP: Bool { base.scheme == "http" }

    private enum Invalid: LocalizedError {
        case address, path, port, insecure

        var errorDescription: String? {
            switch self {
            case .address: return "请输入有效的域名或标准 IP 地址，不要包含账号、密码或参数。"
            case .path: return "地址路径只能是 /app/wxdesk/，也可以只填写主机和端口。"
            case .port: return "端口必须是 1 到 65535 的整数。"
            case .insecure: return "HTTP 只允许使用局域网私有 IPv4 地址。其他地址请使用 HTTPS。"
            }
        }
    }

    /// An explicit address wins. Never substitute a previous destination
    /// when the new argument is malformed, missing its value, or repeated.
    static func initial(arguments: [String], remembered: String?) throws -> Endpoint? {
        let options = arguments.indices.dropFirst().filter { arguments[$0] == "-server" }
        if let index = options.first {
            guard options.count == 1, index + 1 < arguments.count else { throw Invalid.address }
            return try Endpoint(arguments[index + 1])
        }
        return remembered.flatMap { try? Endpoint($0) }
    }

    init(_ raw: String) throws {
        let input = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty,
              input.utf8.allSatisfy({ $0 > 32 && $0 < 127 }),
              !input.contains(where: { "@?#%\\".contains($0) }) else { throw Invalid.address }

        let scheme: String?
        let remainder: Substring
        if let separator = input.range(of: "://") {
            let value = input[..<separator.lowerBound].lowercased()
            guard value == "https" || value == "http" else { throw Invalid.address }
            scheme = value
            remainder = input[separator.upperBound...]
        } else {
            scheme = nil
            remainder = input[...]
        }
        let cut = remainder.firstIndex(of: "/") ?? remainder.endIndex
        let path = String(remainder[cut...])
        guard ["", "/", Self.root, String(Self.root.dropLast())].contains(path) else { throw Invalid.path }
        let authority = remainder[..<cut]
        let host: String
        let suffix: Substring
        var privateIP = false
        if authority.first == "[", let end = authority.firstIndex(of: "]") {
            // Only a bracketed IPv6 literal can contain colons in the host.
            host = authority[...end].lowercased()
            suffix = authority[authority.index(after: end)...]
            guard host.contains(":"), URL(string: "https://" + host)?.host != nil else { throw Invalid.address }
        } else {
            let boundary = authority.firstIndex(of: ":") ?? authority.endIndex
            host = authority[..<boundary].lowercased()
            suffix = authority[boundary...]
            let labels = host.split(separator: ".", omittingEmptySubsequences: false)
            guard host.utf8.count <= 253, let last = labels.last,
                  labels.allSatisfy({ label in
                      (1...63).contains(label.count) && label.first != "-" && label.last != "-"
                        && label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
                  }) else { throw Invalid.address }
            // WebKit can interpret an all-numeric or hexadecimal last label as IPv4.
            if last.allSatisfy({ $0.isNumber }) ||
                (last.hasPrefix("0x") && last.dropFirst(2).allSatisfy({ $0.isHexDigit })) {
                let octets = labels.compactMap { UInt8($0) }
                guard octets.count == 4, octets.map({ String($0) }).joined(separator: ".") == host
                else { throw Invalid.address }
                privateIP = octets[0] == 10 ||
                    (octets[0] == 172 && (16...31).contains(octets[1])) ||
                    (octets[0] == 192 && octets[1] == 168)
            }
        }

        var port: Int?
        if !suffix.isEmpty {
            let digits = suffix.dropFirst()
            guard suffix.first == ":", let n = Int(digits),
                  (1...65535).contains(n), String(n) == digits else { throw Invalid.port }
            port = n
        }
        let transport = scheme ?? (privateIP ? "http" : "https")
        if transport == "http" && !privateIP {
            #if WXDESK_SMOKE
            guard host == "127.0.0.1", port != nil else { throw Invalid.insecure }
            #else
            throw Invalid.insecure
            #endif
        }
        if scheme == nil && privateIP && port == nil { port = 18790 }
        let defaultPort = transport == "http" ? 80 : 443
        // Keep the smoke-only loopback port explicit even if it is 80.
        let needsPort = transport == "http" && host == "127.0.0.1"
        let portText = port.flatMap { $0 == defaultPort && !needsPort ? nil : ":\($0)" } ?? ""
        origin = transport + "://" + host + portText
        guard let url = URL(string: origin + Self.root), url.host != nil else { throw Invalid.address }
        base = url
    }

    func permits(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              parts.scheme?.lowercased() == base.scheme,
              parts.user == nil, parts.password == nil,
              parts.host != nil,
              (parts.port ?? (isLANHTTP ? 80 : 443)) == (base.port ?? (isLANHTTP ? 80 : 443))
        else { return false }
        // Validate the raw authority too. URLComponents can hide an empty port
        // or decode a percent-encoded host. Download queries are not paths.
        let absolute = url.absoluteString
        guard let delimiter = absolute.range(of: "://"),
              let slash = absolute[delimiter.upperBound...].firstIndex(of: "/"),
              let endpoint = try? Endpoint(String(absolute[..<slash])),
              endpoint.origin == origin else { return false }
        let path = parts.percentEncodedPath
        let lower = path.lowercased()
        guard path.hasPrefix(Self.root),
              !lower.contains("%2f"), !lower.contains("%5c"), !lower.contains("%25"),
              let decoded = path.removingPercentEncoding,
              !decoded.contains("\\"), !decoded.contains("//"),
              !decoded.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { return false }
        return !decoded.split(separator: "/").contains { $0 == "." || $0 == ".." }
    }
}
