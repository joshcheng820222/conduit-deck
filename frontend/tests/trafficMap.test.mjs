import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(srcRoot, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const [geo, trafficMap, country, landingShare] = await Promise.all([
  loadTsModule('utils/geo.ts'),
  loadTsModule('utils/trafficMap.ts'),
  loadTsModule('utils/country.ts'),
  loadTsModule('utils/landingShare.ts'),
]);

function makeNode(overrides = {}) {
  return {
    id: 1,
    name: 'Node-1',
    role: 'entry',
    ip_stack: 'ipv4',
    token: 'tok',
    public_ip: '198.51.100.1',
    private_ip: '',
    region: 'CN-GD',
    line_tag: '',
    port_range: '10000-20000',
    remark: '',
    is_po_intranet: false,
    proxy_protocol: '',
    proxy_host: '',
    proxy_port: null,
    proxy_username: '',
    proxy_password: '',
    disable_terminal: false,
    traffic_quota_cycle: 'unlimited',
    traffic_limit_bytes: null,
    traffic_count_mode: 'bidirectional',
    traffic_reset_day: 1,
    traffic_reset_month: 1,
    blocked_protocols: [],
    created_at: '2026-01-01T00:00:00Z',
    online: true,
    ws_connected: true,
    last_seen: '2026-01-01T00:00:00Z',
    node_version: '1.4.0',
    cpu_usage: 0,
    mem_usage: 0,
    active_connections: 0,
    uptime_secs: 100,
    interfaces: [],
    listener_errors: [],
    rule_count: 1,
    traffic_quota: {
      cycle: 'unlimited',
      count_mode: 'bidirectional',
      limit_bytes: null,
      used_bytes: 0,
      rx_bytes: 0,
      tx_bytes: 0,
      offset_bytes: 0,
      usage_pct: null,
      reset_day: 1,
      reset_month: 1,
      cycle_start: null,
      cycle_end: null,
      days_until_reset: null,
      source: 'node',
    },
    ...overrides,
  };
}

function makeRule(overrides = {}) {
  return {
    id: 1,
    name: 'Rule-1',
    enabled: true,
    mode: 'direct',
    protocol: 'tcp',
    entry_node_id: 1,
    listen_port: 10000,
    entry_outbound_ip: null,
    exit_node_id: null,
    ix_port: null,
    exit_outbound_ip: null,
    egress_node_id: null,
    egress_port: null,
    egress_outbound_ip: null,
    egress_proxy_protocol: false,
    entry_hops: undefined,
    exit_hops: undefined,
    ix_load_balance_strategy: 'first',
    egress_stages: undefined,
    targets: [{ host: '203.0.113.10', port: 443, enabled: true }],
    load_balance_strategy: 'first',
    proxy_protocol_send: 'off',
    ix_proxy_protocol: false,
    upload_bytes: 0,
    download_bytes: 0,
    rule_group: 'other',
    remark: '',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function buildGraphInputs({
  nodes,
  rules,
  ruleRates = [],
  nodeRates = [],
  nodeRuleRates = [],
  hasNodeRuleTelemetry = true,
}) {
  const nodeGeoMap = new Map(nodes.map((n) => [n.id, geo.resolveNodeGeo(n, {})]));
  const nodeRateMap = new Map(nodeRates.map((r) => [r.node_id, r]));
  const ruleRateMap = new Map(ruleRates.map((r) => [r.rule_id, r]));
  const nodeRuleRateMap = new Map(nodeRuleRates.map((r) => [`${r.node_id}:${r.rule_id}`, r]));
  return {
    nodes,
    rules,
    nodeGeoMap,
    nodeRateMap,
    ruleRateMap,
    nodeRuleRateMap,
    hasNodeRuleTelemetry,
    hopLatencies: [],
    hopIndex: new Map(),
  };
}

test('private, loopback, link-local, and reserved IPv4/IPv6 exclusion', () => {
  for (const host of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.5.1',
    '192.168.1.1',
    '169.254.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    'localhost',
    '::',
    '::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:192.168.1.1',
    'fe80::1%eth0',
    'fd00::1',
    'ff02::1',
  ]) {
    assert.equal(geo.isPrivateOrLoopbackHost(host), true, `expected private/loopback: ${host}`);
  }

  for (const host of [
    '12.131.157.204',
    '138.252.162.111',
    '2606:4700:4700::1111',
    '::ffff:1.1.1.1',
    'att.example.com',
  ]) {
    assert.equal(geo.isPrivateOrLoopbackHost(host), false, `expected public/non-private: ${host}`);
  }

  assert.equal(geo.isLoopbackOrLinkLocalHost('::ffff:127.0.0.1'), true);
  assert.equal(geo.isLoopbackOrLinkLocalHost('0:0:0:0:0:0:0:1'), true);
  assert.equal(geo.isLoopbackOrLinkLocalHost('fe80::1%eth0'), true);
  assert.equal(geo.isLoopbackOrLinkLocalHost('10.0.0.5'), false);
  assert.equal(geo.isLoopbackOrLinkLocalHost('100.64.0.5'), false);

  assert.equal(geo.resolveGeoFromText('::ffff:127.0.0.1'), null);
  assert.equal(geo.resolveGeoFromText('2606:4700:4700::1111'), null);
});

test('flag emoji fallback resolves country without overriding explicit geo names', () => {
  assert.equal(geo.resolveGeoFromText('🇺🇸 AT&T')?.countryCode, 'US');
  assert.equal(geo.resolveGeoFromText('🇺🇸 IT 专线')?.countryCode, 'US');
  assert.equal(geo.resolveGeoFromText('AT&T'), null);
  assert.equal(geo.resolveGeoFromText('AT-01')?.countryCode, 'AT');
  assert.equal(geo.resolveGeoFromText('🇯🇵 NTT')?.countryCode, 'JP');
  assert.equal(geo.resolveGeoFromText('🇸🇬 SPTel')?.countryCode, 'SG');
  assert.equal(geo.resolveGeoFromText('🇺🇸 香港专线')?.countryCode, 'HK');
});

test('synthesizes China Direct origin arc for overseas_direct node and single-hop direct rule', () => {
  const usNode = makeNode({
    id: 30,
    name: '[DMIT] Echo',
    role: 'overseas_direct',
    region: 'US',
    public_ip: '45.67.89.10',
  });
  const jpRule = makeRule({
    id: 37,
    name: '🇯🇵 SoftBank',
    entry_node_id: 30,
    targets: [{ host: '203.0.113.50', port: 48888, enabled: true }],
  });

  const graph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [usNode],
      rules: [jpRule],
      ruleRates: [{ rule_id: 37, upload_bps: 1000, download_bps: 2000 }],
      nodeRuleRates: [{ node_id: 30, rule_id: 37, upload_bps: 1000, download_bps: 2000 }],
      hasNodeRuleTelemetry: true,
    }),
  );

  const originEp = graph.endpoints.find((ep) => ep.key === trafficMap.CN_DIRECT_ORIGIN.key);
  assert.ok(originEp, 'expected CN Direct synthetic endpoint');
  assert.equal(originEp.totalBps, 3000);

  const inboundArc = graph.arcs.find((a) => a.key === 'origin:cn-direct->node:30');
  assert.ok(inboundArc, 'expected origin:cn-direct->node:30 arc');
  assert.equal(inboundArc.totalBps, 3000);

  const outboundArc = graph.arcs.find(
    (a) => a.fromKey === 'node:30' && a.toKey === 'target:country-jp',
  );
  assert.ok(outboundArc, 'expected node:30->target:country-jp arc');
  assert.equal(outboundArc.totalBps, 3000);
});

