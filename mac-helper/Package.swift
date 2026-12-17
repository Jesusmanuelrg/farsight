// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "mac-helper",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "mac-helper", path: "Sources/mac-helper")
    ]
)
