import Foundation
import CommonCrypto
import CryptoKit

struct VaultCipher: Codable, Equatable {
    let version: Int
    let iv: String
    let ciphertext: String
    let updatedAt: Int64
}

struct SyncPlaintextEntry: Codable, Equatable {
    let upstream: String
    let apiKey: String
    let addedAt: Int64
    var name: String?
    var expiresAt: String?
    var domain: String?
    var version: Int? = nil
}

struct SyncVaultPayload: Codable, Equatable {
    var entries: [String: SyncPlaintextEntry]
    var updatedAt: Int64
}

enum VaultSyncRevision: Equatable {
    case unknown
    case none
    case revision(Int64)

    var headerValue: String? {
        switch self {
        case .unknown: return nil
        case .none: return "none"
        case .revision(let value): return String(value)
        }
    }
}

enum VaultSyncError: Error, Equatable {
    case locked
    case invalidEndpoint
    case invalidCipher
    case passphraseMismatch
    case unknownRevision
    case unauthorized
    case conflict(operation: String)
    case updateRequired
    case httpError(Int)
    case network

    var userMessage: String {
        switch self {
        case .locked:
            return "Unlock your vault before syncing."
        case .invalidEndpoint:
            return "Sync URL must use HTTPS (or localhost for local testing)."
        case .invalidCipher:
            return "Remote vault payload is invalid or contains unsupported entries. Local vault unchanged."
        case .passphraseMismatch:
            return "Sync passphrase does not match the remote vault. Nothing was overwritten."
        case .unknownRevision:
            return "Refresh and unlock before syncing: the server revision is unknown."
        case .unauthorized:
            return "Sync token was rejected. Sign in again to sync."
        case .conflict(let operation):
            if operation == "delete" {
                return "Vault changed on another device — nothing was deleted; pull to refresh."
            }
            return "Vault changed on another device — pull to refresh. Local entries were kept."
        case .updateRequired:
            return "Update KeyShield to keep syncing. Update the app and refresh."
        case .httpError(let status):
            return "Vault sync failed (HTTP \(status)). Local vault unchanged."
        case .network:
            return "Sync service unreachable. Local vault unchanged."
        }
    }
}

struct VaultSyncHTTPRequest: Equatable {
    let method: String
    let url: URL
    let headers: [String: String]
    let body: Data?
}

struct VaultSyncHTTPResponse: Equatable {
    let status: Int
    let body: Data
}

protocol VaultSyncTransport {
    func send(_ request: VaultSyncHTTPRequest) async throws -> VaultSyncHTTPResponse
}

enum VaultSyncEndpointPolicy {
    static func validateBaseURL(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil else {
            throw VaultSyncError.invalidEndpoint
        }
        let isLoopback = host == "127.0.0.1" || host == "localhost"
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            throw VaultSyncError.invalidEndpoint
        }
        if components.path.hasSuffix("/") {
            components.path = String(components.path.dropLast())
        }
        guard let url = components.url else { throw VaultSyncError.invalidEndpoint }
        return url
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

final class URLSessionVaultSyncTransport: VaultSyncTransport {
    private let session: URLSession
    private let delegate = NoRedirectDelegate()

    init(timeout: TimeInterval = 15) {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        self.session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    func send(_ request: VaultSyncHTTPRequest) async throws -> VaultSyncHTTPResponse {
        var urlRequest = URLRequest(url: request.url)
        urlRequest.httpMethod = request.method
        urlRequest.cachePolicy = .reloadIgnoringLocalCacheData
        urlRequest.httpBody = request.body
        for (key, value) in request.headers {
            urlRequest.setValue(value, forHTTPHeaderField: key)
        }
        do {
            let (data, response) = try await session.data(for: urlRequest)
            guard let http = response as? HTTPURLResponse else { throw VaultSyncError.network }
            return VaultSyncHTTPResponse(status: http.statusCode, body: data)
        } catch let error as VaultSyncError {
            throw error
        } catch {
            throw VaultSyncError.network
        }
    }
}

enum VaultSyncCrypto {
    static let vaultVersion = 1
    static let ivBytes = 12
    private static let infoMaster = Data("ks-master-key-v1".utf8)
    private static let infoVaultId = Data("ks-vault-id-v1".utf8)