test('managed IP matching resolves unique managed node and ignores IPv6 loopback interfaces', () => {
  const twNode = makeNode({
    id: 2,
    name: 'TW Entry',
    region: 'TW',
    public_ip: '203.0.113.2',
    private_ip: '0:0:0:0:0:0:0:1',
    interfaces: [{ name: 'lo6', ipv4: '::ffff:127.0.0.1' }],
  });
  const hkNode = makeNode({
    id: 17,
    name: '[V5] CNIX HK',
    role: 'exit',
    region: 'HK',
    public_ip: '138.252.162.111',
  });
  const toManagedRule = makeRule({
    id: 17,
    name: 'To HK Managed',
    entry_node_id: 2,
    targets: [{ host: '138.252.162.111', port: 443, enabled: true }],
  });
  const toLoopbackRule = makeRule({
    id: 18,
    name: '🇺🇸 Fake Loopback Name',
    entry_node_id: 2,
    targets: [{ host: '[::ffff:127.0.0.1]', port: 80, enabled: true }],
  });

  const graph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [twNode, hkNode],
      rules: [toManagedRule, toLoopbackRule],
      ruleRates: [
        { rule_id: 17, upload_bps: 400, download_bps: 600 },
        { rule_id: 18, upload_bps: 100, download_bps: 100 },
      ],
      hasNodeRuleTelemetry: true,
    }),
  );

  const managedArc = graph.arcs.find((a) => a.key === 'node:2->node:17');
  assert.ok(managedArc, 'expected node:2->node:17 managed IP arc');
  assert.equal(managedArc.totalBps, 1000);
  assert.equal(
    graph.endpoints.some((ep) => ep.kind === 'target'),
    false,
    'IPv6 loopback target should not produce a synthetic US target from rule name',
  );
});

