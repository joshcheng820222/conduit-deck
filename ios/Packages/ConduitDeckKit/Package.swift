// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "ConduitDeckKit",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "ConduitDeckKit",
            targets: ["ConduitDeckKit"]
        ),
    ],
    targets: [
        .target(
            name: "ConduitDeckKit",
            path: "Sources/ConduitDeckKit"
        ),
        .testTarget(
            name: "ConduitDeckKitTests",
            dependencies: ["ConduitDeckKit"],
            path: "Tests/ConduitDeckKitTests"
        ),
    ]
)
