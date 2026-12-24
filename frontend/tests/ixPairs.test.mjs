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

const ixPairs = await loadTsModule('utils/ixPairs.ts');

function makeNode(id, role, paired_ix_node_ids = []) {
  return {
    id,
    name: `node-${id}`,
    role,
    paired_ix_node_ids,
  };
}

test('strict mode returns empty set for unpaired entry and exact set for paired entry', () => {
  const nodes = [
    makeNode(1, 'entry', [10, 11]),
    makeNode(2, 'entry', []),
    makeNode(10, 'exit', [1]),
    makeNode(11, 'exit', [1]),
    makeNode(12, 'exit', []),
  ];
  const map = new Map(nodes.map((n) => [n.id, n]));

  assert.deepEqual([...ixPairs.getPairedExitIdsForEntry(map, 1)], [10, 11]);
  assert.deepEqual([...ixPairs.getPairedExitIdsForEntry(map, 2)], []);
  assert.deepEqual([...ixPairs.getCommonPairedExitIds(map, [1])], [10, 11]);
  assert.deepEqual([...ixPairs.getCommonPairedExitIds(map, [2])], []);
});

test('multi-entry intersection enforces strict common paired exits', () => {
  const nodes = [
    makeNode(1, 'entry', [10, 11]),
    makeNode(2, 'entry', [11, 12]),
    makeNode(3, 'entry', []),
    makeNode(10, 'exit', [1]),
    makeNode(11, 'exit', [1, 2]),
    makeNode(12, 'exit', [2]),
  ];
  const map = new Map(nodes.map((n) => [n.id, n]));

  assert.deepEqual([...ixPairs.getCommonPairedExitIds(map, [1, 2])], [11]);
  // Adding an unpaired entry drops the intersection to empty
  assert.deepEqual([...ixPairs.getCommonPairedExitIds(map, [1, 2, 3])], []);
});

test('extractIxPairsFromRules extracts only valid entry(role=entry) -> exit(role=exit) pairs', () => {
  const nodes = [
    makeNode(1, 'entry'),
    makeNode(2, 'entry'),
    makeNode(3, 'overseas_direct'),
    makeNode(10, 'exit'),
    makeNode(11, 'exit'),
  ];
  const rules = [
    {
      id: 1,
      mode: 'ix_chain',
      entry_node_id: 1,
      exit_node_id: 10,
      entry_hops: [{ node_id: 1, port: 1000, outbound_ip: null, enabled: true }],
      exit_hops: [
        { node_id: 10, port: 2000, outbound_ip: null, enabled: true },
        { node_id: 11, port: 2001, outbound_ip: null, enabled: true },
      ],
    },
    // Non-entry node (overseas_direct) as legacy entry should be ignored
    {
      id: 2,
      mode: 'ix_chain',
      entry_node_id: 3,
      exit_node_id: 10,
      entry_hops: [],
      exit_hops: [],
    },
    // Direct rule should be ignored
    {
      id: 3,
      mode: 'direct',
      entry_node_id: 2,
      exit_node_id: null,
      entry_hops: [],
      exit_hops: [],
    },
  ];

  assert.deepEqual(ixPairs.extractIxPairsFromRules(nodes, rules), [
    { entry_node_id: 1, exit_node_id: 10 },
    { entry_node_id: 1, exit_node_id: 11 },
  ]);
});

test('external IX exit rule (direct mode + entry role) is recognized and labeled cleanly', async () => {
  const ruleHops = await loadTsModule('utils/ruleHops.ts');
  const nodeMap = new Map([
    [1, makeNode(1, 'entry')],
    [2, makeNode(2, 'relay')],
  ]);
  const extIxRule = {
    id: 10,
    mode: 'direct',
    entry_node_id: 1,
    listen_port: 20000,
    entry_hops: [{ node_id: 1, port: 20000, outbound_ip: null, enabled: true }],
    exit_hops: [],
    egress_stages: [],
  };
  const normalDirectRule = {
    ...extIxRule,
    id: 11,
    entry_node_id: 2,
    entry_hops: [{ node_id: 2, port: 20001, outbound_ip: null, enabled: true }],
  };

  assert.equal(ruleHops.isExternalIxRule(extIxRule, nodeMap), true);
  assert.equal(ruleHops.ruleTopologyBadgeLabel(extIxRule, nodeMap), 'IX 外部出口');
  assert.equal(ruleHops.isExternalIxRule(normalDirectRule, nodeMap), false);
  assert.equal(ruleHops.ruleTopologyBadgeLabel(normalDirectRule, nodeMap), '直连');
});
