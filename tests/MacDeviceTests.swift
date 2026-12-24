// Standalone, offline test. Compile with Endpoint.swift, Pairing.swift and
// DeviceTrust.swift. All requests go to this URLProtocol, never a real host.
import CryptoKit
import Foundation

private final class MockGateway: URLProtocol {
    static var expected: [(String, ([String:String], String?)->(Int,[String:Any],Bool))] = []
    static let server = try! Endpoint("https://device.example.test:9443")
    static let cookie = "__Secure-wxdesk_paired=simulation"
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let (endpoint, handle) = Self.expected.removeFirst()
        let url = Self.server.base.appendingPathComponent("api/" + endpoint)
        precondition(url == request.url)
        var fields: [String:String] = [:]
        if endpoint == "status" {
            precondition(request.httpMethod == "GET")
        } else {
            precondition(request.httpMethod == "POST")
            precondition(request.value(forHTTPHeaderField:"X-Wxdesk") == "1")
            precondition(request.value(forHTTPHeaderField:"Origin") == Self.server.origin)
            var data = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open()
                defer {stream.close()}
                var buffer = [UInt8](repeating:0,count:1024)
                while stream.hasBytesAvailable {
                    let n = stream.read(&buffer,maxLength:buffer.count)
                    guard n > 0 else{break}
                    data.append(contentsOf:buffer.prefix(n))
                }
            }
            fields = try! JSONDecoder().decode([String:String].self,from:data)
        }
        let (status,body,setCookie) = handle(fields, request.value(forHTTPHeaderField:"Cookie"))
        var headers = ["Content-Type":"application/json"]
        if setCookie {headers["Set-Cookie"] = Self.cookie + "; HttpOnly; SameSite=Strict; Secure; Path=/app/wxdesk/"}
        let response=HTTPURLResponse(url:url,statusCode:status,httpVersion:"HTTP/1.1",headerFields:headers)!
        client!.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
        client!.urlProtocol(self,didLoad:try! JSONSerialization.data(withJSONObject:body))
        client!.urlProtocolDidFinishLoading(self)
    }
    static func transport() -> URLSession {
        let cfg=URLSessionConfiguration.ephemeral
        cfg.protocolClasses=[MockGateway.self]
        cfg.httpShouldSetCookies=false
        cfg.httpCookieStorage=nil
        cfg.urlCredentialStorage=nil
        cfg.urlCache=nil
        return URLSession(configuration:cfg)
    }
}

private func decoded(_ input:String) -> Data {
    let raw=input.replacingOccurrences(of:"-",with:"+").replacingOccurrences(of:"_",with:"/")
    let data=Data(base64Encoded:raw+String(repeating:"=",count:(4-raw.count%4)%4))!
    precondition(data.base64URL==input)
    return data
}

@main struct MacDeviceTests {
    static func main() async throws {
        let server=MockGateway.server
        let temp=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString,isDirectory:true)
        let store=DeviceStore(root:temp)
        defer {try? FileManager.default.removeItem(at:temp)}
        let code="0123456789Ab-_cd"
        let id=String(repeating:"a3",count:16)
        let origin=server.origin
        func status(_ supported:Bool) {
            MockGateway.expected.append(("status",{_,cookie in
                precondition(cookie==nil)
                return (200,supported ? ["forwardClient":true,"deviceAuth":true] : ["forwardClient":true],false)
            }))
        }
        status(false)
        MockGateway.expected.append(("redeem",{fields,cookie in
            precondition(fields==["code":code] && cookie==nil)
            return (200,["ok":true],true)
        }))
        let old=try await Pairing.connect(server,code,store:store,transport:MockGateway.transport())
        precondition(old.grant == nil && !FileManager.default.fileExists(atPath:temp.path))
        print("OK legacy gateway, ordinary code, no stored credentials")