test('multi-hop stage distinguishes empty node_rule_rates from legacy telemetry and stays consistent', () => {
  const entry = makeNode({ id: 1, name: 'SZ Entry', role: 'entry', region: '深圳' });
  const exit1 = makeNode({
    id: 2,
    name: 'HK Exit 1',
    role: 'exit',
    region: 'HK',
    public_ip: '198.51.100.2',
  });
  const exit2 = makeNode({
    id: 3,
    name: 'SG Exit 2',
    role: 'exit',
    region: 'SG',
    public_ip: '198.51.100.3',
  });

  const failoverChainRule = makeRule({
    id: 31,
    name: 'IX Failover',
    mode: 'ix_chain',
    entry_node_id: 1,
    exit_hops: [
      { node_id: 2, port: 20001, outbound_ip: null, enabled: true },
      { node_id: 3, port: 20002, outbound_ip: null, enabled: true },
    ],
    ix_load_balance_strategy: 'failover',
    targets: [{ host: '203.0.113.99', port: 443, enabled: true }],
  });

  const nodeById = new Map([entry, exit1, exit2].map((n) => [n.id, n]));

  // 1) Available telemetry array that is empty => never guess exit1 as active!
  const emptyTelemetryInputs = buildGraphInputs({
    nodes: [entry, exit1, exit2],
    rules: [failoverChainRule],
    ruleRates: [{ rule_id: 31, upload_bps: 1000, download_bps: 2000 }],
    nodeRuleRates: [],
    hasNodeRuleTelemetry: true,
  });
  const emptyGraph = trafficMap.buildTrafficMapGraph(emptyTelemetryInputs);
  assert.equal(emptyGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
  assert.equal(emptyGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 0);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: failoverChainRule,
      nodeId: 2,
      nodeById,
      ruleRate: emptyTelemetryInputs.ruleRateMap.get(31),
      nodeRuleRateMap: emptyTelemetryInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
    }),
    0,
  );
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: failoverChainRule,
      nodeId: 3,
      nodeById,
      ruleRate: emptyTelemetryInputs.ruleRateMap.get(31),
      nodeRuleRateMap: emptyTelemetryInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
    }),
    0,
  );

  // 2) Measured per-node telemetry attributes full rate solely to active standby exit2
  const measuredInputs = buildGraphInputs({
    nodes: [entry, exit1, exit2],
    rules: [failoverChainRule],
    ruleRates: [{ rule_id: 31, upload_bps: 1000, download_bps: 2000 }],
    nodeRuleRates: [
      { node_id: 1, rule_id: 31, upload_bps: 1000, download_bps: 2000 },
      { node_id: 3, rule_id: 31, upload_bps: 1000, download_bps: 2000 },
    ],
    hasNodeRuleTelemetry: true,
  });
  const measuredGraph = trafficMap.buildTrafficMapGraph(measuredInputs);
  assert.equal(measuredGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
  assert.equal(measuredGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 3000);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: failoverChainRule,
      nodeId: 2,
      nodeById,
      ruleRate: measuredInputs.ruleRateMap.get(31),
      nodeRuleRateMap: measuredInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
    }),
    0,
  );
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: failoverChainRule,
      nodeId: 3,
      nodeById,
      ruleRate: measuredInputs.ruleRateMap.get(31),
      nodeRuleRateMap: measuredInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
    }),
    3000,
  );

  // 3) Legacy missing telemetry: only attributes failover rate when a single node is online
  const exit1Offline = { ...exit1, online: false };
  const legacySingleOnlineInputs = buildGraphInputs({
    nodes: [entry, exit1Offline, exit2],
    rules: [failoverChainRule],
    ruleRates: [{ rule_id: 31, upload_bps: 1000, download_bps: 2000 }],
    hasNodeRuleTelemetry: false,
  });
  const legacyNodeById = new Map([entry, exit1Offline, exit2].map((n) => [n.id, n]));
  const legacyGraph = trafficMap.buildTrafficMapGraph(legacySingleOnlineInputs);
  assert.equal(legacyGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
  assert.equal(legacyGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 3000);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: failoverChainRule,
      nodeId: 3,
      nodeById: legacyNodeById,
      ruleRate: legacySingleOnlineInputs.ruleRateMap.get(31),
      nodeRuleRateMap: legacySingleOnlineInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: false,
    }),
    3000,
  );

  // Legacy missing telemetry with multiple online failover exits stays unconfirmed (0) in both views
  const legacyMultiOnlineInputs = buildGraphInputs({
    nodes: [entry, exit1, exit2],
    rules: [failoverChainRule],
    ruleRates: [{ rule_id: 31, upload_bps: 1000, download_bps: 2000 }],
    hasNodeRuleTelemetry: false,
  });
  const legacyMultiGraph = trafficMap.buildTrafficMapGraph(legacyMultiOnlineInputs);
  assert.equal(legacyMultiGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
  assert.equal(legacyMultiGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 0);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: failoverChainRule,
      nodeId: 2,
      nodeById,
      ruleRate: legacyMultiOnlineInputs.ruleRateMap.get(31),
      nodeRuleRateMap: legacyMultiOnlineInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: false,
    }),
    0,
  );

  // Legacy missing telemetry with round_robin splits evenly across online exits in both views
  const rrChainRule = { ...failoverChainRule, id: 32, ix_load_balance_strategy: 'round_robin' };
  const legacyRrInputs = buildGraphInputs({
    nodes: [entry, exit1, exit2],
    rules: [rrChainRule],
    ruleRates: [{ rule_id: 32, upload_bps: 1000, download_bps: 2000 }],
    hasNodeRuleTelemetry: false,
  });
  const legacyRrGraph = trafficMap.buildTrafficMapGraph(legacyRrInputs);
  assert.equal(legacyRrGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 1500);
  assert.equal(legacyRrGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 1500);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: rrChainRule,
      nodeId: 2,
      nodeById,
      ruleRate: legacyRrInputs.ruleRateMap.get(32),
      nodeRuleRateMap: legacyRrInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: false,
    }),
    1500,
  );
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: rrChainRule,
      nodeId: 3,
      nodeById,
      ruleRate: legacyRrInputs.ruleRateMap.get(32),
      nodeRuleRateMap: legacyRrInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: false,
    }),
    1500,
  );
});

