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
    private static func ephemeral() -> URLSession {
        let cfg=URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies=false
        cfg.httpCookieStorage=nil;cfg.urlCache=nil;cfg.urlCredentialStorage=nil
        cfg.timeoutIntervalForResource=15
        return URLSession(configuration:cfg,delegate:SameServer(),delegateQueue:nil)
    }
    static func connect(_ server:Endpoint, _ code:String) async throws -> HTTPCookie {
        guard code.utf8.count==16, code.utf8.allSatisfy({(48...57).contains($0)||(65...90).contains($0)||(97...122).contains($0)||$0==45||$0==95}) else {
            throw Notice("请输入 16 位配对码，注意区分大小写。")
        }
        let session=ephemeral()
        defer {session.invalidateAndCancel()}
        let (data,resp)=try await session.data(for:request(server,"status"))
        guard (resp as? HTTPURLResponse)?.statusCode==200,
              let object=try? JSONSerialization.jsonObject(with:data) as? [String:Any],
              object["forwardClient"] as? Bool == true,
              (!server.isLANHTTP || object["allowHttp"] as? Bool == true) else {
            throw Notice("请使用「连接设备」显示的转发地址，检查服务端口和 HTTPS 反向代理。")
        }
        var body=request(server,"redeem",true)
        body.httpBody=try JSONSerialization.data(withJSONObject:["code":code])
        let (result,reply)=try await session.data(for:body)
        guard let http=reply as? HTTPURLResponse,http.statusCode==200,
              (try? JSONSerialization.jsonObject(with:result) as? [String:Any])?["ok"] as? Bool == true,
              let raw=http.value(forHTTPHeaderField:"Set-Cookie"),
              let cookie=HTTPCookie.cookies(withResponseHeaderFields:["Set-Cookie":raw],for:server.base).first,
              cookie.isHTTPOnly, cookie.isSecure == !server.isLANHTTP, cookie.path=="/app/wxdesk/",
              cookie.domain.lowercased()==server.base.host?.lowercased() else {
            throw Notice("配对未完成。请重新生成配对码，并在两分钟内使用。")
        }
        #if !WXDESK_SMOKE
        let expected=server.isLANHTTP ? "wxdesk_lan_paired" : "__Secure-wxdesk_paired"
        guard cookie.name==expected else {throw Notice("请确认微信工作台的服务版本。")}
        #endif
        return cookie
    }
    static func lock(_ server:Endpoint, cookie:HTTPCookie) async {
        let session=ephemeral()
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
    return error.localizedDescription
}
