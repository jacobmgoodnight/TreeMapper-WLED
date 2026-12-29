// Talks to the TreeMapper server on the computer (its HTTPS API). TreeMapper uses a self-signed
// certificate on your own network, so that certificate is accepted for the configured address only.
import Foundation

final class ServerClient: NSObject, URLSessionTaskDelegate {
    let base: String
    private let host: String?
    var onUploadProgress: ((Double) -> Void)?

    private lazy var session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 300 // analysing a video on the computer takes a while
        cfg.timeoutIntervalForResource = 900
        cfg.waitsForConnectivity = false
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    init(base: String) {
        var b = base.trimmingCharacters(in: .whitespacesAndNewlines)
        if !b.lowercased().hasPrefix("http") { b = "https://" + b }
        while b.hasSuffix("/") { b.removeLast() }
        self.base = b
        self.host = URL(string: b)?.host
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           challenge.protectionSpace.host == host,
           let trust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        let p = Double(totalBytesSent) / Double(totalBytesExpectedToSend)
        DispatchQueue.main.async { self.onUploadProgress?(p) }
    }

    private func url(_ path: String) throws -> URL {
        guard let u = URL(string: base + path) else { throw ServerError.message("The server address \"\(base)\" is not valid.") }
        return u
    }

    func get(_ path: String) async throws -> [String: Any] {
        let (data, resp) = try await session.data(for: URLRequest(url: try url(path)))
        return try parse(data, resp)
    }

    func post(_ path: String, _ body: [String: Any] = [:]) async throws -> [String: Any] {
        var req = URLRequest(url: try url(path))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await session.data(for: req)
        return try parse(data, resp)
    }

    /// Upload a recorded video of view `view`; the server decodes it and saves the view.
    func uploadVideo(_ file: URL, view: Int) async throws -> [String: Any] {
        var req = URLRequest(url: try url("/api/scan/video?view=\(view)&save=1&source=ios-app"))
        req.httpMethod = "POST"
        req.setValue("video/quicktime", forHTTPHeaderField: "Content-Type")
        let (data, resp) = try await session.upload(for: req, fromFile: file)
        return try parse(data, resp)
    }

    private func parse(_ data: Data, _ resp: URLResponse) throws -> [String: Any] {
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if let http = resp as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw ServerError.message((obj["error"] as? String) ?? "The server answered with error \(http.statusCode).")
        }
        return obj
    }
}

enum ServerError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let m): return m }
    }
}

/// Plain-language text for network failures.
func describe(_ error: Error) -> String {
    if let e = error as? URLError {
        switch e.code {
        case .cannotConnectToHost, .cannotFindHost, .timedOut, .networkConnectionLost, .notConnectedToInternet:
            return "Cannot reach TreeMapper at the address in Settings. Check the server is running on the computer, the phone is on the same Wi-Fi, and Local Network access is allowed (Settings > Tree Scanner)."
        default:
            return e.localizedDescription
        }
    }
    return error.localizedDescription
}
