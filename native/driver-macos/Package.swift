// swift-tools-version:5.10
// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation
import PackageDescription

// Absolute path of this package, so linker flags work regardless of the build's cwd.
let packageRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().path

let package = Package(
    name: "WaywardDriver",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "WaywardDriver", targets: ["WaywardDriver"]),
        .executable(name: "wayward-bridge", targets: ["wayward-bridge"]),
    ],
    targets: [
        // Pure logic (Foundation only): combo parsing, floor rules, fingerprints,
        // glob + rename planning, URL policy, text matching. Unit-tested.
        .target(name: "WaywardLogic"),

        // Shared XPC protocols, identity constants and code-signing helpers.
        .target(name: "WaywardXPC"),

        // Everything the driver does: AX, input, capture, hotkeys, scripts, transports.
        .target(
            name: "WaywardDriverKit",
            dependencies: ["WaywardLogic", "WaywardXPC"],
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("Carbon"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("IOKit"),
                .linkedFramework("ScreenCaptureKit"),
            ]
        ),

        .executableTarget(
            name: "WaywardDriver",
            dependencies: ["WaywardDriverKit"]
        ),

        .executableTarget(
            name: "wayward-bridge",
            dependencies: ["WaywardXPC"],
            linkerSettings: [
                .linkedFramework("ServiceManagement"),
                // Embed an Info.plist so the bare CLI carries an identifier and version.
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "\(packageRoot)/Resources/wayward-bridge-Info.plist",
                ]),
            ]
        ),

        .testTarget(
            name: "WaywardLogicTests",
            dependencies: ["WaywardLogic"]
        ),
    ],
    swiftLanguageVersions: [.v5]
)
