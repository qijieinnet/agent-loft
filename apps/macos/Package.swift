// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AgentLoftMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(
            name: "AgentLoftMac",
            targets: ["AgentLoftMac"]
        )
    ],
    dependencies: [
        .package(path: "../../packages/LoftKit")
    ],
    targets: [
        .executableTarget(
            name: "AgentLoftMac",
            dependencies: [
                .product(name: "LoftKit", package: "LoftKit")
            ]
        ),
        .testTarget(
            name: "AgentLoftMacTests",
            dependencies: [
                "AgentLoftMac",
                .product(name: "LoftKit", package: "LoftKit")
            ]
        )
    ]
)
