import type { ForwardRule, NodeView, RuleHopEndpoint, RuleHopStage, RuleMode } from '../api/types';

function readEntryHops(rule: ForwardRule): RuleHopEndpoint[] {
  if (rule.entry_hops && rule.entry_hops.length > 0) return rule.entry_hops;
  if (rule.entry_node_id > 0) {
    return [{ node_id: rule.entry_node_id, port: rule.listen_port, outbound_ip: null, enabled: true }];
  }
  return [];
}

function readExitHops(rule: ForwardRule): RuleHopEndpoint[] {
  if (rule.mode !== 'ix_chain') return [];
  if (rule.exit_hops && rule.exit_hops.length > 0) return rule.exit_hops;
  if (rule.exit_node_id && rule.exit_node_id > 0) {
    return [{ node_id: rule.exit_node_id, port: rule.ix_port ?? 0, outbound_ip: null, enabled: true }];
  }
  return [];
}

function readEgressStages(rule: ForwardRule): RuleHopStage[] {
  if (rule.egress_stages && rule.egress_stages.length > 0) return rule.egress_stages;
  if (rule.egress_node_id && rule.egress_node_id > 0) {
    return [
      {
        nodes: [{ node_id: rule.egress_node_id, port: rule.egress_port ?? 0, outbound_ip: null, enabled: true }],
        load_balance_strategy: 'failover',
        proxy_protocol: Boolean(rule.egress_proxy_protocol),
      },
    ];
  }
  return [];
}

export interface HopDraftLike {
  node_id: number;
  port: string;
  outbound_ip: string;
  enabled: boolean;
}

export interface PortReleaseNotice {
  node_id: number;
  node_name: string;
  port: number;
  reason: 'node_removed' | 'port_changed';
}

const DEFAULT_PORT_MIN = 10000;
const DEFAULT_PORT_MAX = 60000;

/**
 * Parse a node's `port_range` string (e.g. "20000-40000" or "10000-60000").
 * Always returns a valid inclusive [min, max] range within 1..65535.
 */
export function parsePortRange(portRange?: string | null): { min: number; max: number } {
  const raw = (portRange ?? '').trim();
  const m = raw.match(/^(\d{1,5})\s*[-–~:]\s*(\d{1,5})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (
      Number.isInteger(a) &&
      Number.isInteger(b) &&
      a >= 1 &&
      b >= 1 &&
      a <= 65535 &&
      b <= 65535
    ) {
      return { min: Math.min(a, b), max: Math.max(a, b) };
    }
  }
  const single = Number(raw);
  if (Number.isInteger(single) && single >= 1 && single <= 65535) {
    return { min: single, max: single };
  }
  return { min: DEFAULT_PORT_MIN, max: DEFAULT_PORT_MAX };
}

/**
 * Collect all listening ports currently occupied on each node across all rules,
 * optionally excluding a rule currently being edited.
 */
export function collectOccupiedPortsByNode(
  rules: ForwardRule[],
  excludeRuleId?: number | null,
): Map<number, Set<number>> {
  const map = new Map<number, Set<number>>();
  const mark = (nodeId: number, port: number) => {
    if (!nodeId || !Number.isInteger(port) || port < 1 || port > 65535) return;
    let set = map.get(nodeId);
    if (!set) {
      set = new Set<number>();
      map.set(nodeId, set);
    }
    set.add(port);
  };

  for (const r of rules) {
    if (excludeRuleId !== null && excludeRuleId !== undefined && r.id === excludeRuleId) {
      continue;
    }
    for (const h of readEntryHops(r)) {
      mark(h.node_id, h.port);
    }
    for (const h of readExitHops(r)) {
      mark(h.node_id, h.port);
    }
    for (const st of readEgressStages(r)) {
      for (const h of st.nodes) {
        mark(h.node_id, h.port);
      }
    }
  }
  return map;
}

/**
 * Pick a random unoccupied port within the node's configured `port_range`,
 * avoiding both ports occupied by other rules and any ports already used in
 * the current draft.
 */
