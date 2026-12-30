@preconcurrency import AVFoundation
import Foundation
import Observation

/// Pure native AVAudioEngine duplex 24kHz Int16 mono PCM voice call engine (zero WebAudio/Worklet).
@MainActor
@Observable
final class VoiceCallManager {
    var isActive: Bool = false
    var activeServerProfileId: String? = nil
    var activeConvKey: String? = nil
    var isMuted: Bool = false
    var liveTranscript: String = ""
    var statusText: String = ""

    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private let wireFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: true)!
    private let playbackFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!

    func start(
        serverProfileId: String,
        convKey: String,
        onCapturedPCM: @escaping @Sendable (Data) -> Void
    ) throws {
        stop()

        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: playbackFormat)

        let input = engine.inputNode
        let hwFormat = input.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0 else {
            throw NSError(domain: "VoiceCallManager", code: -1, userInfo: [NSLocalizedDescriptionKey: "未检测到可用麦克风输入"])
        }

        guard let converter = AVAudioConverter(from: hwFormat, to: wireFormat) else {
            throw NSError(domain: "VoiceCallManager", code: -2, userInfo: [NSLocalizedDescriptionKey: "无法初始化 24kHz 音频转换器"])
        }

        let targetFormat = wireFormat
        let isMutedBox = MuteBox()
        self.muteBox = isMutedBox

        input.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { buffer, _ in
            if isMutedBox.muted { return }
            let ratio = targetFormat.sampleRate / buffer.format.sampleRate
            let outCapacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 32
            guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else { return }

            var error: NSError?
            var consumed = false
            converter.convert(to: converted, error: &error) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }

            if error == nil, converted.frameLength > 0, let int16Ptr = converted.int16ChannelData?[0] {
                let byteCount = Int(converted.frameLength) * MemoryLayout<Int16>.size
                let data = Data(bytes: int16Ptr, count: byteCount)
                onCapturedPCM(data)
            }
        }

        engine.prepare()
        try engine.start()
        player.play()

        self.engine = engine
        self.playerNode = player
        self.activeServerProfileId = serverProfileId
        self.activeConvKey = convKey
        self.isActive = true
        self.isMuted = false
        self.liveTranscript = ""
        self.statusText = "语音通话中（24kHz 原生音频）"
    }

    private var muteBox: MuteBox?

    func toggleMute() {
        isMuted.toggle()
        muteBox?.muted = isMuted
    }

    func playIncomingPCM(_ pcm24kInt16: Data) {
        guard isActive, let playerNode, !pcm24kInt16.isEmpty else { return }
        let sampleCount = pcm24kInt16.count / MemoryLayout<Int16>.size
        guard sampleCount > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: playbackFormat, frameCapacity: AVAudioFrameCount(sampleCount)),
              let dst = buffer.floatChannelData?[0] else {
            return
        }
        buffer.frameLength = AVAudioFrameCount(sampleCount)
        pcm24kInt16.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                dst[i] = Float(samples[i]) / 32768.0
            }
        }
        playerNode.scheduleBuffer(buffer)
    }

    func appendTranscript(role: String?, delta: String, done: Bool) {
        if done {
            liveTranscript = delta
        } else {
            liveTranscript += delta
        }
    }

    func stop() {
        engine?.inputNode.removeTap(onBus: 0)
        playerNode?.stop()
        engine?.stop()
        engine = nil
        playerNode = nil
        muteBox = nil
        isActive = false
        activeServerProfileId = nil
        activeConvKey = nil
        statusText = ""
    }
}

private final class MuteBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _muted = false
    var muted: Bool {
        get { lock.withLock { _muted } }
        set { lock.withLock { _muted = newValue } }
    }
}
