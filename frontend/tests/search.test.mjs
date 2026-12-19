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

const search = await loadTsModule('utils/search.ts');

function makeNode(overrides = {}) {
  return {
    id: 2,
    name: '[HyperPods] 深圳电信NAT HK',
    role: 'entry',
    ip_stack: 'ipv4',
    token: 'tok',
    public_ip: 'ct.joshcheng.host',
    private_ip: '10.10.0.2',
    region: 'CN-SZ',
    country: 'CN',
    line_tag: 'CT-NAT',
    port_range: '53000-54000',
    remark: '深圳前置主力',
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
    created_at: '2026-11-24',
    online: true,
    ws_connected: true,
    last_seen: '2026-12-19',
    node_version: '1.5.1',
    cpu_usage: 5,
    mem_usage: 20,
    active_connections: 10,
    uptime_secs: 3600,
    interfaces: [{ name: 'eth0', ipv4: '172.16.8.12' }],
    listener_errors: [],
    landing_protocols: [],
    rule_count: 3,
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
      source: 'nic',
    },
    ...overrides,
  };
}

function makeRule(overrides = {}) {
  return {
    id: 26,
    name: '✈️ Telegram MTProxy',
    enabled: true,
    mode: 'ix_chain',
    protocol: 'tcp',
    entry_node_id: 2,
    listen_port: 53036,
    entry_outbound_ip: null,
    exit_node_id: 3,
    ix_port: 25645,
    exit_outbound_ip: null,
    egress_node_id: null,
    egress_port: null,
    egress_outbound_ip: null,
    egress_proxy_protocol: false,
    entry_hops: [{ node_id: 2, port: 53036, outbound_ip: null, enabled: true }],
    exit_hops: [{ node_id: 3, port: 25645, outbound_ip: null, enabled: true }],
    ix_load_balance_strategy: 'first',
    egress_stages: [],
    targets: [
      {
        host: 'hkt.joshcheng.host',
        port: 10808,
        enabled: true,
        landing_node_id: 32,
        landing_protocol: 'socks',
      },
    ],
    load_balance_strategy: 'first',
    proxy_protocol_send: 'off',
    ix_proxy_protocol: false,
    upload_bytes: 100,
    download_bytes: 200,
    rule_group: 'telegram_relay',
    remark: '自用 TG 代理',
    created_at: '2026-11-24',
    ...overrides,
  };
}

test('tokenizeSearchQuery splits multi-keyword input cleanly', () => {
  assert.deepEqual(search.tokenizeSearchQuery('  HK   SOCKS5 \t 10808 '), [
    'hk',
    'socks5',
    '10808',
  ]);
  assert.deepEqual(search.tokenizeSearchQuery('   '), []);
});

test('nodeMatchesQuery matches name, IP, NIC, country, role, landing protocol, and multi-token queries', () => {
  const entry = makeNode();
  const landing = makeNode({
    id: 32,
    name: '[Boil] HKT Gamer',
    role: 'landing',
    country: 'HK',
    region: 'Hong Kong',
    public_ip: 'hkt.joshcheng.host',
    private_ip: '',
    online: false,
    landing_protocols: [
      {
        protocol: 'socks',
        installed: true,
        running: true,
        port: 10808,
        transport: 'tcp_udp',
        detail: 'auth: test',
      },
    ],
  });

  assert.equal(search.nodeMatchesQuery(entry, ''), true);
  assert.equal(search.nodeMatchesQuery(entry, '深圳 172.16.8.12'), true);
  assert.equal(search.nodeMatchesQuery(entry, 'ct.joshcheng.host'), true);
  assert.equal(search.nodeMatchesQuery(entry, '前置入口 v1.5.1'), true);
  assert.equal(search.nodeMatchesQuery(entry, '#2'), true);
  assert.equal(search.nodeMatchesQuery(entry, '不存在的关键词'), false);

  assert.equal(search.nodeMatchesQuery(landing, '香港 socks 10808'), true);
  assert.equal(search.nodeMatchesQuery(landing, '离线 落地'), true);
  assert.equal(search.nodeMatchesQuery(landing, '在线 落地'), false);
});

test('ruleMatchesQuery matches rule metadata, stages, landing protocol, country, and multi-token queries', () => {
  const entry = makeNode();
  const exit = makeNode({
    id: 3,
    name: '[HyperPods] HKBGP',
    role: 'exit',
    country: 'HK',
    public_ip: '216.235.241.214',
    private_ip: '216.235.241.214',
  });
  const landing = makeNode({
    id: 32,
    name: '[Boil] HKT Gamer',
    role: 'landing',
    country: 'HK',
    public_ip: 'hkt.joshcheng.host',
    private_ip: '',
  });
  const nodeMap = new Map([
    [entry.id, entry],
    [exit.id, exit],
    [landing.id, landing],
  ]);
  const rule = makeRule();

  assert.equal(search.ruleMatchesQuery(rule, nodeMap, '', 'HK'), true);
  assert.equal(search.ruleMatchesQuery(rule, nodeMap, 'telegram 53036', 'HK'), true);
  assert.equal(search.ruleMatchesQuery(rule, nodeMap, '216.235.241.214 socks5', 'HK'), true);
  assert.equal(search.ruleMatchesQuery(rule, nodeMap, '香港 hkt gamer', 'HK'), true);
  assert.equal(search.ruleMatchesQuery(rule, nodeMap, '#26 自用', 'HK'), true);
  assert.equal(search.ruleMatchesQuery(rule, nodeMap, '日本 hkt', 'HK'), false);
});
