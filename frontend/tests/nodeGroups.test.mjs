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

const ng = await loadTsModule('utils/nodeGroups.ts');

function mkNode(id, name, role, online = true, rule_count = 0) {
  return { id, name, role, online, rule_count };
}

test('groupNodesByRole orders categories in network flow order and skips empty roles', () => {
  const nodes = [
    mkNode(1, 'OD-JP-1', 'overseas_direct', true),
    mkNode(2, 'Landing-SG-2', 'landing', true),
    mkNode(3, 'Entry-SZ-10', 'entry', true),
    mkNode(4, 'Entry-SZ-2', 'entry', true),
    mkNode(5, 'Entry-GZ-1', 'entry', false),
    mkNode(6, 'IX-HK-1', 'exit', true),
  ];

  const sections = ng.groupNodesByRole(nodes);
  assert.deepEqual(
    sections.map((s) => s.role),
    ['entry', 'exit', 'landing', 'overseas_direct'],
  );

  // Within each category: default sort is pure natural name order (GZ-1, SZ-2, SZ-10)
  assert.deepEqual(
    sections[0].items.map((n) => n.name),
    ['Entry-GZ-1', 'Entry-SZ-2', 'Entry-SZ-10'],
  );
  assert.equal(sections[0].onlineCount, 2);
});

test('sortNodes supports name (default), online_name, rate, rules, and id modes cleanly', () => {
  const nodes = [
    mkNode(10, 'B-node', 'relay', true, 1),
    mkNode(2, 'A-node', 'relay', false, 5),
    mkNode(5, 'C-node', 'relay', true, 3),
  ];
  const rates = new Map([
    [10, { node_id: 10, upload_bps: 1000, download_bps: 4000 }],
    [5, { node_id: 5, upload_bps: 200, download_bps: 300 }],
  ]);

  assert.deepEqual(
    ng.sortNodes(nodes).map((n) => n.id),
    [2, 10, 5],
  );
  assert.deepEqual(
    ng.sortNodes(nodes, 'online_name').map((n) => n.id),
    [10, 5, 2],
  );
  assert.deepEqual(
    ng.sortNodes(nodes, 'rate', rates).map((n) => n.id),
    [10, 5, 2],
  );
  assert.deepEqual(
    ng.sortNodes(nodes, 'rules').map((n) => n.id),
    [2, 5, 10],
  );
  assert.deepEqual(
    ng.sortNodes(nodes, 'id').map((n) => n.id),
    [2, 5, 10],
  );
});

test('groupNodesWithOfflinePinned pins offline nodes into a dedicated top section without duplicating them', () => {
  const nodes = [
    mkNode(1, 'Landing-SG-2', 'landing', true),
    mkNode(2, 'Landing-JP-1', 'landing', false),
    mkNode(3, 'Entry-SZ-1', 'entry', true),
    mkNode(4, 'Entry-GZ-1', 'entry', false),
    mkNode(5, 'IX-HK-1', 'exit', true),
  ];

  const sections = ng.groupNodesWithOfflinePinned(nodes, 'name');
  assert.deepEqual(
    sections.map((s) => s.key),
    ['offline', 'entry', 'exit', 'landing'],
  );
  assert.equal(sections[0].isOfflineGroup, true);
  assert.deepEqual(
    sections[0].items.map((n) => n.name),
    ['Entry-GZ-1', 'Landing-JP-1'],
  );
  // Online role sections must NOT duplicate offline nodes
  assert.deepEqual(
    sections[1].items.map((n) => n.name),
    ['Entry-SZ-1'],
  );
  assert.deepEqual(
    sections[3].items.map((n) => n.name),
    ['Landing-SG-2'],
  );

  // When all nodes are online, no offline section is emitted
  const allOnline = ng.groupNodesWithOfflinePinned(
    nodes.filter((n) => n.online),
    'name',
  );
  assert.deepEqual(
    allOnline.map((s) => s.key),
    ['entry', 'exit', 'landing'],
  );

  // Single-role flat list also pins offline nodes first (except in explicit online_name mode)
  const pinnedFlat = ng.sortNodesPinOffline(nodes, 'name');
  assert.deepEqual(
    pinnedFlat.slice(0, 2).map((n) => n.name),
    ['Entry-GZ-1', 'Landing-JP-1'],
  );
});