test('outbound target attribution honors strategy and prevents unmapped primary leakage', () => {
  const cnNode = makeNode({ id: 1, name: 'SZ', region: '深圳', public_ip: '198.51.100.1' });
  const jpNode = makeNode({ id: 2, name: 'JP', region: 'JP', public_ip: '198.51.100.2' });
  const sgNode = makeNode({ id: 3, name: 'SG', region: 'SG', public_ip: '198.51.100.3' });

  // first: all rate on primary target[0], 0 on idle target[1]
  const firstRule = makeRule({
    id: 10,
    name: 'First Multi',
    load_balance_strategy: 'first',
    targets: [
      { host: '198.51.100.2', port: 443, enabled: true },
      { host: '198.51.100.3', port: 443, enabled: true },
    ],
  });
  const firstGraph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [cnNode, jpNode, sgNode],
      rules: [firstRule],
      ruleRates: [{ rule_id: 10, upload_bps: 100, download_bps: 200 }],
    }),
  );
  assert.equal(firstGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 300);
  assert.equal(firstGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 0);

  // first with unresolvable/private primary target[0]: standby target[1] MUST stay at 0
  const unmappedPrimaryRule = makeRule({
    id: 11,
    name: 'First Unmapped Primary',
    load_balance_strategy: 'first',
    targets: [
      { host: '192.168.50.1', port: 443, enabled: true },
      { host: '198.51.100.3', port: 443, enabled: true },
    ],
  });
  const unmappedGraph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [cnNode, sgNode],
      rules: [unmappedPrimaryRule],
      ruleRates: [{ rule_id: 11, upload_bps: 100, download_bps: 200 }],
    }),
  );
  assert.equal(unmappedGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 0);

  // failover & smart with two active targets do not fabricate confirmed traffic
  for (const strategy of ['failover', 'smart']) {
    const rule = makeRule({
      id: 12,
      name: `Rule-${strategy}`,
      load_balance_strategy: strategy,
      targets: [
        { host: '198.51.100.2', port: 443, enabled: true },
        { host: '198.51.100.3', port: 443, enabled: true },
      ],
    });
    const graph = trafficMap.buildTrafficMapGraph(
      buildGraphInputs({
        nodes: [cnNode, jpNode, sgNode],
        rules: [rule],
        ruleRates: [{ rule_id: 12, upload_bps: 100, download_bps: 200 }],
      }),
    );
    assert.equal(graph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
    assert.equal(graph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 0);
  }

  // failover with offline primary managed node directs confirmed flow to the sole online standby
  const jpOffline = { ...jpNode, online: false };
  const failoverSoleOnlineRule = makeRule({
    id: 14,
    name: 'Failover Sole Online',
    load_balance_strategy: 'failover',
    targets: [
      { host: '198.51.100.2', port: 443, enabled: true },
      { host: '198.51.100.3', port: 443, enabled: true },
    ],
  });
  const failoverSoleGraph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [cnNode, jpOffline, sgNode],
      rules: [failoverSoleOnlineRule],
      ruleRates: [{ rule_id: 14, upload_bps: 100, download_bps: 200 }],
    }),
  );
  assert.equal(failoverSoleGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
  assert.equal(failoverSoleGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 300);

  // round_robin splits across active targets
  const rrRule = makeRule({
    id: 13,
    name: 'Round Robin',
    load_balance_strategy: 'round_robin',
    targets: [
      { host: '198.51.100.2', port: 443, enabled: true },
      { host: '198.51.100.3', port: 443, enabled: true },
    ],
  });
  const rrGraph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [cnNode, jpNode, sgNode],
      rules: [rrRule],
      ruleRates: [{ rule_id: 13, upload_bps: 100, download_bps: 200 }],
    }),
  );
  assert.equal(rrGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 150);
  assert.equal(rrGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 150);
});

