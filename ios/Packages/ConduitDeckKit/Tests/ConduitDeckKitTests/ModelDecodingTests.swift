import XCTest
@testable import ConduitDeckKit

final class ModelDecodingTests: XCTestCase {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    func testLegacyOverviewDecodingDefaultsMissingFields() throws {
        let json = """
        {
          "total_nodes": 1,
          "online_nodes": 1,
          "entry_nodes": 1,
          "exit_nodes": 0,
          "total_rules": 1,
          "active_rules": 1,
          "ix_chain_rules": 0,
          "active_connections": 42,
          "total_upload_bytes": 1024,
          "total_download_bytes": 2048,
          "nodes": [
            {
              "id": 1,
              "name": "gz-entry-1",
              "role": "entry",
              "token": "tok-1"
            }
          ],
          "rules": [
            {
              "id": 10,
              "name": "hk-direct",
              "mode": "direct",
              "protocol": "tcp_udp",
              "entry_node_id": 1,
              "listen_port": 10001,
              "targets": [{"host": "1.1.1.1", "port": 443}]
            }
          ]
        }
        """.data(using: .utf8)!

        let overview = try decoder.decode(OverviewResponse.self, from: json)
        XCTAssertEqual(overview.totalNodes, 1)
        XCTAssertEqual(overview.nodes.count, 1)
        XCTAssertEqual(overview.nodes[0].role, .entry)
        XCTAssertEqual(overview.nodes[0].ipStack, .ipv4)
        XCTAssertEqual(overview.nodes[0].proxyProtocol, .none)
        XCTAssertEqual(overview.nodes[0].portRange, "10000-60000")
        XCTAssertTrue(overview.hopLatencies.isEmpty)
        XCTAssertEqual(overview.currentRevision, 0)

        let rule = overview.rules[0]
        XCTAssertEqual(rule.protocol, .tcpUdp)
        XCTAssertTrue(rule.enabled)
        XCTAssertEqual(rule.targets[0].displayAddress, "1.1.1.1:443")
        XCTAssertEqual(rule.effectiveEntryHops.count, 1)
        XCTAssertEqual(rule.effectiveEntryHops[0].port, 10001)
        XCTAssertTrue(rule.effectiveExitHops.isEmpty)
    }

    func testPatchFieldDistinguishesUnchangedNullAndValue() throws {
        var req = UpdateRuleRequest()
        req.name = "updated"
        req.exitOutboundIp = .clear
        req.entryOutboundIp = .value("10.0.0.1")
        // ixPort remains .unchanged

        let data = try encoder.encode(req)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["name"] as? String, "updated")
        XCTAssertEqual(obj["entry_outbound_ip"] as? String, "10.0.0.1")
        XCTAssertTrue(obj.keys.contains("exit_outbound_ip"))
        XCTAssertTrue(obj["exit_outbound_ip"] is NSNull)
        XCTAssertFalse(obj.keys.contains("ix_port"))

