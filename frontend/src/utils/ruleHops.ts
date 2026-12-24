import type {
  ForwardRule,
  LoadBalanceStrategy,
  NodeView,
  RuleHopEndpoint,
  RuleHopStage,
} from '../api/types';

export const MAX_EXTRA_EGRESS_STAGES = 6;

export const EGRESS_STAGE_KINDS = [
  'egress1',
  'egress2',
  'egress3',
  'egress4',
  'egress5',
  'egress6',
] as const;

export type EgressStageKind = (typeof EGRESS_STAGE_KINDS)[number];
export type RuleStageKind = 'entry' | 'exit' | EgressStageKind;

export function isEgressStageKind(kind: string): kind is EgressStageKind {
  return (EGRESS_STAGE_KINDS as readonly string[]).includes(kind);
}

export function egressStageIndex(kind: string): number {
  return (EGRESS_STAGE_KINDS as readonly string[]).indexOf(kind);
}

export function parseSemverAtLeast(
  version: string | null | undefined,
  minMajor: number,
  minMinor: number,
  minPatch: number,
): boolean {
  if (!version) return false;
  const trimmed = version.trim().replace(/^[vV]/, '');
  const core = trimmed.split(/[-+]/)[0]?.trim() ?? '';
  const parts = core.split('.');
  if (parts.length !== 3) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isFinite(n))) return false;
  const [major, minor, patch] = nums;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

export function parseSemverSupportsSmart(version: string | null | undefined): boolean {
  return parseSemverAtLeast(version, 1, 3, 0);
}

export function parseSemverSupportsBlockedProtocols(
  version: string | null | undefined,
): boolean {
  return parseSemverAtLeast(version, 1, 4, 0);
}

export interface ResolvedRuleStage {
  kind: RuleStageKind;
  label: string;
  strategy: LoadBalanceStrategy;
  proxyProtocol: boolean;
  nodes: RuleHopEndpoint[];
}

export function getEntryHops(rule: ForwardRule): RuleHopEndpoint[] {
  if (rule.entry_hops && rule.entry_hops.length > 0) {
    return rule.entry_hops;
  }
  return [
    {
      node_id: rule.entry_node_id,
      port: rule.listen_port,
      outbound_ip: rule.entry_outbound_ip ?? null,
      enabled: true,
    },
  ];
}

export function getExitHops(rule: ForwardRule): RuleHopEndpoint[] {
  if (rule.mode === 'direct') {
    return [];
  }
  if (rule.exit_hops && rule.exit_hops.length > 0) {
    return rule.exit_hops;
  }
  if (rule.exit_node_id) {
    return [
      {
        node_id: rule.exit_node_id,
        port: rule.ix_port ?? 0,
        outbound_ip: rule.exit_outbound_ip ?? null,
        enabled: true,
      },
    ];
  }
  return [];
}

export function getEgressStages(rule: ForwardRule): RuleHopStage[] {
  if (rule.egress_stages && rule.egress_stages.length > 0) {
    return rule.egress_stages;
  }
  if (rule.egress_node_id) {
    return [
      {
        nodes: [
          {
            node_id: rule.egress_node_id,
            port: rule.egress_port ?? 0,
            outbound_ip: rule.egress_outbound_ip ?? null,
            enabled: true,
          },
        ],
        load_balance_strategy: 'first',
        proxy_protocol: Boolean(rule.egress_proxy_protocol),
      },
    ];
  }
  return [];
}

export function getRuleStages(rule: ForwardRule): ResolvedRuleStage[] {
  const stages: ResolvedRuleStage[] = [
    {
      kind: 'entry',
      label: rule.mode === 'ix_chain' ? '前置入口' : '入口节点',
      strategy: 'first',
      proxyProtocol: false,
      nodes: getEntryHops(rule),
    },
  ];

  if (rule.mode === 'ix_chain') {
    const exitHops = getExitHops(rule);
    if (exitHops.length > 0) {
      stages.push({
        kind: 'exit',
        label: 'IX 出口',
        strategy: rule.ix_load_balance_strategy ?? 'first',
        proxyProtocol: Boolean(rule.ix_proxy_protocol),
        nodes: exitHops,
      });
    }
  }

  const egressStages = getEgressStages(rule);
  egressStages.slice(0, MAX_EXTRA_EGRESS_STAGES).forEach((st, idx) => {
    stages.push({
      kind: EGRESS_STAGE_KINDS[idx],
      label: egressStages.length > 1 ? `出口跳 ${idx + 1}` : '出口节点',
      strategy: st.load_balance_strategy ?? 'first',
      proxyProtocol: Boolean(st.proxy_protocol),
      nodes: st.nodes,
    });
  });

  return stages;
}

export function getEnabledStageNodes(stage: ResolvedRuleStage): RuleHopEndpoint[] {
  const enabled = stage.nodes.filter((ep) => ep.enabled);
  return enabled.length > 0 ? enabled : stage.nodes;
}

export function getRuleNodeIds(rule: ForwardRule): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const stage of getRuleStages(rule)) {
    for (const ep of stage.nodes) {
      if (!seen.has(ep.node_id)) {
        seen.add(ep.node_id);
        out.push(ep.node_id);
      }
    }
  }
  return out;
}

export function getRuleReferencedNodeIds(rule: ForwardRule): number[] {
  const out = getRuleNodeIds(rule);
  const seen = new Set<number>(out);
  for (const target of rule.targets) {
    const nid = target.landing_node_id;
    if (typeof nid === 'number' && nid > 0 && !seen.has(nid)) {
      seen.add(nid);
      out.push(nid);
    }
  }
  return out;
}

export function lbStrategyLabel(strategy: LoadBalanceStrategy | undefined): string {
  switch (strategy) {
    case 'smart':
      return '智能选路';
    case 'round_robin':
      return '轮询';
    case 'failover':
      return '故障转移';
    case 'first':
    default:
      return '仅主用';
  }
}

export function isExternalIxRule(
  rule: ForwardRule,
  nodeMap?: Map<number, NodeView>,
): boolean {
  if (rule.mode !== 'direct' || !nodeMap) return false;
  return getEntryHops(rule).some((h) => nodeMap.get(h.node_id)?.role === 'entry');
}

export function ruleTopologyBadgeLabel(
  rule: ForwardRule,
  nodeMap?: Map<number, NodeView>,
): string {
  const egressCount = getEgressStages(rule).length;
  const entryCount = getEntryHops(rule).length;
  const multiEntryPrefix = entryCount > 1 ? `${entryCount}入口 · ` : '';
  if (rule.mode === 'ix_chain') {
    if (egressCount === 0) return `${multiEntryPrefix}IX 专线`;
    return `${multiEntryPrefix}IX ${2 + egressCount}跳`;
  }
  if (isExternalIxRule(rule, nodeMap)) {
    if (egressCount === 0) return `${multiEntryPrefix}IX 外部出口`;
    return `${multiEntryPrefix}IX 外部 ${1 + egressCount}跳`;
  }
  if (egressCount === 0) return `${multiEntryPrefix}直连`;
  return `${multiEntryPrefix}直连 ${1 + egressCount}跳`;
}

export function resolveStageHopHost(
  kind: RuleStageKind,
  node: Pick<NodeView, 'public_ip' | 'private_ip'> | undefined,
): string {
  if (!node) return '';
  if (kind === 'exit') {
    return node.private_ip?.trim() || node.public_ip?.trim() || '';
  }
  return node.public_ip?.trim() || node.private_ip?.trim() || '';
}