test('multi-node stage transitions separate upload/download directions and conserve integer totals', () => {
  const entry1 = makeNode({ id: 1, name: 'SZ Entry 1', role: 'entry', region: '深圳' });
  const entry2 = makeNode({ id: 2, name: 'GZ Entry 2', role: 'entry', region: '广州' });
  const exit3 = makeNode({
    id: 3,
    name: 'HK Exit 3',
    role: 'exit',
    region: 'HK',
    public_ip: '198.51.100.3',
  });
  const exit4 = makeNode({
    id: 4,
    name: 'SG Exit 4',
    role: 'exit',
    region: 'SG',
    public_ip: '198.51.100.4',
  });

  const multi2x2Rule = makeRule({
    id: 40,
    name: '2x2 Directional',
    mode: 'ix_chain',
    entry_node_id: 1,
    entry_hops: [
      { node_id: 1, port: 10001, outbound_ip: null, enabled: true },
      { node_id: 2, port: 10002, outbound_ip: null, enabled: true },
    ],
    exit_hops: [
      { node_id: 3, port: 20001, outbound_ip: null, enabled: true },
      { node_id: 4, port: 20002, outbound_ip: null, enabled: true },
    ],
    ix_load_balance_strategy: 'round_robin',
    targets: [{ host: '203.0.113.88', port: 443, enabled: true }],
  });

  const inputs = buildGraphInputs({
    nodes: [entry1, entry2, exit3, exit4],
    rules: [multi2x2Rule],
    ruleRates: [{ rule_id: 40, upload_bps: 101, download_bps: 101 }],
    nodeRuleRates: [
      { node_id: 1, rule_id: 40, upload_bps: 101, download_bps: 0 },
      { node_id: 2, rule_id: 40, upload_bps: 0, download_bps: 101 },
      { node_id: 3, rule_id: 40, upload_bps: 101, download_bps: 0 },
      { node_id: 4, rule_id: 40, upload_bps: 0, download_bps: 101 },
    ],
    hasNodeRuleTelemetry: true,
  });

  const graph = trafficMap.buildTrafficMapGraph(inputs);
  const arc13 = graph.arcs.find((a) => a.key === 'node:1->node:3');
  const arc14 = graph.arcs.find((a) => a.key === 'node:1->node:4');
  const arc23 = graph.arcs.find((a) => a.key === 'node:2->node:3');
  const arc24 = graph.arcs.find((a) => a.key === 'node:2->node:4');

  assert.deepEqual(
    { up: arc13?.uploadBps, down: arc13?.downloadBps, total: arc13?.totalBps },
    { up: 101, down: 0, total: 101 },
  );
  assert.equal(arc14?.totalBps, 0);
  assert.equal(arc23?.totalBps, 0);
  assert.deepEqual(
    { up: arc24?.uploadBps, down: arc24?.downloadBps, total: arc24?.totalBps },
    { up: 0, down: 101, total: 101 },
  );

  const stageSum =
    (arc13?.totalBps ?? 0) + (arc14?.totalBps ?? 0) + (arc23?.totalBps ?? 0) + (arc24?.totalBps ?? 0);
  assert.equal(stageSum, 202);

  const nodeById = new Map([entry1, entry2, exit3, exit4].map((n) => [n.id, n]));
  for (const id of [1, 2, 3, 4]) {
    assert.equal(
      trafficMap.resolveSelectedNodeRuleBps({
        rule: multi2x2Rule,
        nodeId: id,
        nodeById,
        ruleRate: inputs.ruleRateMap.get(40),
        nodeRuleRateMap: inputs.nodeRuleRateMap,
        hasNodeRuleTelemetry: true,
      }),
      101,
    );
  }

  // Symmetric odd integers [101, 101] -> [101, 101] preserve exact row/column/aggregate totals
  const oddMatrix = trafficMap.allocateStageTransitionRates(
    [
      { upload_bps: 101, download_bps: 0 },
      { upload_bps: 101, download_bps: 0 },
    ],
    [
      { upload_bps: 101, download_bps: 0 },
      { upload_bps: 101, download_bps: 0 },
    ],
  );
  assert.equal(oddMatrix[0][0].upload_bps + oddMatrix[0][1].upload_bps, 101);
  assert.equal(oddMatrix[1][0].upload_bps + oddMatrix[1][1].upload_bps, 101);
  assert.equal(oddMatrix[0][0].upload_bps + oddMatrix[1][0].upload_bps, 101);
  assert.equal(oddMatrix[0][1].upload_bps + oddMatrix[1][1].upload_bps, 101);
});

