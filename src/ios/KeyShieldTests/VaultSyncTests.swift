import XCTest
@testable import KeyShield

private final class MockSyncTransport: VaultSyncTransport {
    var requests: [VaultSyncHTTPRequest] = []
    var handlers: [(VaultSyncHTTPRequest) throws -> VaultSyncHTTPResponse] = []

    func enqueue(_ handler: @escaping (VaultSyncHTTPRequest) throws -> VaultSyncHTTPResponse) {
        handlers.append(handler)
    }

    func send(_ request: VaultSyncHTTPRequest) async throws -> VaultSyncHTTPResponse {
        requests.append(request)
        guard !handlers.isEmpty else { throw VaultSyncError.network }
        let next = handlers.removeFirst()
        return try next(request)
    }
}

private final class SyncMemoryKeys: VaultKeyStore {
    var key: Data?
    func load() throws -> Data? { key }
    func save(_ key: Data) throws { self.key = key }
}

private struct SyncTempLocation: VaultLocation {
    let directory: URL
}

final class VaultSyncTests: XCTestCase {
    private let syntheticOpenAI = "FAKE_KEYSHIELD_NOT_A_KEY::sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"
    private let syncKey = Data(repeating: 0x42, count: 32)
    private let localKey = Data(repeating: 0x24, count: 32)

    private func makeVault() throws -> VaultStore {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("KeyShieldSyncTest-" + UUID().uuidString)
        let policy = Policy()
        let lock = LockManager(policy: policy)
        lock.unlock()
        let sessions = AgentSessions(policy: policy, lock: lock)
        let keys = SyncMemoryKeys()
        try keys.save(localKey)
        let store = VaultStore(lock: lock, keyStore: keys, location: SyncTempLocation(directory: dir), sessions: sessions)
        try store.createVault()
        return store
    }

    func testHKDFMatchesWebDomainSeparation() {
        let prf = Data((0..<32).map { UInt8($0) })
        let key1 = VaultSyncCrypto.deriveSyncKey(from: prf)
        let key2 = VaultSyncCrypto.deriveSyncKey(from: prf)
        let id1 = VaultSyncCrypto.deriveVaultId(from: prf)
        let id2 = VaultSyncCrypto.deriveVaultId(from: prf)
        XCTAssertEqual(key1.count, 32)
        XCTAssertEqual(key1, key2)
        XCTAssertEqual(id1.count, 32)
        XCTAssertEqual(id1, id2)
        XCTAssertNotEqual(key1.map { String(format: "%02x", $0) }.joined(), id1)
    }

    func testEncryptDecryptRoundTripAndSyntheticGuard() throws {
        let store = try makeVault()
        guard case .saved(let id) = try store.save(label: "OpenAI Test", value: syntheticOpenAI) else {
            return XCTFail("Expected a new vault entry")
        }
        try store.rotate(id, value: syntheticOpenAI + "2")
        let records = try store.records()
        XCTAssertEqual(records[0].metadata.version, 2)
        let cipher = try VaultSyncCrypto.encrypt(records: records, localKey: localKey, syncKey: syncKey, updatedAt: 1000)
        XCTAssertEqual(cipher.version, 1)
        XCTAssertEqual(cipher.updatedAt, 1000)
        let decrypted = try VaultSyncCrypto.decrypt(cipher, syncKey: syncKey, localKey: localKey)
        XCTAssertEqual(decrypted.count, 1)
        XCTAssertEqual(decrypted[0].metadata.label, "OpenAI Test")
        XCTAssertEqual(decrypted[0].metadata.version, 2)
        let restoredValue = String(data: try Cipher.open(decrypted[0].ciphertext, key: localKey), encoding: .utf8)
        XCTAssertEqual(restoredValue, syntheticOpenAI + "2")
    }

    func testCrossDevicePassphraseSyncUsesDistinctLocalKeys() throws {
        let store = try makeVault()
        _ = try store.save(label: "Cross-Device Test", value: syntheticOpenAI)
        let records = try store.records()
        let sharedKeyA = try VaultSyncCrypto.deriveSyncKey(passphrase: "shared-test-passphrase", vaultId: "vault-cross-device")
        let sharedKeyB = try VaultSyncCrypto.deriveSyncKey(passphrase: "shared-test-passphrase", vaultId: "vault-cross-device")
        let deviceBLocalKey = Data(repeating: 0x99, count: 32)
        let cipher = try VaultSyncCrypto.encrypt(records: records, localKey: localKey, syncKey: sharedKeyA, updatedAt: 2000)
        let decrypted = try VaultSyncCrypto.decrypt(cipher, syncKey: sharedKeyB, localKey: deviceBLocalKey)
        XCTAssertEqual(decrypted.count, 1)
        let restored = String(data: try Cipher.open(decrypted[0].ciphertext, key: deviceBLocalKey), encoding: .utf8)
        XCTAssertEqual(restored, syntheticOpenAI)
    }

