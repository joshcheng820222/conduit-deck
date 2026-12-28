import XCTest
@testable import ConduitDeckKit

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class APIClientTests: XCTestCase {
    private func makeSession() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockURLProtocol.self]
        return URLSession(configuration: cfg)
    }

    func testURLNormalizer() {
        XCTAssertEqual(
            PanelURLNormalizer.normalize("relay.josh-cheng.com/")?.absoluteString,
            "https://relay.josh-cheng.com"
        )
        XCTAssertEqual(
            PanelURLNormalizer.normalize("http://127.0.0.1:18900/api/v1/")?.absoluteString,
            "http://127.0.0.1:18900"
        )
        XCTAssertNil(PanelURLNormalizer.normalize("   "))
        XCTAssertNil(PanelURLNormalizer.normalize("ftp://example.com"))
    }

    func testBearerInjectionAndQueryParams() async throws {
        var capturedAuth: String?
        var capturedURL: String?
        MockURLProtocol.handler = { req in
            capturedAuth = req.value(forHTTPHeaderField: "Authorization")
            capturedURL = req.url?.absoluteString
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data("[]".utf8))
        }

        let client = ConduitDeckAPIClient(
            baseURL: URL(string: "https://relay.example.com")!,
            token: "jwt-secret-123",
            session: makeSession()
        )
        let events = try await client.listEdgeWafEvents(siteId: 42, limit: 100)
        XCTAssertTrue(events.isEmpty)
        XCTAssertEqual(capturedAuth, "Bearer jwt-secret-123")
        XCTAssertEqual(capturedURL, "https://relay.example.com/api/v1/edge/waf/events?site_id=42&limit=100")
    }

    func testUnauthorizedVsLogin401() async {
        MockURLProtocol.handler = { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"error":"密码错误"}"#.utf8))
        }

        let client = ConduitDeckAPIClient(
            baseURL: URL(string: "https://relay.example.com")!,
            token: "expired",
            session: makeSession()
        )

        do {
            _ = try await client.login(password: "wrong")
            XCTFail("Expected login error")
        } catch let err as ConduitDeckAPIError {
            XCTAssertEqual(err, .httpError(status: 401, message: "密码错误"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        do {
            _ = try await client.overview()
            XCTFail("Expected unauthorized error")
        } catch let err as ConduitDeckAPIError {
            XCTAssertEqual(err, .unauthorized("密码错误"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testNodeHealthDoesNotSendAuth() async throws {
        var hadAuthHeader = true
        MockURLProtocol.handler = { req in
            hadAuthHeader = req.value(forHTTPHeaderField: "Authorization") != nil
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"ok":true}"#.utf8))
        }

        let client = ConduitDeckAPIClient(
            baseURL: URL(string: "https://relay.example.com")!,
            token: "tok",
            session: makeSession()
        )
        let health = try await client.health()
        XCTAssertTrue(health.ok)
        XCTAssertFalse(hadAuthHeader)
    }
}
