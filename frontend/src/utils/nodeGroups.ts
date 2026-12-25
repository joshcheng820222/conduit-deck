import type { NodeLiveRate, NodeRole, NodeView } from '../api/types';
import { roleLabel } from './format';

export const NODE_ROLE_ORDER: readonly NodeRole[] = [
  'entry',
  'exit',
  'relay',
  'egress',
  'landing',
  'overseas_direct',
] as const;

export const NODE_ROLE_HINTS: Record<NodeRole, string> = {
  entry: '国内前置入口，接收用户连接并转入专线或目标',
  exit: 'IX 专线出口，承接前置专线流量并转发至出口/落地',
  relay: '通用转发节点，单机直连或多跳中转',
  egress: '独立出站机，接在通用节点或 IX 出口之后',
  landing: '多协议落地节点（SS / SOCKS5 / Snell / AnyTLS / WG）',
  overseas_direct: '海外回国优化直连机，支持直连多协议部署',
};

export type NodeSortKey = 'name' | 'online_name' | 'rate' | 'rules' | 'id';

export const NODE_SORT_OPTIONS: { value: NodeSortKey; label: string }[] = [
  { value: 'name', label: '按名称排序 (A → Z)' },
  { value: 'online_name', label: '在线优先 · 按名称' },
  { value: 'rate', label: '按实时速率 (高 → 低)' },
  { value: 'rules', label: '按规则数 (多 → 少)' },
  { value: 'id', label: '按添加顺序 (ID)' },
];

const nameCollator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base',
});

function nodeTotalBps(node: NodeView, rateMap?: Map<number, NodeLiveRate>): number {
  const r = rateMap?.get(node.id);
  return r ? r.download_bps + r.upload_bps : 0;
}

export function compareNodes(
  a: NodeView,
  b: NodeView,
  sortKey: NodeSortKey = 'name',
  rateMap?: Map<number, NodeLiveRate>,
): number {
  switch (sortKey) {
    case 'online_name': {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const cmp = nameCollator.compare(a.name, b.name);
      return cmp !== 0 ? cmp : a.id - b.id;
    }
    case 'rate': {
      const diff = nodeTotalBps(b, rateMap) - nodeTotalBps(a, rateMap);
      if (diff !== 0) return diff;
      if (a.online !== b.online) return a.online ? -1 : 1;
      const cmp = nameCollator.compare(a.name, b.name);
      return cmp !== 0 ? cmp : a.id - b.id;
    }
    case 'rules': {
      const diff = (b.rule_count ?? 0) - (a.rule_count ?? 0);
      if (diff !== 0) return diff;
      if (a.online !== b.online) return a.online ? -1 : 1;
      const cmp = nameCollator.compare(a.name, b.name);
      return cmp !== 0 ? cmp : a.id - b.id;
    }
    case 'id':
      return a.id - b.id;
    case 'name':
    default: {
      const cmp = nameCollator.compare(a.name, b.name);
      return cmp !== 0 ? cmp : a.id - b.id;
    }
  }
}

export function sortNodes(
  nodes: readonly NodeView[],
  sortKey: NodeSortKey = 'name',
  rateMap?: Map<number, NodeLiveRate>,
): NodeView[] {
  return [...nodes].sort((a, b) => compareNodes(a, b, sortKey, rateMap));
}

export interface NodeRoleSection {
  role: NodeRole;
  label: string;
  hint: string;
  items: NodeView[];
  onlineCount: number;
}

export type NodeSectionKey = 'offline' | NodeRole;

export interface NodeDisplaySection {
  key: NodeSectionKey;
  role?: NodeRole;
  isOfflineGroup?: boolean;
  label: string;
  hint: string;
  items: NodeView[];
  onlineCount: number;
}

export function groupNodesByRole(
  nodes: readonly NodeView[],
  sortKey: NodeSortKey = 'name',
  rateMap?: Map<number, NodeLiveRate>,
): NodeRoleSection[] {
  const buckets = new Map<NodeRole, NodeView[]>();
  for (const role of NODE_ROLE_ORDER) {
    buckets.set(role, []);
  }
  for (const node of nodes) {
    const list = buckets.get(node.role);
    if (list) {
      list.push(node);
    } else {
      buckets.set(node.role, [node]);
    }
  }

  const sections: NodeRoleSection[] = [];
  for (const role of NODE_ROLE_ORDER) {
    const raw = buckets.get(role) ?? [];
    if (raw.length === 0) continue;
    const sorted = sortNodes(raw, sortKey, rateMap);
    sections.push({
      role,
      label: roleLabel(role),
      hint: NODE_ROLE_HINTS[role],
      items: sorted,
      onlineCount: sorted.filter((n) => n.online).length,
    });
  }
  return sections;
}

/**
 * Pin offline nodes to the top of a flat node list while preserving the active
 * sort order within offline and online subsets (skipped only when user
 * explicitly chose `online_name`).
 */
export function sortNodesPinOffline(
  nodes: readonly NodeView[],
  sortKey: NodeSortKey = 'name',
  rateMap?: Map<number, NodeLiveRate>,
): NodeView[] {
  if (sortKey === 'online_name') {
    return sortNodes(nodes, sortKey, rateMap);
  }
  const offline = sortNodes(
    nodes.filter((n) => !n.online),
    sortKey,
    rateMap,
  );
  const online = sortNodes(
    nodes.filter((n) => n.online),
    sortKey,
    rateMap,
  );
  return [...offline, ...online];
}

/**
 * Group nodes for the "全部" view: extracts any offline nodes into a dedicated
 * pinned top alert section ("离线节点"), followed by online nodes grouped by
 * role order (`entry → exit → relay → egress → landing → overseas_direct`).
 */
export function groupNodesWithOfflinePinned(
  nodes: readonly NodeView[],
  sortKey: NodeSortKey = 'name',
  rateMap?: Map<number, NodeLiveRate>,
): NodeDisplaySection[] {
  const offline: NodeView[] = [];
  const online: NodeView[] = [];
  for (const n of nodes) {
    if (n.online) online.push(n);
    else offline.push(n);
  }

  const sections: NodeDisplaySection[] = [];
  if (offline.length > 0) {
    sections.push({
      key: 'offline',
      isOfflineGroup: true,
      label: '离线节点',
      hint: '心跳超时或服务未运行，已置顶展示以便第一时间排查',
      items: sortNodes(offline, sortKey, rateMap),
      onlineCount: 0,
    });
  }

  for (const roleSec of groupNodesByRole(online, sortKey, rateMap)) {
    sections.push({
      key: roleSec.role,
      role: roleSec.role,
      isOfflineGroup: false,
      label: roleSec.label,
      hint: roleSec.hint,
      items: roleSec.items,
      onlineCount: roleSec.onlineCount,
    });
  }

  return sections;
}