    static func deriveSyncKey(from prfOutput: Data) -> Data {
        let derived = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: prfOutput),
            salt: Data(),
            info: infoMaster,
            outputByteCount: 32
        )
        return derived.withUnsafeBytes { Data($0) }
    }

    static func deriveVaultId(from prfOutput: Data) -> String {
        let derived = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: prfOutput),
            salt: Data(),
            info: infoVaultId,
            outputByteCount: 16
        )
        return derived.withUnsafeBytes { Data($0) }.map { String(format: "%02x", $0) }.joined()
    }

    static func deriveSyncKey(passphrase: String, vaultId: String) throws -> Data {
        guard !passphrase.isEmpty, !vaultId.isEmpty else {
            throw VaultSyncError.invalidCipher
        }
        let password = Array(passphrase.utf8)
        var salt = Data("ks-sync-passphrase-v1:".utf8)
        salt.append(Data(vaultId.utf8))
        var output = [UInt8](repeating: 0, count: 32)
        let status = password.withUnsafeBytes { p in
            salt.withUnsafeBytes { s in
                CCKeyDerivationPBKDF(
                    CCPBKDFAlgorithm(kCCPBKDF2),
                    p.baseAddress!.assumingMemoryBound(to: Int8.self),
                    password.count,
                    s.baseAddress!.assumingMemoryBound(to: UInt8.self),
                    salt.count,
                    CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                    600_000,
                    &output,
                    32
                )
            }
        }
        guard status == kCCSuccess else { throw VaultSyncError.invalidCipher }
        return Data(output)
    }

    static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func base64URLDecode(_ text: String) -> Data? {
        guard !text.isEmpty else { return nil }
        var base64 = text
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder != 0 {
            base64 += String(repeating: "=", count: 4 - remainder)
        }
        return Data(base64Encoded: base64)
    }

    static func validateCipher(_ cipher: VaultCipher) throws -> VaultCipher {
        guard cipher.version == vaultVersion,
              cipher.updatedAt >= 0,
              let iv = base64URLDecode(cipher.iv), iv.count == ivBytes,
              let ct = base64URLDecode(cipher.ciphertext), ct.count >= 16 else {
            throw VaultSyncError.invalidCipher
        }
        return cipher
    }

    static func encrypt(
        records: [StoredEntry],
        localKey: Data,
        syncKey: Data,
        updatedAt: Int64
    ) throws -> VaultCipher {
        guard localKey.count == 32, syncKey.count == 32, updatedAt >= 0 else {
            throw VaultSyncError.invalidCipher
        }
        var entries: [String: SyncPlaintextEntry] = [:]
        let detector = KeyDetector()
        for record in records {
            let raw = try Cipher.open(record.ciphertext, key: localKey)
            guard let value = String(data: raw, encoding: .utf8),
                  value.hasPrefix("FAKE_KEYSHIELD_NOT_A_KEY::"),
                  detector.detect(value) != nil else {
                throw VaultSyncError.invalidCipher
            }
            entries[record.metadata.id.uuidString] = SyncPlaintextEntry(
                upstream: record.metadata.provider,
                apiKey: value,
                addedAt: Int64(record.metadata.createdAt.timeIntervalSince1970 * 1000),
                name: record.metadata.label,
                expiresAt: nil,
                domain: nil,
                version: record.metadata.version
            )
        }
        let payload = SyncVaultPayload(entries: entries, updatedAt: updatedAt)
        let plaintext = try JSONEncoder().encode(payload)
        let iv = try SecureRandom.bytes(ivBytes)
        let sealed = try AES.GCM.seal(plaintext, using: SymmetricKey(data: syncKey), nonce: AES.GCM.Nonce(data: iv))
        var combinedCiphertext = Data(sealed.ciphertext)
        combinedCiphertext.append(sealed.tag)
        return VaultCipher(
            version: vaultVersion,
            iv: base64URLEncode(iv),
            ciphertext: base64URLEncode(combinedCiphertext),
            updatedAt: updatedAt
        )
    }

    static func decrypt(
        _ cipher: VaultCipher,
        syncKey: Data,
        localKey: Data,
        now: Date = Date()
    ) throws -> [StoredEntry] {
        _ = try validateCipher(cipher)
        guard localKey.count == 32, syncKey.count == 32,
              let iv = base64URLDecode(cipher.iv),
              let combined = base64URLDecode(cipher.ciphertext),
              combined.count >= 16 else {
            throw VaultSyncError.invalidCipher
        }
        let ciphertext = combined.prefix(combined.count - 16)
        let tag = combined.suffix(16)
        let plaintext: Data
        do {
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: ciphertext, tag: tag)
            plaintext = try AES.GCM.open(box, using: SymmetricKey(data: syncKey))
        } catch {
            throw VaultSyncError.invalidCipher
        }
        let payload: SyncVaultPayload
        do {
            payload = try JSONDecoder().decode(SyncVaultPayload.self, from: plaintext)
        } catch {
            throw VaultSyncError.invalidCipher
        }
        let detector = KeyDetector()
        var records: [StoredEntry] = []
        for (rawKey, item) in payload.entries.sorted(by: { $0.key < $1.key }) {
            guard item.apiKey.hasPrefix("FAKE_KEYSHIELD_NOT_A_KEY::"),
                  let detected = detector.detect(item.apiKey) else {
                throw VaultSyncError.invalidCipher
            }
            let id = UUID(uuidString: rawKey) ?? UUID()
            let label = (item.name?.isEmpty == false) ? item.name! : rawKey
            let createdAt = Date(timeIntervalSince1970: Double(item.addedAt) / 1000.0)
            let fingerprint = SHA256.hash(data: Data(item.apiKey.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
            let meta = VaultEntry(
                id: id,
                label: label,
                provider: item.upstream.isEmpty ? detected.provider : item.upstream,
                version: max(1, item.version ?? 1),
                createdAt: createdAt,
                updatedAt: now,
                fingerprint: fingerprint
            )
            let sealedLocal = try Cipher.seal(Data(item.apiKey.utf8), key: localKey)
            records.append(StoredEntry(metadata: meta, ciphertext: sealedLocal))
        }
        return records
    }
}