export function pickRandomFreePort(
  node: Pick<NodeView, 'id' | 'port_range'> | undefined,
  occupiedByNode: Map<number, Set<number>>,
  draftExtraUsed?: Set<number>,
  rng: () => number = Math.random,
): number {
  const { min, max } = parsePortRange(node?.port_range);
  const span = max - min + 1;
  const occupied = node ? occupiedByNode.get(node.id) : undefined;
  const isBusy = (p: number) =>
    Boolean(occupied?.has(p)) || Boolean(draftExtraUsed?.has(p));

  const randInt = () => {
    const r = rng();
    const clamped = Number.isFinite(r) ? Math.min(0.999999999, Math.max(0, r)) : 0;
    return min + Math.floor(clamped * span);
  };

  // Fast random probing pass
  const attempts = Math.min(96, span * 2);
  for (let i = 0; i < attempts; i++) {
    const candidate = randInt();
    if (!isBusy(candidate)) {
      return candidate;
    }
  }

  // Fallback linear scan from a random offset so we still guarantee a free port
  const start = randInt();
  for (let offset = 0; offset < span; offset++) {
    const candidate = min + ((start - min + offset) % span);
    if (!isBusy(candidate)) {
      return candidate;
    }
  }

  // Range is completely saturated; still return a random port in range so user can edit
  return randInt();
}

/**
 * Compute which listening ports on which nodes will be automatically released
 * when saving edits to an existing rule (node removed or port changed).
 */
export function computeEditingPortReleases(
  editing: ForwardRule | null,
  currentEntryHops: HopDraftLike[],
  currentExitHops: HopDraftLike[],
  currentEgressStages: { nodes: HopDraftLike[] }[],
  skipIxExit: boolean,
  nodeMap: Map<number, Pick<NodeView, 'id' | 'name'>>,
): PortReleaseNotice[] {
  if (!editing) return [];

  const originalByNode = new Map<number, Set<number>>();
  const addOriginal = (nodeId: number, port: number) => {
    if (!nodeId || !port || port <= 0) return;
    let set = originalByNode.get(nodeId);
    if (!set) {
      set = new Set<number>();
      originalByNode.set(nodeId, set);
    }
    set.add(port);
  };

  for (const h of readEntryHops(editing)) addOriginal(h.node_id, h.port);
  for (const h of readExitHops(editing)) addOriginal(h.node_id, h.port);
  for (const st of readEgressStages(editing)) {
    for (const h of st.nodes) addOriginal(h.node_id, h.port);
  }

  const currentByNode = new Map<number, Set<number>>();
  const addCurrent = (h: HopDraftLike) => {
    if (!h.node_id || h.node_id <= 0) return;
    let set = currentByNode.get(h.node_id);
    if (!set) {
      set = new Set<number>();
      currentByNode.set(h.node_id, set);
    }
    const p = Number(h.port.trim());
    if (Number.isInteger(p) && p >= 1 && p <= 65535) {
      set.add(p);
    }
  };

  for (const h of currentEntryHops) addCurrent(h);
  if (!skipIxExit) {
    for (const h of currentExitHops) addCurrent(h);
  }
  for (const st of currentEgressStages) {
    for (const h of st.nodes) addCurrent(h);
  }

  const releases: PortReleaseNotice[] = [];
  for (const [nodeId, origPorts] of originalByNode.entries()) {
    const curPorts = currentByNode.get(nodeId);
    const nodeName = nodeMap.get(nodeId)?.name ?? `节点 #${nodeId}`;
    for (const port of origPorts) {
      if (!curPorts) {
        releases.push({
          node_id: nodeId,
          node_name: nodeName,
          port,
          reason: 'node_removed',
        });
      } else if (!curPorts.has(port)) {
        releases.push({
          node_id: nodeId,
          node_name: nodeName,
          port,
          reason: 'port_changed',
        });
      }
    }
  }
  return releases;
}

export function inferCanvasRuleModeBadge(
  mode: RuleMode,
  skipIxExit: boolean,
  exitCount: number,
  egressStageCount: number,
): { label: string; tone: 'accent' | 'ok' | 'warn' | 'info' | 'neutral' } {
  if (mode === 'ix_chain' && skipIxExit) {
    return { label: '跳过 IX 出口 · 直连对方 IX', tone: 'warn' };
  }
  if (mode === 'ix_chain' && exitCount > 0 && egressStageCount > 0) {
    return { label: `${2 + egressStageCount} 跳链式专线`, tone: 'info' };
  }
  if (mode === 'ix_chain') {
    return { label: 'IX 双跳专线', tone: 'accent' };
  }
  if (egressStageCount > 0) {
    return { label: `直连起跳 · ${1 + egressStageCount} 跳`, tone: 'ok' };
  }
  return { label: '单跳直连', tone: 'neutral' };
}
