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
        let deviceAuth: Bool?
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
    struct Session {
        let cookie: HTTPCookie
        let grant: DeviceGrant?
        let renewed: Bool
    }
    enum Intent: String { case auto, manual }
    enum Denial: Error { case revoked, revokedRemovalFailed, locked }
    private struct Result: Decodable {
        let ok: Bool
        let trusted: Bool?
        let id: String?
        let renewed: Bool?
    }
    private struct Challenge: Decodable { let nonce: String }

    private static func parse(_ server:Endpoint, _ request:URLRequest, _ data:Data, _ response:URLResponse,
                              failure:String) throws -> (Result, HTTPCookie) {
        guard let http=response as? HTTPURLResponse,http.statusCode==200,http.url==request.url,
              let body=try? JSONDecoder().decode(Result.self,from:data),body.ok,
              let raw=http.value(forHTTPHeaderField:"Set-Cookie"),
              let cookie=HTTPCookie.cookies(withResponseHeaderFields:["Set-Cookie":raw],for:server.base).first,
              cookie.isHTTPOnly, cookie.isSecure == !server.isLANHTTP, cookie.path=="/app/wxdesk/",
              !cookie.value.isEmpty, cookie.domain.lowercased()==server.base.host?.lowercased() else {
            throw Notice(failure)
        }
        #if !WXDESK_SMOKE
        let expected=server.isLANHTTP ? "wxdesk_lan_paired" : "__Secure-wxdesk_paired"
        guard cookie.name==expected else {throw Notice("请确认微信工作台的服务版本。")}
        #endif
        return (body,cookie)
    }

    static func connect(_ server:Endpoint, _ secret:String, password:Bool=false, store:DeviceStore = .local,
                        transport:URLSession?=nil) async throws -> Session {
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
        let session=transport ?? ephemeral(server)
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
        var fields=[password ? "password" : "code":secret]
        var candidate:DeviceKey?
        let eligible = !password && !server.isLANHTTP && entry.deviceAuth == true
        // An ordinary code still works on a Mac without a usable enclave.
        if eligible, let key=try? DeviceKey(),
           let signature=try? key.signature("wxdesk-enroll-v1\n\(server.origin)\n\(key.publicKey)\n\(secret)") {
            fields["publicKey"]=key.publicKey
            fields["signature"]=signature
            candidate=key
        }
        body.httpBody=try JSONSerialization.data(withJSONObject:fields)
        let (result,reply)=try await session.data(for:body)
        if (reply as? HTTPURLResponse)?.statusCode == 429 {
            throw Notice("尝试过于频繁，请稍后再试。")
        }
        let failure = password ? "登录未完成，请检查工作台密码和内网连接。" :
            eligible && candidate==nil ? "本机安全隔区不可用，请使用普通配对码。" : "配对未完成。请重新生成配对码，并在两分钟内使用。"
        let (response,cookie)=try parse(server,body,result,reply,failure:failure)
        guard response.trusted == true else {return Session(cookie:cookie,grant:nil,renewed:false)}
        do {
            guard let key=candidate, let id=response.id else {throw Notice(failure)}
            let grant=DeviceGrant(origin:server.origin,id:id,wrapped:key.wrapped)
            try store.save(grant,for:server)
            return Session(cookie:cookie,grant:grant,renewed:false)
        } catch {
            await lock(server,cookie:cookie,transport:session)
            throw Notice("本机未能保存授权，请在飞牛撤销本次授权后重新配对。")
        }
    }

    static func login(_ server:Endpoint, grant:DeviceGrant, intent:Intent, cookie:HTTPCookie?=nil,
                      store:DeviceStore = .local, transport:URLSession?=nil) async throws -> Session {
        guard grant.matches(server) else {throw Notice("设备授权与当前 HTTPS 地址不匹配。")}
        let session=transport ?? ephemeral(server)
        defer {session.invalidateAndCancel()}
        let failure="无法确认设备授权，请检查连接或重新配对。"
        func send(_ action:String,_ fields:[String:String]) async throws -> (URLRequest,Data,HTTPURLResponse) {
            try Task.checkCancellation()
            var r=request(server,action,true)
            r.httpBody=try JSONSerialization.data(withJSONObject:fields)
            if let cookie {
                guard cookie.name=="__Secure-wxdesk_paired",cookie.isSecure,cookie.isHTTPOnly,
                      cookie.path=="/app/wxdesk/",cookie.domain.lowercased()==server.base.host?.lowercased()
                else {throw Notice(failure)}
                r.setValue(cookie.name+"="+cookie.value,forHTTPHeaderField:"Cookie")
            }
            let (data,response)=try await session.data(for:r)
            guard let http=response as? HTTPURLResponse,http.url==r.url else {throw Notice(failure)}
            switch http.statusCode {
            case 200: return (r,data,http)
            case 401:
                do {try store.remove(grant,for:server)}
                catch {throw Denial.revokedRemovalFailed}
                throw Denial.revoked
            case 423: throw Denial.locked
            case 429: throw Notice("连接过于频繁，请稍后再试。")
            default: throw Notice(failure)
            }
        }
        let (_,challenge,_)=try await send("device-challenge",["id":grant.id])
        guard let nonce=(try? JSONDecoder().decode(Challenge.self,from:challenge))?.nonce,
              nonce.utf8.count==43,
              let bytes=Data(base64Encoded:nonce.replacingOccurrences(of:"-",with:"+")
                .replacingOccurrences(of:"_",with:"/")+"="),bytes.count==32,bytes.base64URL==nonce
        else {throw Notice(failure)}
        let key=try DeviceKey(wrapped:grant.wrapped)
        let message="wxdesk-login-v1\n\(server.origin)\n\(grant.id)\n\(nonce)\n\(intent.rawValue)"
        let (r,data,http)=try await send("device-login",["id":grant.id,"nonce":nonce,
            "signature":try key.signature(message),"intent":intent.rawValue])
        let (response,current)=try parse(server,r,data,http,failure:failure)
        guard response.trusted==true,response.id==grant.id,let renewed=response.renewed else {
            throw Notice(failure)
        }
        return Session(cookie:current,grant:grant,renewed:renewed)
    }

    static func lock(_ server:Endpoint, cookie:HTTPCookie, transport:URLSession?=nil) async {
        let session=transport ?? ephemeral(server)
        defer {session.invalidateAndCancel()}
        var r=request(server,"lock",true)
        r.timeoutInterval=2
        r.setValue(cookie.name+"="+cookie.value,forHTTPHeaderField:"Cookie")
        r.httpBody=Data("{}".utf8)
        _=try? await session.data(for:r)
    }
}

func humanError(_ error:Error) -> String {
    if let denial=error as? Pairing.Denial {
        switch denial {
        case .revoked: return "飞牛已撤销此 Mac 的授权，请重新配对。"
        case .revokedRemovalFailed: return "飞牛已撤销授权。本机清理失败，已停止自动连接，请检查磁盘权限后重新配对。"
        case .locked: return "管理员已锁定工作台，请手动点击「使用本机授权连接」。"
        }
    }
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
