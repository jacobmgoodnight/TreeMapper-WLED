// The camera, with the controls a web page cannot have: focus, white balance and exposure locked, low-light
// boost, HDR and stabilisation off, a fixed 30 fps. Records short videos of the tree's light sequence.
import AVFoundation
import UIKit

final class CameraController: NSObject, ObservableObject, AVCaptureFileOutputRecordingDelegate {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "treemapper.camera")
    private let movieOutput = AVCaptureMovieFileOutput()
    private var device: AVCaptureDevice?
    private var finishRecording: ((Result<URL, Error>) -> Void)?
    private var meteredDuration: CMTime?
    private var meteredISO: Float?

    @Published var ready = false
    @Published var locked = false
    @Published var problem = ""
    /// Exposure relative to what the camera metered on the lit tree, in stops (-1 = half as bright).
    @Published var exposureStops: Double = -1

    func start() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configure()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { ok in
                if ok { self.configure() } else { self.report("Camera access was refused. Allow it in Settings > Tree Scanner > Camera.") }
            }
        default:
            report("Camera access was refused. Allow it in Settings > Tree Scanner > Camera.")
        }
    }

    func stop() {
        queue.async { if self.session.isRunning { self.session.stopRunning() } }
    }

    private func report(_ text: String) {
        DispatchQueue.main.async { self.problem = text }
    }

    private func configure() {
        queue.async {
            if self.device == nil {
                self.session.beginConfiguration()
                self.session.sessionPreset = .hd1280x720
                guard let dev = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                      let input = try? AVCaptureDeviceInput(device: dev),
                      self.session.canAddInput(input) else {
                    self.session.commitConfiguration()
                    self.report("No back camera found.")
                    return
                }
                self.session.addInput(input)
                if self.session.canAddOutput(self.movieOutput) { self.session.addOutput(self.movieOutput) }
                if let c = self.movieOutput.connection(with: .video) {
                    if c.isVideoStabilizationSupported { c.preferredVideoStabilizationMode = .off }
                    Self.portrait(c)
                }
                self.session.commitConfiguration()
                self.device = dev
                do {
                    try dev.lockForConfiguration()
                    if dev.isLowLightBoostSupported { dev.automaticallyEnablesLowLightBoostWhenAvailable = false }
                    if dev.activeFormat.isVideoHDRSupported {
                        dev.automaticallyAdjustsVideoHDREnabled = false
                        dev.isVideoHDREnabled = false
                    }
                    if dev.activeFormat.videoSupportedFrameRateRanges.contains(where: { $0.minFrameRate <= 30 && 30 <= $0.maxFrameRate }) {
                        dev.activeVideoMinFrameDuration = CMTime(value: 1, timescale: 30)
                        dev.activeVideoMaxFrameDuration = CMTime(value: 1, timescale: 30)
                    }
                    dev.unlockForConfiguration()
                } catch {
                    self.report("Could not set up the camera: \(error.localizedDescription)")
                }
            }
            if !self.session.isRunning { self.session.startRunning() }
            DispatchQueue.main.async { self.ready = true }
        }
    }

    /// The app is portrait only; videos are written upright.
    static func portrait(_ c: AVCaptureConnection) {
        if #available(iOS 17.0, *) {
            if c.isVideoRotationAngleSupported(90) { c.videoRotationAngle = 90 }
        } else if c.isVideoOrientationSupported {
            c.videoOrientation = .portrait
        }
    }

    /// Let the camera meter and focus on the tree (with the light sequence running), then freeze focus,
    /// white balance and exposure. Exposure is set `exposureStops` darker/brighter than metered.
    func lock(stops: Double, completion: @escaping () -> Void) {
        queue.async {
            guard let dev = self.device else { DispatchQueue.main.async { completion() }; return }
            do {
                try dev.lockForConfiguration()
                if dev.isFocusModeSupported(.continuousAutoFocus) { dev.focusMode = .continuousAutoFocus }
                if dev.isExposureModeSupported(.continuousAutoExposure) { dev.exposureMode = .continuousAutoExposure }
                if dev.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) { dev.whiteBalanceMode = .continuousAutoWhiteBalance }
                dev.unlockForConfiguration()
            } catch {}
            Thread.sleep(forTimeInterval: 2.0)
            do {
                try dev.lockForConfiguration()
                if dev.isFocusModeSupported(.locked) { dev.focusMode = .locked }
                if dev.isWhiteBalanceModeSupported(.locked) { dev.whiteBalanceMode = .locked }
                self.meteredDuration = dev.exposureDuration
                self.meteredISO = dev.iso
                dev.unlockForConfiguration()
            } catch {}
            self.applyExposure(dev, stops: stops)
            DispatchQueue.main.async {
                self.locked = true
                completion()
            }
        }
    }

    /// Change the locked exposure (e.g. from the slider).
    func setExposure(stops: Double) {
        exposureStops = stops
        queue.async {
            if let dev = self.device, self.meteredDuration != nil { self.applyExposure(dev, stops: stops) }
        }
    }

    func unlock() {
        queue.async {
            guard let dev = self.device else { return }
            do {
                try dev.lockForConfiguration()
                if dev.isFocusModeSupported(.continuousAutoFocus) { dev.focusMode = .continuousAutoFocus }
                if dev.isExposureModeSupported(.continuousAutoExposure) { dev.exposureMode = .continuousAutoExposure }
                if dev.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) { dev.whiteBalanceMode = .continuousAutoWhiteBalance }
                dev.unlockForConfiguration()
            } catch {}
            self.meteredDuration = nil
            DispatchQueue.main.async { self.locked = false }
        }
    }

    private func applyExposure(_ dev: AVCaptureDevice, stops: Double) {
        guard let metered = meteredDuration, let iso = meteredISO, dev.isExposureModeSupported(.custom) else { return }
        let f = dev.activeFormat
        var seconds = CMTimeGetSeconds(metered) * pow(2.0, stops)
        let longest = min(CMTimeGetSeconds(f.maxExposureDuration), 1.0 / 30.0)
        seconds = min(max(seconds, CMTimeGetSeconds(f.minExposureDuration)), longest)
        let isoValue = min(max(iso, f.minISO), f.maxISO)
        do {
            try dev.lockForConfiguration()
            dev.setExposureModeCustom(duration: CMTime(seconds: seconds, preferredTimescale: 1_000_000), iso: isoValue, completionHandler: nil)
            dev.unlockForConfiguration()
        } catch {}
    }

    /// Record `seconds` of video to a temporary file.
    func record(seconds: Double, completion: @escaping (Result<URL, Error>) -> Void) {
        queue.async {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("treescan-\(Int(Date().timeIntervalSince1970)).mov")
            try? FileManager.default.removeItem(at: url)
            if let c = self.movieOutput.connection(with: .video) { Self.portrait(c) }
            self.finishRecording = completion
            self.movieOutput.startRecording(to: url, recordingDelegate: self)
            self.queue.asyncAfter(deadline: .now() + seconds) {
                if self.movieOutput.isRecording { self.movieOutput.stopRecording() }
            }
        }
    }

    func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL, from connections: [AVCaptureConnection], error: Error?) {
        let done = finishRecording
        finishRecording = nil
        // stopping on purpose still reports an "error" that says the recording finished fine
        if let err = error as NSError?, (err.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool) != true {
            DispatchQueue.main.async { done?(.failure(err)) }
        } else {
            DispatchQueue.main.async { done?(.success(outputFileURL)) }
        }
    }
}