        guard SecureEnclave.isAvailable else {print("SKIP hardware tests, no Secure Enclave");return}
        var publicKey:P256.Signing.PublicKey?
        func verify(_ key:P256.Signing.PublicKey,_ message:String,_ signature:String) {
            let proof=try! P256.Signing.ECDSASignature(derRepresentation:decoded(signature))
            precondition(key.isValidSignature(proof,for:Data(message.utf8)))
        }
        func enroll(_ trusted:Bool) {
            status(true)
            MockGateway.expected.append(("redeem",{fields,cookie in
                precondition(fields.count==3 && fields["code"]==code && cookie==nil)
                let point=fields["publicKey"]!
                let bytes=decoded(point)
                precondition(bytes.count==65 && bytes.first==4)
                let key=try! P256.Signing.PublicKey(x963Representation:bytes)
                verify(key,"wxdesk-enroll-v1\n\(origin)\n\(point)\n\(code)",fields["signature"]!)
                publicKey=key
                if trusted {return (200,["ok":true,"trusted":true,"id":id],true)}
                return (200,["ok":true],true)
            }))
        }
        enroll(false)
        let once=try await Pairing.connect(server,code,store:store,transport:MockGateway.transport())
        precondition(once.grant==nil && !FileManager.default.fileExists(atPath:temp.path))
        enroll(true)
        let enrolled=try await Pairing.connect(server,code,store:store,transport:MockGateway.transport())
        let retained=try store.load(server)!
        precondition(enrolled.grant?.id==id && retained.id==id)
        let other=try store.load(Endpoint("https://device.example.test:9444"))
        precondition(other==nil && !retained.matches(try! Endpoint("10.8.1.5")))
        let file=temp.appendingPathComponent(DeviceStore.scope(server))
        for (path,mode) in [(temp,0o700),(file,0o600)] {
            let attrs=try FileManager.default.attributesOfItem(atPath:path.path)
            precondition((attrs[.posixPermissions] as? NSNumber)?.intValue==mode)
        }
        print("OK Secure Enclave enrollment, private device handle, origin and port isolation")
        func challenge(_ intent:String,_ renewed:Bool,_ status:Int=200) {
            let nonce=Data((0..<32).map{_ in UInt8.random(in:0...255)}).base64URL
            let expected=renewed ? MockGateway.cookie : nil
            MockGateway.expected.append(("device-challenge",{fields,cookie in
                precondition(fields==["id":id] && cookie==expected)
                return (200,["nonce":nonce],false)
            }))
            MockGateway.expected.append(("device-login",{fields,cookie in
                precondition(fields.count==4 && fields["intent"]==intent && cookie==expected)
                precondition(fields["nonce"]==nonce && fields["id"]==id)
                verify(publicKey!,"wxdesk-login-v1\n\(origin)\n\(id)\n\(nonce)\n\(intent)",fields["signature"]!)
                return (status,["ok":true,"trusted":true,"id":id,"renewed":renewed],status==200)
            }))
        }
        challenge("auto",true)
        let renewed=try await Pairing.login(server,grant:retained,intent:.auto,cookie:enrolled.cookie,
                                             store:store,transport:MockGateway.transport())
        precondition(renewed.renewed)
        challenge("auto",false,423)
        do {
            _=try await Pairing.login(server,grant:retained,intent:.auto,store:store,transport:MockGateway.transport())
            preconditionFailure("Locked device accepted")
        } catch Pairing.Denial.locked {}
        let afterLock=try store.load(server)!
        challenge("manual",false)
        let manual=try await Pairing.login(server,grant:afterLock,intent:.manual,store:store,transport:MockGateway.transport())
        precondition(!manual.renewed)
        print("OK in-place renewal, administrator lock, explicit manual login")
        MockGateway.expected.append(("device-challenge",{_,_ in (200,["nonce":"invalid"],false)}))
        do {
            _=try await Pairing.login(server,grant:afterLock,intent:.auto,store:store,transport:MockGateway.transport())
            preconditionFailure("Invalid nonce accepted")
        } catch is Notice {}
        MockGateway.expected.append(("device-challenge",{_,_ in (401,[:],false)}))
        do {
            _=try await Pairing.login(server,grant:afterLock,intent:.auto,store:store,transport:MockGateway.transport())
            preconditionFailure("Revoked grant accepted")
        } catch Pairing.Denial.revoked {}
        let missing=try store.load(server)
        precondition(missing==nil && MockGateway.expected.isEmpty)
        print("OK malformed challenge rejected, revoked grant removed")
        let replacement=DeviceGrant(origin:origin,id:String(repeating:"f2",count:16),wrapped:try DeviceKey().wrapped)
        try store.save(retained,for:server)
        try store.save(replacement,for:server)
        try store.remove(retained,for:server)
        let survivor=try store.load(server)
        precondition(survivor?.id==replacement.id)
        try FileManager.default.setAttributes([.posixPermissions:0o644],ofItemAtPath:file.path)
        MockGateway.expected.append(("device-challenge",{_,_ in (401,[:],false)}))
        do {
            _=try await Pairing.login(server,grant:replacement,intent:.auto,store:store,transport:MockGateway.transport())
            preconditionFailure("Insecure file ignored while revoking")
        } catch Pairing.Denial.revokedRemovalFailed {}
        precondition(MockGateway.expected.isEmpty)
        print("OK replacement survives previous revocation, unsafe file stops reconnect")
    }
}
