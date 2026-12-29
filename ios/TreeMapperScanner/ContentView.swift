import AVFoundation
import SwiftUI

struct ContentView: View {
    @StateObject private var model = ScanModel()
    @State private var showSettings = false
    @State private var showResult = true

    var body: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .top) {
                CameraPreview(session: model.camera.session)
                    .background(Color.black)
                if showResult, let img = model.resultImage {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFit()
                        .background(Color.black)
                        .onTapGesture { showResult = false }
                }
                HStack {
                    Button {
                        Task { await model.refresh() }
                    } label: {
                        StatusPill(connected: model.connected, sequence: model.sequenceRunning, camera: model.camera)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    Button { showSettings = true } label: {
                        Image(systemName: "gearshape.fill").font(.title2).padding(10)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                }
                .padding(10)
                if !model.phase.isEmpty {
                    VStack {
                        Spacer()
                        VStack(spacing: 6) {
                            Text(model.phase).font(.headline)
                            if let p = model.progress { ProgressView(value: p) } else { ProgressView() }
                        }
                        .padding(12)
                        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
                        .padding()
                    }
                }
            }
            Controls(model: model, camera: model.camera, showResult: $showResult)
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .onAppear { model.appear(); if model.server.isEmpty { showSettings = true } }
        .sheet(isPresented: $showSettings) { SettingsView(model: model) }
    }
}

/// Connection / light sequence / camera lock at a glance.
struct StatusPill: View {
    let connected: Bool
    let sequence: Bool
    @ObservedObject var camera: CameraController

    var body: some View {
        HStack(spacing: 10) {
            Label(connected ? "TreeMapper" : "Not connected", systemImage: connected ? "checkmark.circle.fill" : "xmark.circle.fill")
                .foregroundColor(connected ? .green : .red)
            if sequence { Label("Sequence", systemImage: "sparkles").foregroundColor(.yellow) }
            if camera.locked { Label("Locked", systemImage: "lock.fill").foregroundColor(.green) }
        }
        .font(.caption.bold())
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(.ultraThinMaterial, in: Capsule())
    }
}

struct Controls: View {
    @ObservedObject var model: ScanModel
    @ObservedObject var camera: CameraController
    @Binding var showResult: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !camera.problem.isEmpty {
                Text(camera.problem).foregroundColor(.red).font(.callout)
            }
            Picker("View", selection: $model.view) {
                ForEach(0..<model.views, id: \.self) { k in
                    Text(model.done.contains(k) ? "✓ View \(k + 1)" : "View \(k + 1)").tag(k)
                }
            }
            .pickerStyle(.segmented)
            .disabled(model.busy)

            HStack {
                Image(systemName: "sun.min")
                Slider(value: Binding(get: { camera.exposureStops }, set: { camera.setExposure(stops: $0) }), in: -3...1, step: 0.5)
                Image(systemName: "sun.max")
                Text(String(format: "%+.1f", camera.exposureStops)).font(.caption.monospacedDigit()).frame(width: 36)
            }
            .disabled(model.busy)
            Text(camera.locked
                 ? "Focus, white balance and exposure are locked. Slide darker if LEDs look like big blobs."
                 : "Focus and exposure are locked automatically when you scan (on the lit tree).")
                .font(.caption).foregroundColor(.secondary)

            Button {
                showResult = true
                model.scan()
            } label: {
                Text(model.busy ? "Working…" : "Scan view \(model.view + 1)")
                    .font(.title3.bold()).frame(maxWidth: .infinity).padding(.vertical, 14)
            }
            .buttonStyle(.borderedProminent)
            .tint(.green)
            .disabled(model.busy || !model.connected || !camera.ready)

            if !model.message.isEmpty {
                Text(model.message).font(.callout).foregroundColor(model.messageIsError ? .orange : .primary)
            }
            HStack {
                Button("Build map") { model.buildMap() }
                    .buttonStyle(.bordered)
                    .disabled(model.busy || model.done.count < 2)
                Spacer()
                if camera.locked {
                    Button("Unlock camera") { camera.unlock() }.buttonStyle(.bordered).disabled(model.busy)
                }
            }
            Text("Phone on a tripod, whole tree in the picture, room dark. Same spot for every view; turn the tree between views.")
                .font(.caption2).foregroundColor(.secondary)
        }
        .padding()
    }
}

struct SettingsView: View {
    @ObservedObject var model: ScanModel
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""

    var body: some View {
        NavigationView {
            Form {
                Section(header: Text("TreeMapper server"), footer: Text("The \"On your phone\" address the TreeMapper server prints on the computer, e.g. https://192.168.1.20:8443")) {
                    TextField("https://192.168.1.20:8443", text: $address)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Save and connect") {
                        model.server = address.trimmingCharacters(in: .whitespacesAndNewlines)
                        Task { await model.refresh() }
                        dismiss()
                    }
                }
                Section(header: Text("Status")) {
                    Text(model.connected ? "Connected: \(model.leds) LEDs, \(model.views) views" : "Not connected")
                    if model.sequenceRunning {
                        Button("Stop the light sequence") { model.stopSequence() }
                    }
                }
            }
            .navigationTitle("Settings")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .onAppear { address = model.server }
    }
}

/// Live camera picture.
struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewView {
        let v = PreviewView()
        v.previewLayer.session = session
        v.previewLayer.videoGravity = .resizeAspect
        return v
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}

final class PreviewView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }

    override func layoutSubviews() {
        super.layoutSubviews()
        if let c = previewLayer.connection { CameraController.portrait(c) }
    }
}