final class VaultSyncClient {
    private let transport: VaultSyncTransport
    private let nowMs: () -> Int64
    private(set) var confirmedRevision: VaultSyncRevision = .unknown
    private(set) var confirmedCipher: VaultCipher?

    init(
        transport: VaultSyncTransport = URLSessionVaultSyncTransport(),
        nowMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.transport = transport
        self.nowMs = nowMs
    }

    func reset() {
        confirmedRevision = .unknown
        confirmedCipher = nil
    }

    func restore(revision: VaultSyncRevision, cipher: VaultCipher?) {
        confirmedRevision = revision
        confirmedCipher = cipher
    }

    private func endpointURL(baseURL: String, vaultId: String) throws -> URL {
        let base = try VaultSyncEndpointPolicy.validateBaseURL(baseURL)
        guard !vaultId.isEmpty,
              let encoded = vaultId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: "\(base.absoluteString)/vault/\(encoded)") else {
            throw VaultSyncError.invalidEndpoint
        }
        return url
    }

    @discardableResult
    func pull(baseURL: String, vaultId: String, token: String) async throws -> VaultCipher? {
        guard !token.isEmpty else { throw VaultSyncError.unauthorized }
        let url = try endpointURL(baseURL: baseURL, vaultId: vaultId)
        let response = try await transport.send(VaultSyncHTTPRequest(
            method: "GET",
            url: url,
            headers: [
                "Authorization": "Bearer \(token)",
                "Cache-Control": "no-store",
            ],
            body: nil
        ))
        if response.status == 304 {
            throw VaultSyncError.unknownRevision
        }
        if response.status == 404 {
            confirmedRevision = .none
            confirmedCipher = nil
            return nil
        }
        if response.status == 401 || response.status == 403 {
            throw VaultSyncError.unauthorized
        }
        guard (200...299).contains(response.status) else {
            throw VaultSyncError.httpError(response.status)
        }
        let decoded: VaultCipher
        do {
            decoded = try JSONDecoder().decode(VaultCipher.self, from: response.body)
        } catch {
            throw VaultSyncError.invalidCipher
        }
        let validated = try VaultSyncCrypto.validateCipher(decoded)
        confirmedRevision = .revision(validated.updatedAt)
        confirmedCipher = validated
        return validated
    }

    @discardableResult
    func push(baseURL: String, vaultId: String, token: String, encrypted: VaultCipher) async throws -> VaultCipher {
        guard let baseHeader = confirmedRevision.headerValue else {
            throw VaultSyncError.unknownRevision
        }
        guard !token.isEmpty else { throw VaultSyncError.unauthorized }
        let validated = try VaultSyncCrypto.validateCipher(encrypted)
        let baseValue: Int64?
        switch confirmedRevision {
        case .revision(let rev): baseValue = rev
        case .none: baseValue = nil
        case .unknown: throw VaultSyncError.unknownRevision
        }
        let nextUpdatedAt = max(nowMs(), (baseValue ?? -1) + 1)
        let nextCipher = VaultCipher(
            version: validated.version,
            iv: validated.iv,
            ciphertext: validated.ciphertext,
            updatedAt: nextUpdatedAt
        )
        let url = try endpointURL(baseURL: baseURL, vaultId: vaultId)
        let body = try JSONEncoder().encode(nextCipher)
        let response = try await transport.send(VaultSyncHTTPRequest(
            method: "PUT",
            url: url,
            headers: [
                "Authorization": "Bearer \(token)",
                "Content-Type": "application/json",
                "X-Vault-Base-Revision": baseHeader,
                "Cache-Control": "no-store",
            ],
            body: body
        ))
        if response.status == 409 { throw VaultSyncError.conflict(operation: "sync") }
        if response.status == 428 { throw VaultSyncError.updateRequired }
        if response.status == 401 || response.status == 403 { throw VaultSyncError.unauthorized }
        guard (200...299).contains(response.status) else {
            throw VaultSyncError.httpError(response.status)
        }
        confirmedRevision = .revision(nextUpdatedAt)
        confirmedCipher = nextCipher
        return nextCipher
    }

    func remove(baseURL: String, vaultId: String, token: String) async throws {
        guard let baseHeader = confirmedRevision.headerValue else {
            throw VaultSyncError.unknownRevision
        }
        guard !token.isEmpty else { throw VaultSyncError.unauthorized }
        let url = try endpointURL(baseURL: baseURL, vaultId: vaultId)
        let response = try await transport.send(VaultSyncHTTPRequest(
            method: "DELETE",
            url: url,
            headers: [
                "Authorization": "Bearer \(token)",
                "X-Vault-Base-Revision": baseHeader,
                "Cache-Control": "no-store",
            ],
            body: nil
        ))
        if response.status == 409 { throw VaultSyncError.conflict(operation: "delete") }
        if response.status == 428 { throw VaultSyncError.updateRequired }
        if response.status == 401 || response.status == 403 { throw VaultSyncError.unauthorized }
        guard (200...299).contains(response.status) else {
            throw VaultSyncError.httpError(response.status)
        }
        confirmedRevision = .none
        confirmedCipher = nil
    }
}
