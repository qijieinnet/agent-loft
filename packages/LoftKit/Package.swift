// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "LoftKit",
    platforms: [
        .macOS(.v14),
        .iOS(.v17)
    ],
    products: [
        .library(
            name: "LoftKit",
            targets: ["LoftKit"]
        )
    ],
    targets: [
        .target(
            name: "LoftKit",
            linkerSettings: [
                .linkedLibrary("sqlite3")
            ]
        ),
        .testTarget(
            name: "LoftKitTests",
            dependencies: ["LoftKit"]
        )
    ]
)