test('asynchronous entry omission or zero rule_rate does not suppress valid exit measurements', () => {
  const entry = makeNode({ id: 1, name: 'SZ Entry', role: 'entry', region: '深圳' });
  const exit2 = makeNode({
    id: 2,
    name: 'HK Exit 2',
    role: 'exit',
    region: 'HK',
    public_ip: '198.51.100.2',
  });
  const exit3 = makeNode({
    id: 3,
    name: 'SG Exit 3',
    role: 'exit',
    region: 'SG',
    public_ip: '198.51.100.3',
  });

  const multiExitRule = makeRule({
    id: 50,
    name: '🇯🇵 Async Multi Exit',
    mode: 'ix_chain',
    entry_node_id: 1,
    exit_hops: [
      { node_id: 2, port: 20001, outbound_ip: null, enabled: true },
      { node_id: 3, port: 20002, outbound_ip: null, enabled: true },
    ],
    ix_load_balance_strategy: 'failover',
    targets: [{ host: '203.0.113.77', port: 443, enabled: true }],
  });

  const nodeById = new Map([entry, exit2, exit3].map((n) => [n.id, n]));

  for (const ruleRates of [[], [{ rule_id: 50, upload_bps: 0, download_bps: 0 }]]) {
    const inputs = buildGraphInputs({
      nodes: [entry, exit2, exit3],
      rules: [multiExitRule],
      ruleRates,
      nodeRuleRates: [{ node_id: 3, rule_id: 50, upload_bps: 101, download_bps: 0 }],
      hasNodeRuleTelemetry: true,
    });
    const graph = trafficMap.buildTrafficMapGraph(inputs);
    assert.equal(graph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 0);
    assert.deepEqual(
      {
        up: graph.arcs.find((a) => a.key === 'node:1->node:3')?.uploadBps,
        down: graph.arcs.find((a) => a.key === 'node:1->node:3')?.downloadBps,
        total: graph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps,
      },
      { up: 101, down: 0, total: 101 },
    );
    assert.equal(
      graph.arcs.find((a) => a.key === 'node:3->target:country-jp')?.totalBps,
      101,
    );
    assert.equal(
      trafficMap.resolveSelectedNodeRuleBps({
        rule: multiExitRule,
        nodeId: 3,
        nodeById,
        ruleRate: inputs.ruleRateMap.get(50),
        nodeRuleRateMap: inputs.nodeRuleRateMap,
        hasNodeRuleTelemetry: true,
      }),
      101,
    );
    assert.equal(
      trafficMap.resolveSelectedNodeRuleBps({
        rule: multiExitRule,
        nodeId: 2,
        nodeById,
        ruleRate: inputs.ruleRateMap.get(50),
        nodeRuleRateMap: inputs.nodeRuleRateMap,
        hasNodeRuleTelemetry: true,
      }),
      0,
    );
  }

  // Single-node exit stage with absent entry rule_rate preserves exit measurement
  const singleExitRule = makeRule({
    id: 51,
    name: 'Async Single Exit',
    mode: 'ix_chain',
    entry_node_id: 1,
    exit_node_id: 2,
    ix_port: 20001,
    exit_hops: [{ node_id: 2, port: 20001, outbound_ip: null, enabled: true }],
    targets: [{ host: '203.0.113.78', port: 443, enabled: true }],
  });
  const singleInputs = buildGraphInputs({
    nodes: [entry, exit2],
    rules: [singleExitRule],
    ruleRates: [],
    nodeRuleRates: [{ node_id: 2, rule_id: 51, upload_bps: 101, download_bps: 0 }],
    hasNodeRuleTelemetry: true,
  });
  const singleGraph = trafficMap.buildTrafficMapGraph(singleInputs);
  assert.equal(singleGraph.arcs.find((a) => a.key === 'node:1->node:2')?.totalBps, 101);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: singleExitRule,
      nodeId: 2,
      nodeById,
      ruleRate: undefined,
      nodeRuleRateMap: singleInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
    }),
    101,
  );

  // Disabled rule still ignores stale node_rule_rates
  const disabledRule = { ...multiExitRule, enabled: false };
  const disabledInputs = buildGraphInputs({
    nodes: [entry, exit2, exit3],
    rules: [disabledRule],
    ruleRates: [{ rule_id: 50, upload_bps: 101, download_bps: 0 }],
    nodeRuleRates: [{ node_id: 3, rule_id: 50, upload_bps: 101, download_bps: 0 }],
    hasNodeRuleTelemetry: true,
  });
  const disabledGraph = trafficMap.buildTrafficMapGraph(disabledInputs);
  assert.equal(disabledGraph.arcs.find((a) => a.key === 'node:1->node:3')?.totalBps, 0);
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: disabledRule,
      nodeId: 3,
      nodeById,
      ruleRate: disabledInputs.ruleRateMap.get(50),
      nodeRuleRateMap: disabledInputs.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
    }),
    0,
  );
});

test('resolveNodeGeo falls back to explicit node.country when region is empty', () => {
  const deLanding = makeNode({
    id: 91,
    name: 'Server-Alpha',
    role: 'landing',
    region: '',
    country: 'DE',
  });
  const resolved = geo.resolveNodeGeo(deLanding, {});
  assert.ok(resolved);
  assert.equal(resolved.countryCode, 'DE');
  assert.equal(resolved.source, 'country');
});

test('traffic map attributes domain target arcs to managed landing_node_id', () => {
  const entry = makeNode({
    id: 1,
    name: 'SZ-Entry',
    role: 'entry',
    country: 'CN',
    region: 'CN-GD',
    public_ip: '203.0.113.10',
  });
  const landing = makeNode({
    id: 2,
    name: 'JP-Landing',
    role: 'landing',
    country: 'JP',
    region: 'JP',
    public_ip: '198.51.100.20',
  });
  const rule = makeRule({
    id: 99,
    name: 'JP-With-Landing',
    entry_node_id: 1,
    rule_group: 'with_landing',
    targets: [
      {
        host: 'jp-landing.example.net',
        port: 18443,
        enabled: true,
        landing_node_id: 2,
        landing_protocol: 'snell',
      },
    ],
  });

  const graph = trafficMap.buildTrafficMapGraph(
    buildGraphInputs({
      nodes: [entry, landing],
      rules: [rule],
      ruleRates: [{ rule_id: 99, upload_bps: 4000, download_bps: 6000 }],
      nodeRuleRates: [{ node_id: 1, rule_id: 99, upload_bps: 4000, download_bps: 6000 }],
      hasNodeRuleTelemetry: true,
    }),
  );

  const arc = graph.arcs.find((a) => a.key === 'node:1->node:2');
  assert.ok(arc, 'expected node:1->node:2 arc via landing_node_id');
  assert.equal(arc.totalBps, 10000);
});

