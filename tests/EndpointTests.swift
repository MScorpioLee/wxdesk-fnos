import Foundation

@main
struct EndpointTests {
    static func main() throws {
        let good = [
            " 192.168.15.8 ": "http://192.168.15.8:18790",
            "10.0.0.2:8080/app/wxdesk/": "http://10.0.0.2:8080",
            "172.16.1.1": "http://172.16.1.1:18790",
            "172.31.255.255/": "http://172.31.255.255:18790",
            "http://10.0.0.1:80": "http://10.0.0.1",
            "http://192.168.0.9/app/wxdesk": "http://192.168.0.9",
            "HTTPS://EXAMPLE.COM:443/app/wxdesk/": "https://example.com",
            "nas.example.com:8443": "https://nas.example.com:8443",
            "home.local": "https://home.local",
            "172.32.0.1": "https://172.32.0.1",
            "203.0.113.55:18790": "https://203.0.113.55:18790",
            "https://[2001:db8::1]:8443": "https://[2001:db8::1]:8443"
        ]
        for (input, origin) in good {
            let endpoint = try Endpoint(input)
            precondition(endpoint.origin == origin, "origin: \(input)")
            precondition(endpoint.base.absoluteString == origin + "/app/wxdesk/")
            precondition(endpoint.isLANHTTP == origin.hasPrefix("http://"))
            precondition(endpoint.permits(endpoint.base), "self: \(input)")
        }

        let bad = [
            "", " ", "//host", "https://", "file:///app/wxdesk/", "ws://nas.local",
            "https://user:secret@nas.local", "http://@192.168.0.1", "nas.local?x=1",
            "nas.local/#", "nas.local/app/wxdesk/?", "nas.local/app/wxdesk/stream/",
            "nas.local/app/../app/wxdesk", "nas.local//", "nas.local/app%2Fwxdesk",
            "https://exa mple.com", "https://exa\nmple.com", "https://bad\\.example",
            "https://%65xample.com", "foo..bar", "-foo.test", "foo.test-", "host:",
            "host:0", "host:65536", "host:080", "host:+80", "host:1:2",
            "http://example.com", "http://localhost:8888", "http://[::1]:8080",
            "http://172.15.255.255", "http://172.32.0.0", "http://169.254.0.1",
            "http://192.169.1.1", "http://100.64.0.1", "http://0.0.0.0",
            "https://0xc0a80101", "https://0xC0.0xA8.1.1", "https://192.168.01.1",
            "https://127.1", "2130706433", "192.168.1.256", "10.1.2", "10.0.0.1.",
            "http://127.0.0.1", "http://127.0.0.2:9000"
        ]
        #if WXDESK_SMOKE
        for port in [80, 9080] {
            let loopback = try Endpoint("http://127.0.0.1:\(port)")
            precondition(loopback.permits(loopback.base))
        }
        #else
        precondition((try? Endpoint("http://127.0.0.1:9080")) == nil)
        #endif
        for raw in bad {
            precondition((try? Endpoint(raw)) == nil, "unexpected address: \(raw)")
        }

        let remembered = "https://nas.example.test:9443"
        let prefilled = try Endpoint.initial(arguments: ["WxDesk", "-server", "10.32.0.2"], remembered: remembered)
        precondition(prefilled?.origin == "http://10.32.0.2:18790")
        let saved = try Endpoint.initial(arguments: ["WxDesk", "-ApplePersistenceIgnoreState", "YES"],
                                         remembered: remembered)
        precondition(saved?.origin == remembered)
        let absent = try Endpoint.initial(arguments: ["WxDesk", "unrelated.example.test"], remembered: nil)
        precondition(absent == nil)
        for raw in bad {
            let discarded = try Endpoint.initial(arguments: ["WxDesk"], remembered: raw)
            precondition(discarded == nil)
        }
        for args in [["-server"], ["-server", remembered, "-server", "10.0.0.1"]] +
            bad.map({ ["-server", $0] }) {
            do {
                _ = try Endpoint.initial(arguments: ["WxDesk"] + args, remembered: remembered)
                preconditionFailure("Invalid arguments unexpectedly prefilled an address")
            } catch {}
        }

        let desk = try Endpoint("https://nas.example:9443")
        let prefix = desk.base.absoluteString
        for tail in ["", "stream/", "api/status", "api/files/download?box=inbox&name=%E5%90%88%E5%90%8C%20100%25.pdf", "stream/?a=%2F"] {
            precondition(desk.permits(URL(string: prefix + tail)!), "expected route: \(tail)")
        }
        for tail in ["..", "../", "a/./b", "%2e%2E/secret", "a/.%2e/b", "stream%2fmore",
                     "stream%5Cmore", "a%252Fb", "%252e%252e/", "a%00b", "/other"] {
            if let url = URL(string: prefix + tail) {
                precondition(!desk.permits(url), "unexpected route: \(tail)")
            }
        }
        for target in [
            "http://nas.example:9443/app/wxdesk/", "https://nas.example/app/wxdesk/",
            "https://nas.example:9444/app/wxdesk/", "https://nas.example.evil:9443/app/wxdesk/",
            "https://name@nas.example:9443/app/wxdesk/", "https://@nas.example:9443/app/wxdesk/",
            "https://nas.example:9443/app/wxdesk-evil/", "https://nas.example:9443/private/",
            "https://nas.example:9443/app/wxdesk", "https://nas.example:9443/app/%77xdesk/",
            "file:///app/wxdesk/", "about:blank", "data:text/plain,test"
        ] {
            if let url = URL(string: target) {
                precondition(!desk.permits(url), "unexpected navigation: \(target)")
            }
        }
        print("Endpoint tests passed")
    }
}
