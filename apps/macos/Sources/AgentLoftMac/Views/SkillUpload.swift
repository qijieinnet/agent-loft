import Foundation
import LoftKit

enum SkillUpload {
    static func read(_ url: URL) async throws -> SettingValue {
        try readPackage(url)
    }

    private static func readPackage(_ url: URL) throws -> SettingValue {
        let attributes: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
        var remaining = 10 * 1024 * 1024
        func bytes(_ file: URL, _ value: URLResourceValues) throws -> SettingValue {
            guard value.isRegularFile == true, value.isSymbolicLink != true else { throw LoftAPIError.conflict("请选择常规文件") }
            guard (value.fileSize ?? 0) <= remaining else { throw LoftAPIError.conflict("上传不能超过 10 MB") }
            let data = try Data(contentsOf: file)
            remaining -= data.count
            guard remaining >= 0 else { throw LoftAPIError.conflict("上传不能超过 10 MB") }
            return .string(data.base64EncodedString())
        }
        let root = try url.resourceValues(forKeys: attributes)
        guard root.isSymbolicLink != true else { throw LoftAPIError.conflict("不能上传符号链接") }
        if root.isDirectory == true {
            var failure: Error?
            // macOS can report /var as /private/var in enumerated URLs. Use the same root for both.
            let directory = url.resolvingSymlinksInPath().standardizedFileURL
            guard let files = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: Array(attributes),
                options: [.skipsHiddenFiles], errorHandler: { _, error in failure = error; return false }) else {
                throw CocoaError(.fileReadUnknown)
            }
            var items: [SettingValue] = []
            let base = directory.pathComponents
            for case let file as URL in files {
                try Task.checkCancellation()
                let value = try file.resourceValues(forKeys: attributes)
                guard value.isSymbolicLink != true else { throw LoftAPIError.conflict("不能上传符号链接：\(file.lastPathComponent)") }
                if value.isDirectory == true { continue }
                let components = file.standardizedFileURL.pathComponents
                guard components.starts(with: base) else { throw LoftAPIError.conflict("文件不在所选技能目录内") }
                let relative = components.dropFirst(base.count).joined(separator: "/")
                guard items.count < 201 else { throw LoftAPIError.conflict("技能包文件过多，最多保留 200 个文件及变量声明") }
                items.append(.object(["path": .string(relative), "data": try bytes(file, value)]))
            }
            if let failure { throw failure }
            guard !items.isEmpty else { throw LoftAPIError.conflict("技能文件夹为空") }
            return .object(["files": .array(items)])
        }
        if ["zip", "skill"].contains(url.pathExtension.lowercased()) { return .object(["zip": try bytes(url, root)]) }
        guard url.pathExtension.lowercased() == "md" else { throw LoftAPIError.conflict("请选择技能文件夹、SKILL.md 或压缩包") }
        return .object(["files": .array([.object(["path": .string("SKILL.md"), "data": try bytes(url, root)])])])
    }
}
