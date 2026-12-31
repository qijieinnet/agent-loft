import Foundation
import PackagePlugin

@main
struct WebEngineIcons: BuildToolPlugin {
    func createBuildCommands(context: PluginContext, target: Target) throws -> [Command] {
        let web = context.package.directoryURL.deletingLastPathComponent().deletingLastPathComponent().appending(path: "web")
        let dom = web.appending(path: "lib/dom.js")
        let assets = try FileManager.default.contentsOfDirectory(at: web, includingPropertiesForKeys: nil)
            .filter { ["svg", "png"].contains($0.pathExtension) }.sorted { $0.path < $1.path }
        let output = context.pluginWorkDirectoryURL.appending(path: "WebEngineArt.swift")
        return [.buildCommand(displayName: "Embed Web engine icons", executable: try context.tool(named: "GenerateEngineIcons").url,
                              arguments: [dom.path, output.path], inputFiles: [dom] + assets, outputFiles: [output])]
    }
}
