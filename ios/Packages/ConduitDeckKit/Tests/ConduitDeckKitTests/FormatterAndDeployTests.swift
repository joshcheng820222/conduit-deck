import XCTest
@testable import ConduitDeckKit

final class FormatterAndDeployTests: XCTestCase {
    func testFormatters() {
        XCTAssertEqual(ConduitFormatters.formatBytes(Int64(0)), "0 B")
        XCTAssertEqual(ConduitFormatters.formatBytes(Int64(1536)), "1.5 KB")
        XCTAssertEqual(ConduitFormatters.formatMbps(UInt64(125_000)), "1.00 Mbps")
        XCTAssertEqual(ConduitFormatters.formatMbps(UInt64(15_625_000)), "125.0 Mbps")
        let split = ConduitFormatters.splitRate(150_000_000)
        XCTAssertEqual(split.value, "1.20")
        XCTAssertEqual(split.unit, "Gbps")
        XCTAssertEqual(ConduitFormatters.formatUptime(nil), "—")
        XCTAssertEqual(ConduitFormatters.formatUptime(45), "45s")
        XCTAssertEqual(ConduitFormatters.formatUptime(3900), "1h 5m")
        XCTAssertEqual(ConduitFormatters.formatUptime(172_800 + 7200), "2d 2h")
        XCTAssertEqual(ConduitFormatters.countryFlagEmoji("hk"), "🇭🇰")
        XCTAssertEqual(ConduitFormatters.countryFlagEmoji("US"), "🇺🇸")
        XCTAssertTrue(ConduitFormatters.isNewerVersion(current: "v1.9.0", target: "1.10.1"))
        XCTAssertFalse(ConduitFormatters.isNewerVersion(current: "1.10.1", target: "1.10.1"))
    }

    func testDeploySnippets() {
        let direct = DeploySnippetBuilder.buildNodeDeploySnippet(
            token: "abc",
            role: .exit,
            ipStack: .dual,
            disableTerminal: true,
            origin: "https://relay.example.com/"
        )
        XCTAssertEqual(
            direct,
            #"curl -fsSL "https://relay.example.com/install.sh" | bash -s -- -u "https://relay.example.com" -t "abc" -s "conduit-deck-exit" --listen "0.0.0.0" --listen6 "::" --disable-terminal"#
        )

        let proxied = DeploySnippetBuilder.buildNodeDeploySnippet(
            token: "xyz",
            role: .entry,
            isPoIntranet: true,
            proxyProtocol: .socks5,
            proxyHost: "10.0.0.2",
            proxyPort: 1080,
            proxyUsername: "u",
            proxyPassword: "p'1",
            origin: "https://relay.example.com"
        )
        XCTAssertTrue(proxied.contains("export CONTROL_PROXY='socks5h://u:p'\\''1@10.0.0.2:1080'"))
        XCTAssertTrue(proxied.contains("--proxy \"$CONTROL_PROXY\""))

        let uninstall = DeploySnippetBuilder.buildNodeUninstallSnippet(role: .overseasDirect)
        XCTAssertTrue(uninstall.contains("conduit-deck-overseas-direct"))
    }
}
