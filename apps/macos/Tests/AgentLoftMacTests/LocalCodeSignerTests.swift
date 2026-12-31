import Foundation
import Testing
@testable import AgentLoftMac

@Test("LocalCodeSigner distinguishes ad-hoc cdhash requirements from certificate-backed signatures")
func localCodeSignerDetectsAdHocVsCertificate() {
    let adHocOutput = """
    Executable=/Applications/Agent Loft.app/Contents/MacOS/AgentLoftMac
    # designated => cdhash H"f0acb7f35a214cc1e903ac0d4bf1b29c63fac29b"
    """
    #expect(LocalCodeSigner.isAdHocRequirementOutput(adHocOutput) == true)

    let unsignedOutput = "code object is not signed at all"
    #expect(LocalCodeSigner.isAdHocRequirementOutput(unsignedOutput) == true)

    let selfSignedCertOutput = """
    Executable=/Applications/Agent Loft.app/Contents/MacOS/AgentLoftMac
    designated => identifier "com.qijieinnet.agentloft.macos" and certificate leaf = H"e8f18a1a3c98a2e8f27cb4e927ba40755a5d17a8"
    """
    #expect(LocalCodeSigner.isAdHocRequirementOutput(selfSignedCertOutput) == false)

    let developerIDOutput = """
    Executable=/Applications/Agent Loft.app/Contents/MacOS/AgentLoftMac
    designated => anchor apple generic and identifier "com.qijieinnet.agentloft.macos" and (certificate leaf[field.1.2.840.113635.100.6.1.9] /* exists */ or certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */)
    """
    #expect(LocalCodeSigner.isAdHocRequirementOutput(developerIDOutput) == false)
}

@Test("LocalCodeSigner parses codesigning identity SHA-1 even when untrusted")
func localCodeSignerParsesSHA1() {
    let output = """
      1) E8F18A1A3C98A2E8F27CB4E927BA40755A5D17A8 "Agent Loft Local Signer" (CSSMERR_TP_NOT_TRUSTED)
         1 matching identities found
    """
    #expect(
        LocalCodeSigner.parseIdentitySHA1(from: output, commonName: LocalCodeSigner.certificateCommonName)
            == "E8F18A1A3C98A2E8F27CB4E927BA40755A5D17A8"
    )
    #expect(
        LocalCodeSigner.parseIdentitySHA1(from: output, commonName: "Other Cert") == nil
    )
}

@Test("LocalCodeSigner signs ad-hoc app bundles with a stable local certificate and preserves existing cert signatures")
func localCodeSignerEndToEndStability() throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent("agent-loft-signer-test-\(UUID().uuidString)", isDirectory: true)
    try fm.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: root) }

    let signingDir = root.appendingPathComponent("signing", isDirectory: true)

    func makeAdHocApp(name: String, binarySource: String) throws -> URL {
        let app = root.appendingPathComponent(name, isDirectory: true)
        let macOSDir = app.appendingPathComponent("Contents/MacOS", isDirectory: true)
        try fm.createDirectory(at: macOSDir, withIntermediateDirectories: true)
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>com.qijieinnet.agentloft.macos.test</string>
        <key>CFBundleExecutable</key><string>DummyApp</string>
        <key>CFBundlePackageType</key><string>APPL</string>
        </dict></plist>
        """
        try plist.write(to: app.appendingPathComponent("Contents/Info.plist"), atomically: true, encoding: .utf8)
        let dstBin = macOSDir.appendingPathComponent("DummyApp")
        try fm.copyItem(at: URL(fileURLWithPath: binarySource), to: dstBin)
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        proc.arguments = ["--force", "--sign", "-", app.path]
        try proc.run()
        proc.waitUntilExit()
        #expect(proc.terminationStatus == 0)
        return app
    }

    let appV1 = try makeAdHocApp(name: "Agent Loft v1.app", binarySource: "/bin/echo")
    let appV2 = try makeAdHocApp(name: "Agent Loft v2.app", binarySource: "/bin/cat")

    #expect(LocalCodeSigner.isAdHocSigned(appURL: appV1) == true)
    #expect(LocalCodeSigner.isAdHocSigned(appURL: appV2) == true)

    let res1 = LocalCodeSigner.ensureStableSignatureIfNeeded(appURL: appV1, signingDirectory: signingDir)
    let res2 = LocalCodeSigner.ensureStableSignatureIfNeeded(appURL: appV2, signingDirectory: signingDir)

    guard case .signedWithLocalCertificate(let sha1V1) = res1,
          case .signedWithLocalCertificate(let sha1V2) = res2 else {
        Issue.record("Expected local certificate signing to succeed, got v1=\(res1), v2=\(res2)")
        return
    }
    #expect(sha1V1 == sha1V2)
    #expect(LocalCodeSigner.isAdHocSigned(appURL: appV1) == false)
    #expect(LocalCodeSigner.isAdHocSigned(appURL: appV2) == false)

    // Calling again on an already cert-signed bundle MUST preserve the existing certificate untouched
    let resAgain = LocalCodeSigner.ensureStableSignatureIfNeeded(appURL: appV2, signingDirectory: signingDir)
    #expect(resAgain == .keptExistingCertificate)
}
