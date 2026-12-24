import type {
  LiveMeshSnapshotResponse,
  MeasuredPeerLink,
  NodeRole,
  NodeView,
} from '../api/types';

export type MeshNodeStage = 'access' | 'transit' | 'egress';

export function stageForNodeRole(role: NodeRole): MeshNodeStage {
  switch (role) {
    case 'entry':
    case 'overseas_direct':
      return 'access';
    case 'exit':
    case 'relay':
      return 'transit';
    case 'egress':
    case 'landing':
      return 'egress';
  }
}

export type RetransSeverity = 'ok' | 'warn' | 'crit';

export function retransSeverity(retransPct: number): RetransSeverity {
  if (retransPct >= 5) return 'crit';
  if (retransPct >= 2) return 'warn';
  return 'ok';
}

export function retransColor(retransPct: number): string {
  const sev = retransSeverity(retransPct);
  if (sev === 'crit') return 'var(--err)';
  if (sev === 'warn') return 'var(--warn)';
  return 'var(--ok)';
}

export function indexMeasuredPeerLinks(
  links: readonly MeasuredPeerLink[],
): Map<string, MeasuredPeerLink> {
  const map = new Map<string, MeasuredPeerLink>();
  for (const link of links) {
    map.set(`${link.from_node_id}->${link.to_node_id}`, link);
  }
  return map;
}

export function collectActiveMeshNodeIds(mesh: LiveMeshSnapshotResponse | null): Set<number> {
  const ids = new Set<number>();
  if (!mesh) return ids;
  for (const isp of mesh.inbound_isps) {
    for (const edge of isp.node_edges) ids.add(edge.node_id);
  }
  for (const link of mesh.mesh_links) {
    ids.add(link.from_node_id);
    ids.add(link.to_node_id);
  }
  for (const cat of mesh.egress_categories) {
    for (const src of cat.sources) ids.add(src.node_id);
  }
  for (const s of mesh.node_summaries) {
    if (s.ingress_bps > 0 || s.egress_bps > 0 || s.tcp_established > 0 || s.udp_active > 0) {
      ids.add(s.node_id);
    }
  }
  return ids;
}

export interface MeshStageColumn {
  stage: MeshNodeStage;
  label: string;
  nodes: NodeView[];
}

export function partitionMeshNodesIntoStages(
  nodes: readonly NodeView[],
  mesh: LiveMeshSnapshotResponse | null,
  activeOnly: boolean,
): MeshStageColumn[] {
  const activeIds = collectActiveMeshNodeIds(mesh);
  const summaryMap = new Map(
    (mesh?.node_summaries ?? []).map((s) => [s.node_id, s]),
  );

  const buckets: Record<MeshNodeStage, NodeView[]> = {
    access: [],
    transit: [],
    egress: [],
  };

  for (const n of nodes) {
    if (!n.online) continue;
    if (activeOnly && activeIds.size > 0 && !activeIds.has(n.id)) continue;
    buckets[stageForNodeRole(n.role)].push(n);
  }

  const sortByFlow = (a: NodeView, b: NodeView) => {
    const sa = summaryMap.get(a.id);
    const sb = summaryMap.get(b.id);
    const fa = (sa?.ingress_bps ?? 0) + (sa?.egress_bps ?? 0);
    const fb = (sb?.ingress_bps ?? 0) + (sb?.egress_bps ?? 0);
    if (fb !== fa) return fb - fa;
    const ca = (sa?.tcp_established ?? 0) + (sa?.udp_active ?? 0);
    const cb = (sb?.tcp_established ?? 0) + (sb?.udp_active ?? 0);
    if (cb !== ca) return cb - ca;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  };

  buckets.access.sort(sortByFlow);
  buckets.transit.sort(sortByFlow);
  buckets.egress.sort(sortByFlow);

  const labels: Record<MeshNodeStage, string> = {
    access: '入口 / 直连节点',
    transit: 'IX / 中转节点',
    egress: '出口 / 落地节点',
  };

  return (['access', 'transit', 'egress'] as MeshNodeStage[])
    .filter((stage) => buckets[stage].length > 0)
    .map((stage) => ({
      stage,
      label: labels[stage],
      nodes: buckets[stage],
    }));
}
