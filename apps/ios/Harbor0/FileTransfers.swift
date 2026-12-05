import Foundation
import CryptoKit
import UniformTypeIdentifiers

actor FileTransfers {
    private let api: HarborAPI
    private let storage: URLSession
    init(api: HarborAPI, storage: URLSession = URLSession(configuration: .ephemeral)) {
        self.api = api
        self.storage = storage
    }

    static func digest(_ file: URL) throws -> (hash: String, size: Int64) {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hash = SHA256()
        var size: Int64 = 0
        // Each chunk is released as it goes: FileHandle's reads are autoreleased, so without the pool a whole video
        // stays in memory until the loop ends, and a few at once push iOS into freezing the iPhone.
        while try autoreleasepool(invoking: { () throws -> Bool in
            guard let data = try handle.read(upToCount: 1024 * 1024), !data.isEmpty else { return false }
            try Task.checkCancellation()
            hash.update(data: data)
            size += Int64(data.count)
            return true
        }) {}
        return (hash.finalize().map { String(format: "%02x", $0) }.joined(), size)
    }

    static func safeName(_ value: String) throws -> String {
        guard !value.isEmpty, value != ".", value != "..",
              !value.contains("/"), !value.contains("\\"),
              value.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw APIError(status: 0, message: "This file has an invalid name.")
        }
        return value
    }

    private func workspace() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("HarborTransfers", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true,
                                              attributes: [.protectionKey: FileProtectionType.complete])
        return url
    }

    func upload(_ source: URL, parentID: String?, progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        let directory = try workspace()
        defer { try? FileManager.default.removeItem(at: directory) }
        let snapshot = directory.appendingPathComponent("source")
        await progress("Preparing \(source.lastPathComponent)…", nil)
        // Coordinate with Files providers and freeze the bytes before hashing/uploading.
        var coordinationError: NSError?
        var copyError: Error?
        NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &coordinationError) { readable in
            do { try FileManager.default.copyItem(at: readable, to: snapshot) }
            catch { copyError = error }
        }
        if let error = coordinationError ?? copyError as NSError? { throw error }
        let name = try Self.safeName(source.lastPathComponent)
        let result = try await create(snapshot, name: name, directory: directory, body: [
            "operationId": UUID().uuidString, "parentId": parentID as Any? ?? NSNull()
        ])
        try await send(result, directory: directory, name: name, progress: progress)
    }

    /// A new version of `item` from a file on the phone; its name stays the item's.
    func uploadVersion(_ source: URL, of item: DriveItem, progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws {
        guard let revision = item.revision, revision > 0 else { throw APIError(status: 0, message: "Refresh this list before changing the file.") }
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        let directory = try workspace()
        defer { try? FileManager.default.removeItem(at: directory) }
        let snapshot = directory.appendingPathComponent("source")
        var coordinationError: NSError?
        var copyError: Error?
        NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &coordinationError) { readable in
            do { try FileManager.default.copyItem(at: readable, to: snapshot) } catch { copyError = error }
        }
        if let error = coordinationError ?? copyError as NSError? { throw error }
        let prepared = try await create(snapshot, name: item.name, directory: directory, body: [
            "operationId": UUID().uuidString, "parentId": item.parentId as Any? ?? NSNull(), "driveItemId": item.id, "baseRevision": revision
        ])
        try await send(prepared, directory: directory, name: item.name, progress: progress)
    }

    /// The upload as the server sees it: on an end-to-end encrypted account the file is sealed first
    /// (its own key, chunk by chunk) and only its stored size and SHA-256 go up; the name is encrypted on the way.
    struct Prepared { let upload: UploadResponse.Upload; let file: URL; let size: Int64; let hash: String; let encrypted: Bool }
    func create(_ snapshot: URL, name: String, directory: URL, body extra: [String: Any]) async throws -> Prepared {
        var body = extra
        body["name"] = name
        var file = snapshot
        var fingerprint: (hash: String, size: Int64)
        let keys = try api.transferKeys.forUpload()
        if let keys {
            let sealed = directory.appendingPathComponent("sealed")
            fingerprint = try FileCipher.create(keys).encryptFile(snapshot, to: sealed)
            file = sealed
            body["mimeType"] = "application/octet-stream"
            body["encrypted"] = true
        } else {
            fingerprint = try Self.digest(snapshot)
            body["mimeType"] = UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            body["contentHash"] = fingerprint.hash
        }
        body["sizeBytes"] = fingerprint.size
        let result: UploadResponse = try await api.request("/v1/uploads", method: "POST", body: body)
        return Prepared(upload: result.upload, file: file, size: fingerprint.size, hash: fingerprint.hash, encrypted: keys != nil)
    }

    @discardableResult
    func send(_ prepared: Prepared, directory: URL, name: String, progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws -> DriveItem {
        let upload = prepared.upload
        let snapshot = prepared.file
        let fingerprint = (hash: prepared.hash, size: prepared.size)
        do {
            guard upload.partSizeBytes > 0 else { throw URLError(.badServerResponse) }
            let count = max(1, Int((fingerprint.size + upload.partSizeBytes - 1) / upload.partSizeBytes))
            guard count <= 10_000 else { throw APIError(status: 0, message: "This file is too large to upload.") }
            let input = try FileHandle(forReadingFrom: snapshot)
            defer { try? input.close() }
            var completed: [CompletedPart] = []
            var sent: Int64 = 0
            for number in 1...count {
                try Task.checkCancellation()
                let chunk = directory.appendingPathComponent("part")
                FileManager.default.createFile(atPath: chunk.path, contents: nil)
                let output = try FileHandle(forWritingTo: chunk)
                do {
                    var remaining = min(upload.partSizeBytes, fingerprint.size - sent)
                    while remaining > 0 {
                        try Task.checkCancellation()
                        try autoreleasepool {
                            guard let data = try input.read(upToCount: Int(min(remaining, 1024 * 1024))), !data.isEmpty else {
                                throw APIError(status: 0, message: "The selected file could not be read. Try selecting it again.")
                            }
                            try output.write(contentsOf: data)
                            remaining -= Int64(data.count)
                        }
                    }
                    try output.close()
                } catch { try? output.close(); throw error }
                var etag: String?
                for attempt in 0..<3 {
                    do {
                        let urls: PartURLs = try await api.request("/v1/uploads/\(upload.id)/parts", method: "POST", body: ["partNumbers": [number]])
                        guard let url = urls.parts.first(where: { $0.partNumber == number })?.uploadUrl else { throw URLError(.badServerResponse) }
                        try Self.validateStorageURL(url, apiURL: api.baseURL)
                        var request = URLRequest(url: url)
                        request.httpMethod = "PUT"
                        request.timeoutInterval = 300
                        let (_, response) = try await storage.upload(for: request, fromFile: chunk)
                        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                              let value = http.value(forHTTPHeaderField: "ETag"), !value.isEmpty else { throw URLError(.badServerResponse) }
                        etag = value
                        break
                    } catch {
                        try Task.checkCancellation()
                        ProblemReports.of(api).report("UPLOAD_PART_RETRY", stage: "storage", error: error, uploadId: upload.id, sizeBytes: fingerprint.size, partNumber: number, attempt: attempt)
                        if attempt == 2 { throw error }
                    }
                }
                guard let etag else { throw URLError(.badServerResponse) }
                completed.append(CompletedPart(partNumber: number, etag: etag))
                sent += min(upload.partSizeBytes, fingerprint.size - sent)
                await progress("Uploading \(name)…", fingerprint.size == 0 ? 1 : Double(sent) / Double(fingerprint.size))
                try FileManager.default.removeItem(at: chunk)
            }
            await progress("Finishing \(name)…", nil)
            let done: ItemResponse = try await api.request("/v1/uploads/\(upload.id)/complete", method: "POST", body: [
                "parts": completed.map { ["partNumber": $0.partNumber, "etag": $0.etag] as [String: Any] },
                "contentHash": fingerprint.hash
            ])
            return done.item
        } catch {
            ProblemReports.of(api).report("UPLOAD_FAILED", stage: error is URLError ? "storage" : "other", error: error, uploadId: upload.id, sizeBytes: fingerprint.size)
            // A separate task can release quota even if the transfer was cancelled.
            let cleanup = Task { @MainActor [api] in
                let _: EmptyResponse? = try? await api.request("/v1/uploads/\(upload.id)", method: "DELETE")
            }
            await cleanup.value
            throw error
        }
    }

    func download(_ item: DriveItem, progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws -> URL {
        try await download(["driveItemId": item.id], name: item.name, progress: progress)
    }

    /// A signed link to a file for playing it as it is read (`MediaStream`), and the keys an encrypted one is read with.
    func streamLink(_ item: DriveItem) async throws -> (link: DownloadResponse, keys: AccountKeys?) {
        let link: DownloadResponse = try await api.request("/v1/downloads", method: "POST", body: ["driveItemId": item.id, "preview": true])
        if link.uploadMismatch == true {
            throw APIError(status: 0, message: "This file was damaged while it was uploaded. Upload it again from the original.", code: "UPLOAD_MISMATCH")
        }
        try Self.validateStorageURL(link.downloadUrl, apiURL: api.baseURL)
        return (link, link.encrypted == true ? try api.transferKeys.forRead() : nil)
    }

    /// Downloads any authorized content: a file, a file version (`versionId`) or a transfer entry (`transferId`, `entryId`).
    func download(_ body: [String: String], name rawName: String, progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws -> URL {
        let name = try Self.safeName(rawName)
        await progress("Downloading \(name)…", nil)
        let authorization: DownloadResponse = try await api.request("/v1/downloads", method: "POST", body: body)
        if authorization.uploadMismatch == true {
            throw APIError(status: 0, message: "This file was damaged while it was uploaded. Upload it again from the original.", code: "UPLOAD_MISMATCH")
        }
        // Known before anything is downloaded: an encrypted file can't be opened without the key.
        let keys = authorization.encrypted == true ? try api.transferKeys.forRead() : nil
        let stored = try await fetch(authorization.downloadUrl, name: name, size: authorization.sizeBytes, hash: authorization.contentHash, progress: progress)
        guard let keys else { return stored }
        await progress("Decrypting \(name)…", nil)
        let plain = stored.deletingLastPathComponent().appendingPathComponent(".decrypting-" + UUID().uuidString)
        do {
            try FileCipher.decryptFile(keys, source: stored, to: plain)
            try FileManager.default.removeItem(at: stored)
            try FileManager.default.moveItem(at: plain, to: stored)
        } catch { try? FileManager.default.removeItem(at: stored.deletingLastPathComponent()); throw error }
        return stored
    }

    /// Fetches a signed storage URL to a temporary file, verifying its size and SHA-256 when known.
    func fetch(_ url: URL, name rawName: String, size: Int64?, hash: String?, progress: @escaping @MainActor @Sendable (String, Double?) -> Void) async throws -> URL {
        let name = try Self.safeName(rawName)
        try Self.validateStorageURL(url, apiURL: api.baseURL)
        let watcher = DownloadWatcher { fraction in Task { @MainActor in progress("Downloading \(name)…", fraction) } }
        let (temporary, response) = try await storage.download(from: url, delegate: watcher)
        defer { try? FileManager.default.removeItem(at: temporary) }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { throw URLError(.badServerResponse) }
        await progress("Checking \(name)…", nil)
        let fingerprint = try Self.digest(temporary)
        if let hash, fingerprint.hash != hash {
            throw APIError(status: 0, message: "The downloaded file failed its integrity check. Try downloading it again.")
        }
        if let size, fingerprint.size != size {
            throw APIError(status: 0, message: "The downloaded file failed its integrity check. Try downloading it again.")
        }
        let directory = try workspace()
        let target = directory.appendingPathComponent(name)
        do { try FileManager.default.moveItem(at: temporary, to: target) }
        catch { try? FileManager.default.removeItem(at: directory); throw error }
        return target
    }

    static func validateStorageURL(_ url: URL, apiURL: URL) throws {
        if url.scheme == "https", url.host != nil { return }
        #if DEBUG
        if apiURL.scheme == "http", ["localhost", "127.0.0.1"].contains(apiURL.host ?? ""),
           url.scheme == "http", ["localhost", "127.0.0.1"].contains(url.host ?? "") { return }
        #endif
        throw APIError(status: 0, message: "The file server did not provide a secure transfer address.")
    }

    static func removePreview(_ url: URL) {
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
    }

    static func cleanPreviousLaunch() {
        // No background transfers are retained in this first version.
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("HarborTransfers", isDirectory: true)
        try? FileManager.default.removeItem(at: scratch)
    }
}

/// Reports a storage download's progress in whole percents as bytes arrive.
private final class DownloadWatcher: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @Sendable (Double) -> Void
    private var observation: NSKeyValueObservation?
    private var last = -1
    private let lock = NSLock()
    init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }
    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        observation = task.progress.observe(\.fractionCompleted) { [weak self] progress, _ in
            guard let self, progress.totalUnitCount > 0 else { return }
            let percent = Int(progress.fractionCompleted * 100)
            self.lock.lock(); defer { self.lock.unlock() }
            guard percent != self.last else { return }
            self.last = percent
            self.report(Double(percent) / 100)
        }
    }
}
