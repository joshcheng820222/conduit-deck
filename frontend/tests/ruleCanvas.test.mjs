import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectOccupiedPortsByNode,
  computeEditingPortReleases,
  inferCanvasRuleModeBadge,
  parsePortRange,
  pickRandomFreePort,
} from '../src/utils/ruleCanvas.ts';

test('parsePortRange handles standard ranges, inverted ranges, single ports, and fallback', () => {
  assert.deepEqual(parsePortRange('20000-40000'), { min: 20000, max: 40000 });
  assert.deepEqual(parsePortRange('40000-20000'), { min: 20000, max: 40000 });
  assert.deepEqual(parsePortRange('31080'), { min: 31080, max: 31080 });
  assert.deepEqual(parsePortRange(''), { min: 10000, max: 60000 });
  assert.deepEqual(parsePortRange('invalid'), { min: 10000, max: 60000 });
});

test('pickRandomFreePort picks unoccupied random port within node port_range and respects excludeRuleId', () => {
  const rules = [
    {
      id: 10,
      mode: 'ix_chain',
      entry_node_id: 1,
      listen_port: 30000,
      exit_node_id: 2,
      ix_port: 40000,
      entry_hops: [{ node_id: 1, port: 30000, enabled: true }],
      exit_hops: [{ node_id: 2, port: 40000, enabled: true }],
      egress_stages: [],
      targets: [],
    },
    {
      id: 11,
      mode: 'direct',
      entry_node_id: 1,
      listen_port: 30001,
      entry_hops: [{ node_id: 1, port: 30001, enabled: true }],
      exit_hops: [],
      egress_stages: [],
      targets: [],
    },
  ];

  // When not excluding any rule, ports 30000 and 30001 are occupied on node 1
  const occupiedAll = collectOccupiedPortsByNode(rules);
  const picked = pickRandomFreePort(
    { id: 1, port_range: '30000-30002' },
    occupiedAll,
    undefined,
    () => 0,
  );
  assert.equal(picked, 30002);

  // When also blocking 30002 in draftExtraUsed, and excluding rule 10, 30000 becomes free
  const occupiedExcl = collectOccupiedPortsByNode(rules, 10);
  const pickedExcl = pickRandomFreePort(
    { id: 1, port_range: '30000-30002' },
    occupiedExcl,
    new Set([30002]),
    () => 0.9,
  );
  assert.equal(pickedExcl, 30000);
});

test('computeEditingPortReleases detects port changes and removed nodes accurately', () => {
  const editing = {
    id: 42,
    mode: 'ix_chain',
    entry_node_id: 1,
    listen_port: 31080,
    exit_node_id: 3,
    ix_port: 41080,
    entry_hops: [{ node_id: 1, port: 31080, enabled: true }],
    exit_hops: [
      { node_id: 3, port: 41080, enabled: true },
      { node_id: 4, port: 41081, enabled: true },
    ],
    egress_stages: [],
    targets: [],
  };

  const nodeMap = new Map([
    [1, { id: 1, name: '上海前置' }],
    [3, { id: 3, name: '香港IX-A' }],
    [4, { id: 4, name: '香港IX-B' }],
  ]);

  const releases = computeEditingPortReleases(
    editing,
    [{ node_id: 1, port: '32000', outbound_ip: '', enabled: true }], // port changed
    [{ node_id: 3, port: '41080', outbound_ip: '', enabled: true }], // node 4 removed
    [],
    false,
    nodeMap,
  );

  assert.equal(releases.length, 2);
  assert.deepEqual(releases[0], {
    node_id: 1,
    node_name: '上海前置',
    port: 31080,
    reason: 'port_changed',
  });
  assert.deepEqual(releases[1], {
    node_id: 4,
    node_name: '香港IX-B',
    port: 41081,
    reason: 'node_removed',
  });

  // Mode badge helper sanity
  assert.equal(inferCanvasRuleModeBadge('ix_chain', true, 0, 0).tone, 'warn');
  assert.equal(inferCanvasRuleModeBadge('ix_chain', false, 1, 1).label, '3 跳链式专线');
});