    func testUnknownRevisionFailsClosedWithZeroRequests() async throws {
        let transport = MockSyncTransport()
        let client = VaultSyncClient(transport: transport, nowMs: { 500 })
        let cipher = VaultCipher(version: 1, iv: VaultSyncCrypto.base64URLEncode(Data(repeating: 1, count: 12)),
                                 ciphertext: VaultSyncCrypto.base64URLEncode(Data(repeating: 2, count: 32)), updatedAt: 100)
        do {
            _ = try await client.push(baseURL: "http://127.0.0.1:8787", vaultId: "vault-12345678", token: "tok", encrypted: cipher)
            XCTFail("Expected unknownRevision")
        } catch let error as VaultSyncError {
            XCTAssertEqual(error, .unknownRevision)
        }
        do {
            try await client.remove(baseURL: "http://127.0.0.1:8787", vaultId: "vault-12345678", token: "tok")
            XCTFail("Expected unknownRevision")
        } catch let error as VaultSyncError {
            XCTAssertEqual(error, .unknownRevision)
        }
        XCTAssertTrue(transport.requests.isEmpty)
    }

    func testPull404ThenPushSendsNoneThenNextRevision() async throws {
        let transport = MockSyncTransport()
        transport.enqueue { _ in VaultSyncHTTPResponse(status: 404, body: Data()) }
        transport.enqueue { _ in VaultSyncHTTPResponse(status: 200, body: Data("{\"ok\":true}".utf8)) }
        transport.enqueue { _ in VaultSyncHTTPResponse(status: 200, body: Data("{\"ok\":true}".utf8)) }

        var clockMs: Int64 = 1000
        let client = VaultSyncClient(transport: transport, nowMs: { clockMs })
        let initial = try await client.pull(baseURL: "http://127.0.0.1:8787", vaultId: "vault-12345678", token: "tok")
        XCTAssertNil(initial)
        XCTAssertEqual(client.confirmedRevision, .none)

        let cipher = VaultCipher(version: 1, iv: VaultSyncCrypto.base64URLEncode(Data(repeating: 1, count: 12)),
                                 ciphertext: VaultSyncCrypto.base64URLEncode(Data(repeating: 2, count: 32)), updatedAt: 100)
        let first = try await client.push(baseURL: "http://127.0.0.1:8787", vaultId: "vault-12345678", token: "tok", encrypted: cipher)
        XCTAssertEqual(first.updatedAt, 1000)
        XCTAssertEqual(transport.requests[1].headers["X-Vault-Base-Revision"], "none")

        clockMs = 900 // earlier clock must still strictly advance revision
        let second = try await client.push(baseURL: "http://127.0.0.1:8787", vaultId: "vault-12345678", token: "tok", encrypted: cipher)
        XCTAssertEqual(second.updatedAt, 1001)
        XCTAssertEqual(transport.requests[2].headers["X-Vault-Base-Revision"], "1000")
    }

    func testConflictAndNetworkFailurePreserveConfirmedStateWithNoRetry() async throws {
        let transport = MockSyncTransport()
        let remote = VaultCipher(version: 1, iv: VaultSyncCrypto.base64URLEncode(Data(repeating: 3, count: 12)),
                                 ciphertext: VaultSyncCrypto.base64URLEncode(Data(repeating: 4, count: 32)), updatedAt: 2000)
        let remoteData = try JSONEncoder().encode(remote)
        transport.enqueue { _ in VaultSyncHTTPResponse(status: 200, body: remoteData) }
        transport.enqueue { _ in VaultSyncHTTPResponse(status: 409, body: Data()) }
        transport.enqueue { _ in VaultSyncHTTPResponse(status: 428, body: Data()) }
        transport.enqueue { _ in throw VaultSyncError.network }

        let client = VaultSyncClient(transport: transport, nowMs: { 3000 })
        _ = try await client.pull(baseURL: "https://sync.ks.aileena.xyz", vaultId: "vault-12345678", token: "tok")
        XCTAssertEqual(client.confirmedRevision, .revision(2000))

        do {
            _ = try await client.push(baseURL: "https://sync.ks.aileena.xyz", vaultId: "vault-12345678", token: "tok", encrypted: remote)
            XCTFail("Expected conflict")
        } catch let error as VaultSyncError {
            XCTAssertEqual(error, .conflict(operation: "sync"))
        }
        XCTAssertEqual(client.confirmedRevision, .revision(2000))
        XCTAssertEqual(transport.requests.count, 2)

        do {
            try await client.remove(baseURL: "https://sync.ks.aileena.xyz", vaultId: "vault-12345678", token: "tok")
            XCTFail("Expected updateRequired")
        } catch let error as VaultSyncError {
            XCTAssertEqual(error, .updateRequired)
        }
        XCTAssertEqual(client.confirmedRevision, .revision(2000))

        do {
            _ = try await client.pull(baseURL: "https://sync.ks.aileena.xyz", vaultId: "vault-12345678", token: "tok")
            XCTFail("Expected network error")
        } catch let error as VaultSyncError {
            XCTAssertEqual(error, .network)
        }
        XCTAssertEqual(client.confirmedRevision, .revision(2000))
        XCTAssertEqual(transport.requests.count, 4)
    }

    func testEndpointPolicyRejectsInsecureNonLoopback() {
        XCTAssertThrowsError(try VaultSyncEndpointPolicy.validateBaseURL("http://evil.example"))
        XCTAssertThrowsError(try VaultSyncEndpointPolicy.validateBaseURL("https://user:pass@sync.ks.aileena.xyz"))
        XCTAssertNoThrow(try VaultSyncEndpointPolicy.validateBaseURL("https://sync.ks.aileena.xyz/"))
        XCTAssertNoThrow(try VaultSyncEndpointPolicy.validateBaseURL("http://127.0.0.1:8787"))
        XCTAssertNoThrow(try VaultSyncEndpointPolicy.validateBaseURL("http://localhost:8787"))
    }
}
