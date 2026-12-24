import Foundation

struct Notice: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription=text }
}

private final class SameServer: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum Pairing {
    private struct Entry: Decodable {
        let forwardClient: Bool
        let allowHttp: Bool?
        let lanPassword: Bool?
        let forwardMode: String?
        let forwardPort: Int?
    }

    private static func request(_ server: Endpoint, _ path:String, _ post:Bool=false) -> URLRequest {
        var r=URLRequest(url:server.base.appendingPathComponent("api/"+path),cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:10)
        r.setValue("application/json", forHTTPHeaderField:"Accept")
        if post {
            r.httpMethod="POST"
            r.setValue("application/json",forHTTPHeaderField:"Content-Type")
            r.setValue("1",forHTTPHeaderField:"X-Wxdesk")
            r.setValue(server.origin,forHTTPHeaderField:"Origin")
        }
        return r
    }
    private static func ephemeral(_ server:Endpoint) -> URLSession {
        let cfg=URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies=false
        cfg.httpCookieStorage=nil;cfg.urlCache=nil;cfg.urlCredentialStorage=nil
        if server.isLANHTTP {
            // A direct, literal private IP needs no system HTTP or PAC proxy.
            cfg.connectionProxyDictionary = [:]
        }
        cfg.timeoutIntervalForResource=15
        return URLSession(configuration:cfg,delegate:SameServer(),delegateQueue:nil)
    }
    static func connect(_ server:Endpoint, _ secret:String, password:Bool=false) async throws -> HTTPCookie {
        if password {
            // Endpoint accepts HTTP only for canonical RFC 1918 addresses.
            guard server.isLANHTTP else {throw Notice("工作台密码仅用于内网 IP 直连。")}
            guard (6...128).contains(secret.unicodeScalars.count) else {
                throw Notice("请输入 6 至 128 个字符的工作台密码。")
            }
        } else {
            guard secret.utf8.count==16, secret.utf8.allSatisfy({(48...57).contains($0)||(65...90).contains($0)||(97...122).contains($0)||$0==45||$0==95}) else {
                throw Notice("请输入 16 位配对码，注意区分大小写。")
            }
        }
        let session=ephemeral(server)
        defer {session.invalidateAndCancel()}
        let probe=request(server,"status")
        let (data,resp)=try await session.data(for:probe)
        guard (resp as? HTTPURLResponse)?.statusCode==200, resp.url==probe.url,
              let entry=try? JSONDecoder().decode(Entry.self,from:data),
              entry.forwardClient, !server.isLANHTTP || entry.allowHttp == true else {
            throw Notice("请使用「连接设备」显示的转发地址，检查服务端口和 HTTPS 反向代理。")
        }
        if password {
            guard entry.lanPassword == true, entry.forwardMode == "auto" || entry.forwardMode == "lan",
                  entry.forwardPort == (server.base.port ?? 80) else {
                throw Notice("此入口未开放内网密码登录。请确认飞牛已设置微信 1 的存储位置，或使用配对码。")
            }
        }
        try Task.checkCancellation()
        var body=request(server,password ? "lan-unlock" : "redeem",true)
        body.httpBody=try JSONSerialization.data(withJSONObject:[password ? "password" : "code":secret])
        let (result,reply)=try await session.data(for:body)
        if password, (reply as? HTTPURLResponse)?.statusCode == 429 {
            throw Notice("尝试过于频繁，请稍后再试。")
        }
        guard let http=reply as? HTTPURLResponse,http.statusCode==200,http.url==body.url,
              (try? JSONSerialization.jsonObject(with:result) as? [String:Any])?["ok"] as? Bool == true,
              let raw=http.value(forHTTPHeaderField:"Set-Cookie"),
              let cookie=HTTPCookie.cookies(withResponseHeaderFields:["Set-Cookie":raw],for:server.base).first,
              cookie.isHTTPOnly, cookie.isSecure == !server.isLANHTTP, cookie.path=="/app/wxdesk/",
              cookie.domain.lowercased()==server.base.host?.lowercased() else {
            throw Notice(password ? "登录未完成，请检查工作台密码和内网连接。" : "配对未完成。请重新生成配对码，并在两分钟内使用。")
        }
        #if !WXDESK_SMOKE
        let expected=server.isLANHTTP ? "wxdesk_lan_paired" : "__Secure-wxdesk_paired"
        guard cookie.name==expected else {throw Notice("请确认微信工作台的服务版本。")}
        #endif
        return cookie
    }
    static func lock(_ server:Endpoint, cookie:HTTPCookie) async {
        let session=ephemeral(server)
        defer {session.invalidateAndCancel()}
        var r=request(server,"lock",true)
        r.timeoutInterval=2
        r.setValue(cookie.name+"="+cookie.value,forHTTPHeaderField:"Cookie")
        r.httpBody=Data("{}".utf8)
        _=try? await session.data(for:r)
    }
}

func humanError(_ error:Error) -> String {
    if let e=error as? URLError {
        switch e.code {
        case .serverCertificateHasBadDate,.serverCertificateUntrusted,.serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid,.secureConnectionFailed,.appTransportSecurityRequiresSecureConnection:
            return "无法验证 HTTPS 证书或连接安全性，请检查域名、证书和系统时间。"
        default: return "无法连接工作台。请确认地址、端口、局域网权限以及 NAS 上的服务状态。"
        }
    }
    return (error as? Notice)?.errorDescription ?? "连接未完成，请检查工作台地址并重试。"
}