test('country defaults apply CN only to entry and landingShare rewrites endpoint for Entry rule', () => {
  assert.equal(country.defaultCountryForRole('entry'), 'CN');
  for (const role of ['exit', 'relay', 'egress', 'landing', 'overseas_direct']) {
    assert.equal(country.defaultCountryForRole(role), '');
  }
  assert.deepEqual(
    country.PRIMARY_COUNTRY_PRESETS.map((c) => c.code),
    ['CN', 'HK', 'JP', 'SG', 'US', 'DE'],
  );

  const entryNode = makeNode({ id: 1, role: 'entry', country: 'CN', name: 'SZ-Entry' });
  const exitNode = makeNode({ id: 2, role: 'exit', country: 'HK', name: 'HK-IX' });
  const landingNode = makeNode({ id: 3, role: 'landing', country: 'JP', name: 'JP-Landing' });
  const nodeMap = new Map([
    [1, entryNode],
    [2, exitNode],
    [3, landingNode],
  ]);
  const rule = makeRule({
    id: 77,
    mode: 'ix_chain',
    entry_node_id: 1,
    exit_node_id: 2,
    targets: [
      {
        host: '198.51.100.3',
        port: 8388,
        enabled: true,
        landing_node_id: 3,
        landing_protocol: 'ss',
      },
    ],
  });
  assert.equal(country.resolveRuleDestinationCountry(rule, nodeMap), 'JP');

  const ssConfigs = landingShare.buildLandingClientConfigs(
    {
      protocol: 'ss',
      installed: true,
      running: true,
      port: 8388,
      transport: 'tcp_udp',
      detail: '',
      ss_cipher: '2022-blake3-aes-128-gcm',
      ss_tfo: true,
      password: 'secret-password',
    },
    { serverHost: '203.0.113.88', serverPort: 20443, tag: 'JP-SS' },
  );
  assert.ok(ssConfigs.uri?.includes('@203.0.113.88:20443#JP-SS'));
  assert.ok(ssConfigs.surge?.includes('ss, 203.0.113.88, 20443'));

  const wgConfigs = landingShare.buildLandingClientConfigs(
    {
      protocol: 'wg',
      installed: true,
      running: true,
      port: 51820,
      transport: 'udp',
      detail: '',
      wg_peers: [
        {
          name: 'client1',
          ipv4: '10.66.66.2/32',
          ipv6: 'fd66:66::2/128',
          public_key: 'pub',
          private_key: 'priv',
          preshared_key: 'psk',
          client_conf: '[Interface]\nPrivateKey = priv\n[Peer]\nPublicKey = spub\nEndpoint = 198.51.100.3:51820\n',
        },
      ],
    },
    { serverHost: '203.0.113.88', serverPort: 21820, tag: 'JP-WG' },
  );
  assert.ok(wgConfigs.wgPeers?.[0]?.conf.includes('Endpoint = 203.0.113.88:21820'));
  assert.equal(country.countryTextFlag('TW'), '🇼🇸');
  assert.equal(country.countryTextFlag('🇹🇼'), '🇼🇸');
  assert.equal(country.countryTextFlag('JP'), '🇯🇵');
  assert.equal(country.formatCountryBadge('TW'), '🇼🇸 台湾');
  assert.equal(country.normalizeCountryCode('🇹🇼'), 'TW');
});

