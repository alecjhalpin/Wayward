// swift-tools-version:5.10
import Foundation
import PackageDescription

// Absolute path of this package, so linker flags work regardless of the build's cwd.
let packageRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().path

let package = Package(
    name: "KelpieDriver",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "KelpieDriver", targets: ["KelpieDriver"]),
        .executable(name: "kelpie-bridge", targets: ["kelpie-bridge"]),
    ],
    targets: [
        // Pure logic (Foundation only): combo parsing, floor rules, fingerprints,
        // glob + rename planning, URL policy, text matching. Unit-tested.
        .target(name: "KelpieLogic"),

        // Shared XPC protocols, identity constants and code-signing helpers.
        .target(name: "KelpieXPC"),

        // Everything the driver does: AX, input, capture, hotkeys, scripts, transports.
        .target(
            name: "KelpieDriverKit",
            dependencies: ["KelpieLogic", "KelpieXPC"],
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
            name: "KelpieDriver",
            dependencies: ["KelpieDriverKit"]
        ),

        .executableTarget(
            name: "kelpie-bridge",
            dependencies: ["KelpieXPC"],
            linkerSettings: [
                .linkedFramework("ServiceManagement"),
                // Embed an Info.plist so the bare CLI carries an identifier and version.
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "\(packageRoot)/Resources/kelpie-bridge-Info.plist",
                ]),
            ]
        ),

        .testTarget(
            name: "KelpieLogicTests",
            dependencies: ["KelpieLogic"]
        ),
    ],
    swiftLanguageVersions: [.v5]
)
