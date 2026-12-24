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

const lm = await loadTsModule('utils/liveMesh.ts');

test('stageForNodeRole and retransSeverity classify roles and congestion levels accurately', () => {
  assert.equal(lm.stageForNodeRole('entry'), 'access');
  assert.equal(lm.stageForNodeRole('overseas_direct'), 'access');
  assert.equal(lm.stageForNodeRole('exit'), 'transit');
  assert.equal(lm.stageForNodeRole('relay'), 'transit');
  assert.equal(lm.stageForNodeRole('egress'), 'egress');
  assert.equal(lm.stageForNodeRole('landing'), 'egress');

  assert.equal(lm.retransSeverity(0.2), 'ok');
  assert.equal(lm.retransSeverity(2.0), 'warn');
  assert.equal(lm.retransSeverity(5.5), 'crit');
});

test('partitionMeshNodesIntoStages filters active nodes and sorts by live throughput', () => {
  const nodes = [
    { id: 1, name: 'Entry-Idle', role: 'entry', online: true },
    { id: 2, name: 'Entry-Hot', role: 'entry', online: true },
    { id: 3, name: 'Landing-HK', role: 'landing', online: true },
    { id: 4, name: 'Offline-JP', role: 'landing', online: false },
  ];
  const mesh = {
    inbound_isps: [{ key: 'ct', node_edges: [{ node_id: 2 }] }],
    mesh_links: [{ from_node_id: 2, to_node_id: 3 }],
    egress_categories: [{ key: 'google', sources: [{ node_id: 3 }] }],
    node_summaries: [
      { node_id: 1, ingress_bps: 0, egress_bps: 0, tcp_established: 0, udp_active: 0 },
      { node_id: 2, ingress_bps: 500000, egress_bps: 0, tcp_established: 10, udp_active: 0 },
      { node_id: 3, ingress_bps: 0, egress_bps: 450000, tcp_established: 8, udp_active: 1 },
    ],
  };

  const activeCols = lm.partitionMeshNodesIntoStages(nodes, mesh, true);
  assert.deepEqual(
    activeCols.map((c) => c.stage),
    ['access', 'egress'],
  );
  assert.deepEqual(
    activeCols[0].nodes.map((n) => n.id),
    [2],
  );
  assert.deepEqual(
    activeCols[1].nodes.map((n) => n.id),
    [3],
  );

  const allCols = lm.partitionMeshNodesIntoStages(nodes, mesh, false);
  assert.deepEqual(
    allCols[0].nodes.map((n) => n.id),
    [2, 1],
  );
});