test('resolveSelectedNodeRuleBps and buildTrafficMapGraph handle landing node live rates and fallback', () => {
  const entry = makeNode({
    id: 1,
    name: 'SZ-Entry',
    role: 'entry',
    country: 'CN',
    region: 'CN-GD',
    public_ip: '203.0.113.10',
  });
  const landingById = makeNode({
    id: 2,
    name: 'SoftBank-Landing',
    role: 'landing',
    country: 'JP',
    region: 'JP',
    public_ip: '198.51.100.20',
  });
  const landingByIp = makeNode({
    id: 3,
    name: 'IIJ-Landing',
    role: 'landing',
    country: 'JP',
    region: 'JP',
    public_ip: '198.51.100.30',
  });
  const nodeById = new Map([entry, landingById, landingByIp].map((n) => [n.id, n]));
  const ipToNodeId = trafficMap.buildUniqueNodeIpIndex([entry, landingById, landingByIp]);

  const ruleById = makeRule({
    id: 101,
    name: 'JP-SB',
    entry_node_id: 1,
    targets: [
      {
        host: 'jp-sb.example.net',
        port: 8388,
        enabled: true,
        landing_node_id: 2,
        landing_protocol: 'ss',
      },
    ],
  });
  const ruleByIp = makeRule({
    id: 102,
    name: 'JP-IIJ',
    entry_node_id: 1,
    targets: [
      {
        host: '198.51.100.30',
        port: 18443,
        enabled: true,
        landing_node_id: null,
        landing_protocol: null,
      },
    ],
  });

  const inputsWithNodeRates = buildGraphInputs({
    nodes: [entry, landingById, landingByIp],
    rules: [ruleById, ruleByIp],
    nodeRates: [
      { node_id: 1, upload_bps: 4000, download_bps: 12000 },
      { node_id: 2, upload_bps: 9999, download_bps: 8888 },
    ],
    ruleRates: [
      { rule_id: 101, upload_bps: 1500, download_bps: 3500 },
      { rule_id: 102, upload_bps: 2500, download_bps: 8500 },
    ],
    nodeRuleRates: [
      { node_id: 1, rule_id: 101, upload_bps: 1500, download_bps: 3500 },
      { node_id: 1, rule_id: 102, upload_bps: 2500, download_bps: 8500 },
    ],
    hasNodeRuleTelemetry: true,
  });

  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: ruleById,
      nodeId: 2,
      nodeById,
      ruleRate: inputsWithNodeRates.ruleRateMap.get(101),
      nodeRuleRateMap: inputsWithNodeRates.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
      ipToNodeId,
    }),
    5000,
  );
  assert.equal(
    trafficMap.resolveSelectedNodeRuleBps({
      rule: ruleByIp,
      nodeId: 3,
      nodeById,
      ruleRate: inputsWithNodeRates.ruleRateMap.get(102),
      nodeRuleRateMap: inputsWithNodeRates.nodeRuleRateMap,
      hasNodeRuleTelemetry: true,
      ipToNodeId,
    }),
    11000,
  );

  const graph = trafficMap.buildTrafficMapGraph(inputsWithNodeRates);
  const ep2 = graph.endpoints.find((ep) => ep.key === 'node:2');
  const ep3 = graph.endpoints.find((ep) => ep.key === 'node:3');
  assert.ok(ep2 && ep3);
  // Real NIC node_rates on node 2 are preserved verbatim (not overwritten by incoming arc)
  assert.equal(ep2.uploadBps, 9999);
  assert.equal(ep2.downloadBps, 8888);
  assert.equal(ep2.totalBps, 18887);
  // Node 3 omitted node_rates -> falls back to incoming arc rate (2500 + 8500)
  assert.equal(ep3.uploadBps, 2500);
  assert.equal(ep3.downloadBps, 8500);
  assert.equal(ep3.totalBps, 11000);
});

test('overseas_direct node with installed protocols shows direct NIC rates and incoming-arc fallback', () => {
  const entry = makeNode({
    id: 1,
    name: 'CN-Entry',
    role: 'entry',
    country: 'CN',
    region: 'CN-GD',
    public_ip: '203.0.113.10',
  });
  const odDirect = makeNode({
    id: 21,
    name: 'Turin-Pro-HK',
    role: 'overseas_direct',
    country: 'HK',
    region: 'HK',
    public_ip: '216.236.61.26',
    landing_protocols: [
      { protocol: 'ss', installed: true, running: true, port: 62525, transport: 'tcp_udp', detail: 'ss' },
    ],
  });
  const odTargetedFallback = makeNode({
    id: 22,
    name: 'HGC-Direct-Fallback',
    role: 'overseas_direct',
    country: 'HK',
    region: 'HK',
    public_ip: '198.51.100.88',
    landing_protocols: [
      { protocol: 'snell', installed: true, running: true, port: 48888, transport: 'tcp_udp', detail: 'snell' },
    ],
  });

  const ruleToOd = makeRule({
    id: 201,
    name: 'HK-Turin-Target',
    entry_node_id: 1,
    targets: [
      {
        host: '198.51.100.88',
        port: 48888,
        enabled: true,
        landing_node_id: 22,
        landing_protocol: 'snell',
      },
    ],
  });

  const inputs = buildGraphInputs({
    nodes: [entry, odDirect, odTargetedFallback],
    rules: [ruleToOd],
    nodeRates: [
      { node_id: 1, upload_bps: 2000, download_bps: 6000 },
      { node_id: 21, upload_bps: 12000, download_bps: 34000 },
    ],
    ruleRates: [{ rule_id: 201, upload_bps: 2000, download_bps: 6000 }],
    nodeRuleRates: [{ node_id: 1, rule_id: 201, upload_bps: 2000, download_bps: 6000 }],
    hasNodeRuleTelemetry: true,
  });

  const graph = trafficMap.buildTrafficMapGraph(inputs);
  const epDirect = graph.endpoints.find((ep) => ep.key === 'node:21');
  const epFallback = graph.endpoints.find((ep) => ep.key === 'node:22');
  assert.ok(epDirect && epFallback);
  assert.equal(epDirect.uploadBps, 12000);
  assert.equal(epDirect.downloadBps, 34000);
  assert.equal(epDirect.totalBps, 46000);
  assert.equal(epFallback.uploadBps, 2000);
  assert.equal(epFallback.downloadBps, 6000);
  assert.equal(epFallback.totalBps, 8000);
});
