// One tap per view: start the tree's light sequence, lock the camera, record one cycle of the sequence,
// upload it; TreeMapper on the computer decodes it and saves the view.
import SwiftUI
import UIKit

@MainActor
final class ScanModel: ObservableObject {
    let camera = CameraController()
    private var client: ServerClient

    @Published var server: String {
        didSet {
            UserDefaults.standard.set(server, forKey: "server")
            connected = false
            done.removeAll()
            client = makeClient()
        }
    }
    @Published var connected = false
    @Published var views = 4
    @Published var leds = 0
    @Published var view = 0
    @Published var done: Set<Int> = []
    @Published var busy = false
    @Published var phase = ""
    @Published var progress: Double? = nil
    @Published var message = ""
    @Published var messageIsError = false
    @Published var resultImage: UIImage? = nil
    @Published var sequenceRunning = false
    private var cycleMs: Double = 14000

    init() {
        let saved = UserDefaults.standard.string(forKey: "server") ?? ""
        server = saved
        client = ServerClient(base: saved)
        client.onUploadProgress = { [weak self] p in Task { @MainActor in self?.uploadProgress(p) } }
    }

    private func makeClient() -> ServerClient {
        let c = ServerClient(base: server)
        c.onUploadProgress = { [weak self] p in Task { @MainActor in self?.uploadProgress(p) } }
        return c
    }

    private func uploadProgress(_ p: Double) {
        guard phase.hasPrefix("Uploading") else { return }
        progress = p
        phase = "Uploading the video… \(Int(p * 100))%"
        if p >= 0.999 { phase = "Finding the LEDs on the computer…"; progress = nil }
    }

    func appear() {
        UIApplication.shared.isIdleTimerDisabled = true
        camera.start()
        guard !server.isEmpty else {
            show("Open Settings and enter the HTTPS address printed by TreeMapper.", error: false)
            return
        }
        Task {
            await refresh()
            // the first connection can fail while iOS is still asking for Local Network access: retry
            for _ in 0..<5 where !connected {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                await refresh()
            }
        }
    }

    /// Read the LED count, number of views and which views are already scanned.
    func refresh() async {
        guard !server.isEmpty else {
            show("Open Settings and enter the HTTPS address printed by TreeMapper.", error: false)
            return
        }
        do {
            let c = try await client.get("/api/config")
            let cfg = (c["config"] as? [String: Any]) ?? c
            views = max(1, (cfg["views"] as? Int) ?? 4)
            leds = (cfg["pixelCount"] as? Int) ?? 0
            let s = try await client.get("/api/scans")
            var d = Set<Int>()
            if let list = s["scans"] as? [Any] {
                for (k, item) in list.enumerated() {
                    if let scan = item as? [String: Any], scan["finishedAt"] is String { d.insert(k) }
                }
            }
            done = d
            if view >= views { view = 0 }
            let q = try await client.get("/api/scan/sequence")
            sequenceRunning = (q["running"] as? Bool) ?? false
            if let ms = q["cycleMs"] as? Double { cycleMs = ms }
            connected = true
            if message.hasPrefix("Cannot reach") || message.hasPrefix("Open Settings") { show("", error: false) }
        } catch {
            connected = false
            show(describe(error), error: true)
        }
    }

    private func show(_ text: String, error: Bool) {
        message = text
        messageIsError = error
    }

    /// Scan the selected view.
    func scan() {
        guard !busy else { return }
        busy = true
        resultImage = nil
        show("", error: false)
        Task {
            defer { busy = false; phase = ""; progress = nil }
            do {
                phase = "Starting the light sequence…"
                let seq = try await client.post("/api/scan/sequence", ["on": true])
                if let ms = seq["cycleMs"] as? Double { cycleMs = ms }
                sequenceRunning = true
                connected = true
                try await Task.sleep(nanoseconds: 1_200_000_000)
                if !camera.locked {
                    phase = "Focusing and locking the exposure…"
                    await withCheckedContinuation { (k: CheckedContinuation<Void, Never>) in
                        camera.lock(stops: camera.exposureStops) { k.resume() }
                    }
                }
                // one full cycle of the sequence plus a margin, so every pattern is in the video
                let seconds = cycleMs / 1000 * 1.15 + 1.5
                let started = Date()
                phase = "Recording – keep still"
                let ticker = Task { @MainActor in
                    while !Task.isCancelled {
                        let left = max(0, seconds - Date().timeIntervalSince(started))
                        self.phase = "Recording – keep still (\(Int(left.rounded(.up))) s)"
                        self.progress = min(1, Date().timeIntervalSince(started) / seconds)
                        try? await Task.sleep(nanoseconds: 250_000_000)
                    }
                }
                let file: URL = try await withCheckedThrowingContinuation { k in
                    camera.record(seconds: seconds) { result in k.resume(with: result) }
                }
                ticker.cancel()
                phase = "Uploading the video… 0%"
                progress = 0
                let scanned = view
                let r = try await client.uploadVideo(file, view: scanned)
                try? FileManager.default.removeItem(at: file)
                let points = (r["points"] as? [[String: Any]]) ?? []
                let found = points.filter { (($0["conf"] as? Double) ?? 0) >= 0.35 }.count
                let stats = (r["stats"] as? [String: Any]) ?? [:]
                let visible = (stats["visible"] as? Int) ?? 0
                if let pv = r["preview"] as? String, let comma = pv.firstIndex(of: ","),
                   let data = Data(base64Encoded: String(pv[pv.index(after: comma)...])) {
                    resultImage = UIImage(data: data)
                }
                done.insert(scanned)
                let few = leds > 0 && Double(found) < Double(leds) * 0.2
                if few {
                    show("View \(scanned + 1): only \(found) LEDs found (\(visible) seen switching). Make sure the whole tree is in view, try the exposure a little darker, and darken the room. Scan again to replace it.", error: true)
                } else if let next = (0..<views).first(where: { !done.contains($0) }) {
                    view = next
                    show("View \(scanned + 1): \(found) LEDs found. Turn the tree to view \(next + 1) and tap Scan.", error: false)
                } else {
                    show("View \(scanned + 1): \(found) LEDs found. All \(views) views are scanned: tap Build map.", error: false)
                }
            } catch {
                show(describe(error), error: true)
            }
        }
    }

    /// Build the 3D map from the scanned views and hand the tree back to WLED.
    func buildMap() {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false; phase = "" }
            do {
                phase = "Building the map…"
                _ = try? await client.post("/api/scan/sequence", ["on": false])
                sequenceRunning = false
                let r = try await client.post("/api/reconstruct", [:])
                let counts = ((r["meta"] as? [String: Any])?["counts"] as? [String: Any]) ?? [:]
                let tri = (counts["tri"] as? Int) ?? 0
                let single = (counts["single"] as? Int) ?? 0
                let interp = (counts["interp"] as? Int) ?? 0
                show("Map built: \(tri) LEDs placed from several views, \(single) from one view, \(interp) filled in. Open the Map tab of TreeMapper in a browser to check it and make layouts.", error: false)
            } catch {
                show(describe(error), error: true)
            }
        }
    }

    func stopSequence() {
        Task {
            _ = try? await client.post("/api/scan/sequence", ["on": false])
            sequenceRunning = false
        }
    }
}
