import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import VideoToolbox

/// Hardware-accelerated Annex-B H.264 decoder using Apple VideoToolbox (`VTDecompressionSession`).
/// Decodes zero-B-frame RFB encoding 50 payloads emitted by `macos-desktop.swift` into `CGImage`.
final class DesktopH264Decoder {
    private var formatDescription: CMVideoFormatDescription? = nil
    private var session: VTDecompressionSession? = nil
    private var lastSPS: Data? = nil
    private var lastPPS: Data? = nil
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    deinit {
        reset()
    }

    func reset() {
        if let session {
            VTDecompressionSessionInvalidate(session)
        }
        session = nil
        formatDescription = nil
        lastSPS = nil
        lastPPS = nil
    }

    /// Splits an Annex-B H.264 byte stream (3-byte `00 00 01` or 4-byte `00 00 00 01` start codes) into raw NAL units.
    static func extractNALUnits(from data: Data) -> [Data] {
        let bytes = [UInt8](data)
        let count = bytes.count
        guard count >= 4 else { return [] }

        var starts: [(offset: Int, codeLen: Int)] = []
        var i = 0
        while i + 2 < count {
            if bytes[i] == 0 && bytes[i + 1] == 0 {
                if bytes[i + 2] == 1 {
                    starts.append((i, 3))
                    i += 3
                    continue
                } else if i + 3 < count && bytes[i + 2] == 0 && bytes[i + 3] == 1 {
                    starts.append((i, 4))
                    i += 4
                    continue
                }
            }
            i += 1
        }

        var units: [Data] = []
        for idx in 0..<starts.count {
            let nalStart = starts[idx].offset + starts[idx].codeLen
            let nalEnd = idx + 1 < starts.count ? starts[idx + 1].offset : count
            if nalEnd > nalStart {
                units.append(Data(bytes[nalStart..<nalEnd]))
            }
        }
        return units
    }

    func decode(annexB: Data, resetAll: Bool) -> CGImage? {
        if resetAll {
            // Keep existing session only if parameter sets stay identical; otherwise rebuild cleanly
            lastSPS = nil
            lastPPS = nil
        }

        let nals = Self.extractNALUnits(from: annexB)
        guard !nals.isEmpty else { return nil }

        var sps: Data? = nil
        var pps: Data? = nil
        var sliceNALs: [Data] = []

        for nal in nals {
            guard let first = nal.first else { continue }
            let nalType = first & 0x1F
            switch nalType {
            case 7: sps = nal
            case 8: pps = nal
            case 1, 5: sliceNALs.append(nal)
            default: break
            }
        }

        if let sps, let pps, (sps != lastSPS || pps != lastPPS || session == nil) {
            guard configureSession(sps: sps, pps: pps) else { return nil }
            lastSPS = sps
            lastPPS = pps
        }

        guard let session, let formatDescription, !sliceNALs.isEmpty else { return nil }

        // Build AVCC length-prefixed buffer (4-byte big-endian length + NAL payload)
        var avcc = Data()
        for nal in sliceNALs {
            var bigLen = UInt32(nal.count).bigEndian
            withUnsafeBytes(of: &bigLen) { avcc.append(contentsOf: $0) }
            avcc.append(nal)
        }

        var blockBuffer: CMBlockBuffer?
        let avccCount = avcc.count
        let status1 = avcc.withUnsafeBytes { rawPtr -> OSStatus in
            guard let base = rawPtr.baseAddress else { return -1 }
            var buf: CMBlockBuffer?
            let s = CMBlockBufferCreateWithMemoryBlock(
                allocator: kCFAllocatorDefault,
                memoryBlock: nil,
                blockLength: avccCount,
                blockAllocator: kCFAllocatorDefault,
                customBlockSource: nil,
                offsetToData: 0,
                dataLength: avccCount,
                flags: 0,
                blockBufferOut: &buf
            )
            guard s == kCMBlockBufferNoErr, let created = buf else { return s }
            let r = CMBlockBufferReplaceDataBytes(with: base, blockBuffer: created, offsetIntoDestination: 0, dataLength: avccCount)
            blockBuffer = created
            return r
        }
        guard status1 == noErr, let blockBuffer else { return nil }

        var sampleBuffer: CMSampleBuffer?
        var sampleSize = avccCount
        let status2 = CMSampleBufferCreateReady(
            allocator: kCFAllocatorDefault,
            dataBuffer: blockBuffer,
            formatDescription: formatDescription,
            sampleCount: 1,
            sampleTimingEntryCount: 0,
            sampleTimingArray: nil,
            sampleSizeEntryCount: 1,
            sampleSizeArray: &sampleSize,
            sampleBufferOut: &sampleBuffer
        )
        guard status2 == noErr, let sampleBuffer else { return nil }

        final class FrameBox: @unchecked Sendable { var buffer: CVPixelBuffer? }
        let box = FrameBox()
        var infoFlags = VTDecodeInfoFlags()
        let decodeStatus = VTDecompressionSessionDecodeFrame(
            session,
            sampleBuffer: sampleBuffer,
            flags: [],
            infoFlagsOut: &infoFlags
        ) { status, _, imageBuffer, _, _ in
            if status == noErr, let pb = imageBuffer {
                box.buffer = pb
            }
        }
        guard decodeStatus == noErr, let pb = box.buffer else { return nil }

        let ciImage = CIImage(cvPixelBuffer: pb)
        return ciContext.createCGImage(ciImage, from: ciImage.extent)
    }

    private func configureSession(sps: Data, pps: Data) -> Bool {
        if let existing = session {
            VTDecompressionSessionInvalidate(existing)
            session = nil
        }
        formatDescription = nil

        var desc: CMVideoFormatDescription?
        let status: OSStatus = sps.withUnsafeBytes { spsRaw in
            pps.withUnsafeBytes { ppsRaw in
                guard let spsPtr = spsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self),
                      let ppsPtr = ppsRaw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                    return -1
                }
                let pointers: [UnsafePointer<UInt8>] = [spsPtr, ppsPtr]
                let sizes: [Int] = [sps.count, pps.count]
                return pointers.withUnsafeBufferPointer { ptrBuf in
                    sizes.withUnsafeBufferPointer { sizeBuf in
                        CMVideoFormatDescriptionCreateFromH264ParameterSets(
                            allocator: kCFAllocatorDefault,
                            parameterSetCount: 2,
                            parameterSetPointers: ptrBuf.baseAddress!,
                            parameterSetSizes: sizeBuf.baseAddress!,
                            nalUnitHeaderLength: 4,
                            formatDescriptionOut: &desc
                        )
                    }
                }
            }
        }
        guard status == noErr, let desc else { return false }

        let attrs: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey: Int(kCVPixelFormatType_32BGRA),
            kCVPixelBufferMetalCompatibilityKey: true,
        ]
        var newSession: VTDecompressionSession?
        let s2 = VTDecompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            formatDescription: desc,
            decoderSpecification: nil,
            imageBufferAttributes: attrs as CFDictionary,
            outputCallback: nil,
            decompressionSessionOut: &newSession
        )
        guard s2 == noErr, let newSession else { return false }
        VTSessionSetProperty(newSession, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)

        self.formatDescription = desc
        self.session = newSession
        return true
    }
}