        var nodeReq = UpdateNodeRequest()
        nodeReq.trafficLimitBytes = .clear
        nodeReq.edgeRegion = .value(.sg)
        let nodeData = try encoder.encode(nodeReq)
        let nodeObj = try XCTUnwrap(JSONSerialization.jsonObject(with: nodeData) as? [String: Any])
        XCTAssertTrue(nodeObj.keys.contains("traffic_limit_bytes"))
        XCTAssertTrue(nodeObj["traffic_limit_bytes"] is NSNull)
        XCTAssertEqual(nodeObj["edge_region"] as? String, "sg")
        XCTAssertFalse(nodeObj.keys.contains("proxy_port"))
    }

    func testBatchRuleActionTaggedEncoding() throws {
        let req1 = BatchRuleOperationRequest(ruleIds: [1, 2], action: .enable)
        let obj1 = try XCTUnwrap(JSONSerialization.jsonObject(with: encoder.encode(req1)) as? [String: Any])
        XCTAssertEqual(obj1["rule_ids"] as? [Int], [1, 2])
        XCTAssertEqual((obj1["action"] as? [String: Any])?["op"] as? String, "enable")

        let req2 = BatchRuleOperationRequest(ruleIds: [3], action: .setGroup(.withLanding))
        let obj2 = try XCTUnwrap(JSONSerialization.jsonObject(with: encoder.encode(req2)) as? [String: Any])
        let action2 = try XCTUnwrap(obj2["action"] as? [String: Any])
        XCTAssertEqual(action2["op"] as? String, "set_group")
        XCTAssertEqual(action2["rule_group"] as? String, "with_landing")
    }

    func testForwardRuleMultiHopAndEdgeWafDecoding() throws {
        let ruleJSON = """
        {
          "id": 9,
          "name": "3hop-jp",
          "enabled": true,
          "mode": "ix_chain",
          "protocol": "tcp",
          "entry_node_id": 1,
          "listen_port": 20001,
          "exit_node_id": 2,
          "ix_port": 30001,
          "egress_node_id": 3,
          "egress_port": 40001,
          "egress_proxy_protocol": true,
          "targets": [{"host": "2001:db8::1", "port": 443}],
          "load_balance_strategy": "smart",
          "proxy_protocol_send": "v2",
          "ix_proxy_protocol": true,
          "upload_bytes": 100,
          "download_bytes": 200,
          "rule_group": "with_landing",
          "remark": "prod",
          "created_at": "2026-12-27T00:00:00Z"
        }
        """.data(using: .utf8)!

        let rule = try decoder.decode(ForwardRule.self, from: ruleJSON)
        XCTAssertEqual(rule.allNodeIds, [1, 2, 3])
        XCTAssertEqual(rule.effectiveExitHops.first?.port, 30001)
        XCTAssertEqual(rule.effectiveEgressStages.first?.proxyProtocol, true)
        XCTAssertEqual(rule.targets[0].displayAddress, "[2001:db8::1]:443")

        let edgeJSON = """
        {
          "regions": [],
          "sites": [
            {
              "id": 5,
              "name": "alma-relay",
              "enabled": true,
              "domains": ["alma-relay.josh-cheng.com"],
              "regions": ["sg", "jp"],
              "origin_url": "http://127.0.0.1:8787",
              "waf_config": {
                "enabled": true,
                "mode": "observe",
                "rate_limit_rps": 50
              }
            }
          ],
          "certs": [],
          "cf_dns_configured": true,
          "total_requests": 1200,
          "total_bytes_out": 524288
        }
        """.data(using: .utf8)!

        let edge = try decoder.decode(EdgeOverviewResponse.self, from: edgeJSON)
        XCTAssertTrue(edge.cfDnsConfigured)
        XCTAssertEqual(edge.sites[0].regions, [.sg, .jp])
        XCTAssertEqual(edge.sites[0].wafConfig.mode, .observe)
        XCTAssertEqual(edge.sites[0].wafConfig.rateLimitRps, 50)
        XCTAssertEqual(edge.sites[0].wafConfig.powDifficulty, 4)
    }

    func testDiagnosticsLookingGlassTelegramAndLandingDecoding() throws {
        let diagJSON = """
        {
          "rule_id": 7,
          "rule_name": "test",
          "mode": "ix_chain",
          "inbound": {"role": "entry", "hop_index": 0, "node_id": 1, "node_name": "gz", "ok": true, "results": []},
          "outbounds": [
            {"role": "exit", "hop_index": 1, "node_id": 2, "node_name": "hk", "ok": true, "results": [{"target": "1.1.1.1:443", "ok": true, "latency_ms": 18}]}
          ],
          "backend": {"sent": 1, "failed": 0, "received": 1}
        }
        """.data(using: .utf8)!
        let diag = try decoder.decode(RuleDiagResponse.self, from: diagJSON)
        XCTAssertTrue(diag.overallOK)
        XCTAssertEqual(diag.outbounds[0].results[0].latencyMs, 18)

        let lgJSON = """
        {
          "target": "1.1.1.1:443",
          "protocol": "tcp",
          "results": [{"node_id": 2, "node_name": "hk", "node_role": "exit", "ok": true, "latency_ms": 11}]
        }
        """.data(using: .utf8)!
        let lg = try decoder.decode(LookingGlassResponse.self, from: lgJSON)
        XCTAssertEqual(lg.results[0].nodeRole, .exit)

        let tgJSON = """
        {"enabled": true, "chat_id": "12345", "report_frequency": "interval_hours", "report_times": ["09:00", "21:00"]}
        """.data(using: .utf8)!
        let tg = try decoder.decode(TelegramSettingsView.self, from: tgJSON)
        XCTAssertEqual(tg.reportFrequency, .intervalHours)
        XCTAssertEqual(tg.reportTimes, ["09:00", "21:00"])

        let landingJSON = """
        {
          "node_id": 4,
          "online": true,
          "ws_connected": true,
          "supports_landing": true,
          "terminal_disabled": false,
          "protocols": [{"protocol": "snell", "installed": true, "running": true, "port": 6160, "transport": "tcp_udp", "snell_version": 6}]
        }
        """.data(using: .utf8)!
        let landing = try decoder.decode(LandingNodeStateResponse.self, from: landingJSON)
        XCTAssertEqual(landing.protocols[0].snellVersion, 6)
    }

    func testLiveTrafficAndMeshDecoding() throws {
        let liveJSON = """
        {
          "generated_at": 1700000000,
          "window_secs": 600,
          "total_upload_bps": 1000,
          "total_download_bps": 2500,
          "rule_rates": [{"rule_id": 1, "upload_bps": 1000, "download_bps": 2500}],
          "node_rates": [],
          "history": [{"ts": 1699999995, "upload_bps": 500, "download_bps": 1000}]
        }
        """.data(using: .utf8)!
        let live = try decoder.decode(LiveTrafficResponse.self, from: liveJSON)
        XCTAssertEqual(live.totalDownloadBps, 2500)
        XCTAssertTrue(live.nodeRuleRates.isEmpty)

        let meshJSON = """
        {
          "generated_at": 1700000000,
          "total_nodes": 2,
          "online_nodes": 2,
          "measured_nodes": 2,
          "total_ingress_bps": 100,
          "total_egress_bps": 100,
          "total_tcp_conns": 10,
          "total_udp_conns": 2,
          "mesh_links": [{"from_node_id": 1, "to_node_id": 2, "from_name": "a", "to_name": "b", "connections": 4, "tcp_conns": 3, "udp_conns": 1, "rx_bps": 10, "tx_bps": 20, "retrans_pct": 0.5, "congested": false}]
        }
        """.data(using: .utf8)!
        let mesh = try decoder.decode(LiveMeshSnapshotResponse.self, from: meshJSON)
        XCTAssertEqual(mesh.meshLinks.count, 1)
        XCTAssertTrue(mesh.inboundIsps.isEmpty)
    }
}
