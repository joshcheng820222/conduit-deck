import type {
  ForwardRule,
  HopLatencyReport,
  LiveTrafficResponse,
  LoadBalanceStrategy,
  NodeView,
  RuleHopEndpoint,
  RuleLiveRate,
  RuleTarget,
} from '../../api/types';
import {
  buildHopLatencyIndex,
  formatHopPillText,
  latencyStatusRank,
  resolveHopLatency,
  worstLatencyStatus,
  type LatencyStatus,
  type ResolvedHopLatency,
} from '../../utils/latency';
import {
  EGRESS_STAGE_KINDS,
  getEgressStages,
  getEnabledStageNodes,
  getEntryHops,
  getRuleStages,
  lbStrategyLabel,
  type RuleStageKind,
} from '../../utils/ruleHops';
import type {
  ComputedTopologyLayout,
  PlacedTopoEdge,
  PlacedTopoNode,
  PlacedTopoPill,
  TopoColumnKey,
  TopoCurveStyle,
  TopoCustomPositions,
  TopoEdge,
  TopoEdgeRuleLatency,
  TopoFocus,
  TopoModel,
  TopoNode,
  TopoRoute,
  TopoRouteHop,
} from './types';

export interface TopologyFilterOptions {
  entryNodeId: number | null;
  egressOrTargetKey: string | null; // "egress:<id>" | "target:<host>"
}

interface Point2D {
  x: number;
  y: number;
}

interface Rect2D {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function getTargetKeyForNode(leafNodeId: number, host: string, port: number): string {
  if (isLoopbackHost(host)) {
    return `local:${leafNodeId}:${host}:${port}`;
  }
  return `ext:${host}:${port}`;
}

export function getTargetKey(rule: ForwardRule, host: string, port: number): string {
  const stages = getRuleStages(rule);
  const lastStage = stages[stages.length - 1];
  const primaryLeaf = lastStage
    ? (getEnabledStageNodes(lastStage)[0]?.node_id ?? rule.entry_node_id)
    : rule.entry_node_id;
  return getTargetKeyForNode(primaryLeaf, host, port);
}

function summarizePorts(ports: Set<number>): string {
  const sorted = Array.from(ports).sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  if (sorted.length <= 3) return sorted.map((p) => `:${p}`).join(' ');
  return `${sorted.slice(0, 2).map((p) => `:${p}`).join(' ')} +${sorted.length - 2}`;
}

function summarizePortLabels(labels: string[]): string {
  const uniq = Array.from(new Set(labels));
  if (uniq.length === 0) return '';
  if (uniq.length <= 2) return uniq.join(' · ');
  return `${uniq[0]} 等 ${uniq.length} 项`;
}

function pickRepresentativeHopLatency(items: TopoEdgeRuleLatency[]): ResolvedHopLatency {
  if (items.length === 0) {
    return {
      status: 'unknown',
      report: null,
      lastMs: null,
      avgMs: null,
      displayMs: null,
      lossPct: 0,
      samples: 0,
      inferred: false,
    };
  }
  const sorted = [...items].sort((a, b) => {
    const rankDiff = latencyStatusRank(b.latency.status) - latencyStatusRank(a.latency.status);
    if (rankDiff !== 0) return rankDiff;
    if (a.latency.inferred !== b.latency.inferred) return a.latency.inferred ? 1 : -1;
    const msA = a.latency.displayMs ?? -1;
    const msB = b.latency.displayMs ?? -1;
    if (msB !== msA) return msB - msA;
    return a.rule.id - b.rule.id;
  });
  return sorted[0].latency;
}

export function buildTopologyModel(
  nodes: NodeView[],
  rules: ForwardRule[],
  hopLatencies: HopLatencyReport[],
  live: LiveTrafficResponse | null,
  filters: TopologyFilterOptions,
): TopoModel {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const hopIndex = buildHopLatencyIndex(hopLatencies);

  const ruleRateMap = new Map<number, RuleLiveRate>();
  for (const r of live?.rule_rates ?? []) {
    ruleRateMap.set(r.rule_id, r);
  }
  const nodeRateMap = new Map<number, { upload_bps: number; download_bps: number }>();
  for (const nr of live?.node_rates ?? []) {
    nodeRateMap.set(nr.node_id, { upload_bps: nr.upload_bps, download_bps: nr.download_bps });
  }

  const filteredRules = rules.filter((r) => {
    if (!r.enabled) return false;
    if (
      filters.entryNodeId !== null &&
      !getEntryHops(r).some((ep) => ep.node_id === filters.entryNodeId)
    ) {
      return false;
    }
    if (filters.egressOrTargetKey) {
      if (filters.egressOrTargetKey.startsWith('egress:')) {
        const wantId = Number(filters.egressOrTargetKey.slice('egress:'.length));
        const hasEgress = getEgressStages(r).some((st) =>
          st.nodes.some((ep) => ep.node_id === wantId),
        );
        if (!hasEgress) return false;
      } else if (filters.egressOrTargetKey.startsWith('target:')) {
        const wantHost = filters.egressOrTargetKey.slice('target:'.length);
        const matchesHost = r.targets.some((t) => t.enabled && t.host === wantHost);
        if (!matchesHost) return false;
      }
    }
    return true;
  });

  // Track which stages nodes play in filtered rules to assign clear DAG columns.
  const stageUsed = new Map<RuleStageKind, Set<number>>();
  const addStageUsed = (kind: RuleStageKind, nid: number) => {
    let set = stageUsed.get(kind);
    if (!set) {
      set = new Set();
      stageUsed.set(kind, set);
    }
    set.add(nid);
  };
  const nodePorts = new Map<number, Set<number>>();

  const addNodePort = (nid: number, port: number | null | undefined) => {
    if (!port) return;
    let set = nodePorts.get(nid);
    if (!set) {
      set = new Set();
      nodePorts.set(nid, set);
    }
    set.add(port);
  };

  for (const r of filteredRules) {
    for (const st of getRuleStages(r)) {
      for (const ep of getEnabledStageNodes(st)) {
        addNodePort(ep.node_id, ep.port);
        addStageUsed(st.kind, ep.node_id);
      }
    }
  }

  const stagePriority: RuleStageKind[] = ['entry', 'exit', ...EGRESS_STAGE_KINDS];
  const topoNodesMap = new Map<string, TopoNode>();
  const ensureMachineNode = (nodeId: number): TopoNode => {
    const id = `node:${nodeId}`;
    const existing = topoNodesMap.get(id);
    if (existing) return existing;

    const nv = nodeMap.get(nodeId);
    const matchedStage = stagePriority.find((k) => stageUsed.get(k)?.has(nodeId));
    let column: TopoColumnKey = matchedStage ?? 'entry';
    if (!matchedStage) {
      if (nv?.role === 'exit') column = 'exit';
      else if (nv?.role === 'egress' || nv?.role === 'landing') column = 'egress1';
    }

    const rate = nodeRateMap.get(nodeId) ?? { upload_bps: 0, download_bps: 0 };
    const subtitle =
      column === 'exit'
        ? nv?.private_ip?.trim() || nv?.public_ip?.trim() || '未配置 IP'
        : nv?.public_ip?.trim() || nv?.private_ip?.trim() || '未配置 IP';

    const item: TopoNode = {
      id,
      kind: 'node',
      column,
      title: nv?.name ?? `节点 #${nodeId}`,
      subtitle,
      portSummary: summarizePorts(nodePorts.get(nodeId) ?? new Set()),
      nodeView: nv,
      online: nv?.online ?? false,
      worstStatus: nv?.online === false ? 'bad' : 'unknown',
      uploadBps: rate.upload_bps,
      downloadBps: rate.download_bps,
    };
    topoNodesMap.set(id, item);
    return item;
  };

  interface EdgeAccum {
    id: string;
    sourceId: string;
    targetId: string;
    fromNodeId: number;
    toNodeId?: number;
    toTargetKey?: string;
    rulesById: Map<number, ForwardRule>;
    perRuleLatencies: Map<number, TopoEdgeRuleLatency>;
    portLabels: string[];
    tone: 'accent' | 'ok';
    strategies: LoadBalanceStrategy[];
  }

  const edgeAccumMap = new Map<string, EdgeAccum>();

  const pushEdgeSegment = ({
    sourceId,
    targetId,
    fromNodeId,
    toNodeId,
    toTargetKey,
    rule,
    portLabel,
    latency,
    tone,
    stageStrategy,
  }: {
    sourceId: string;
    targetId: string;
    fromNodeId: number;
    toNodeId?: number;
    toTargetKey?: string;
    rule: ForwardRule;
    portLabel: string;
    latency: ResolvedHopLatency;
    tone: 'accent' | 'ok';
    stageStrategy?: LoadBalanceStrategy;
  }) => {
    const id = `${sourceId}->${targetId}`;
    let acc = edgeAccumMap.get(id);
    if (!acc) {
      acc = {
        id,
        sourceId,
        targetId,
        fromNodeId,
        toNodeId,
        toTargetKey,
        rulesById: new Map(),
        perRuleLatencies: new Map(),
        portLabels: [],
        tone,
        strategies: [],
      };
      edgeAccumMap.set(id, acc);
    }
    const rate = ruleRateMap.get(rule.id) ?? {
      rule_id: rule.id,
      upload_bps: 0,
      download_bps: 0,
    };
    acc.rulesById.set(rule.id, rule);
    acc.portLabels.push(portLabel);
    if (stageStrategy) {
      acc.strategies.push(stageStrategy);
    }
    if (!acc.perRuleLatencies.has(rule.id)) {
      acc.perRuleLatencies.set(rule.id, {
        rule,
        portLabel,
        latency,
        uploadBps: rate.upload_bps,
        downloadBps: rate.download_bps,
      });
    }
  };

  const routes: TopoRoute[] = [];

  for (const rule of filteredRules) {
    const enabledTargets = rule.targets.filter((t) => t.enabled);
    if (enabledTargets.length === 0) continue;

    const rate = ruleRateMap.get(rule.id) ?? {
      rule_id: rule.id,
      upload_bps: 0,
      download_bps: 0,
    };

    const resolvedStages = getRuleStages(rule);
    const activeByStage = resolvedStages
      .map((stage) => ({
        stage,
        eps: getEnabledStageNodes(stage),
      }))
      .filter((s) => s.eps.length > 0);
    if (activeByStage.length === 0) continue;

    // Ensure all participating machine nodes exist.
    for (const s of activeByStage) {
      for (const ep of s.eps) {
        ensureMachineNode(ep.node_id);
      }
    }

    // Build stage-to-stage hops and record adjacency per (stage, fromNodeId -> toNodeId).
    const hopCache = new Map<string, TopoRouteHop>();
    for (let sIdx = 0; sIdx < activeByStage.length - 1; sIdx += 1) {
      const fromStage = activeByStage[sIdx];
      const toStage = activeByStage[sIdx + 1];
      const multiTarget = toStage.eps.length > 1;
      for (const fromEp of fromStage.eps) {
        const fromNode = ensureMachineNode(fromEp.node_id);
        for (const toEp of toStage.eps) {
          const toNode = ensureMachineNode(toEp.node_id);
          const lat = resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule,
            fromNodeId: fromEp.node_id,
            toNodeId: toEp.node_id,
          });
          const portLabel = `:${fromEp.port} → :${toEp.port || '—'}`;
          const edgeId = `${fromNode.id}->${toNode.id}`;
          const stageStrategy = multiTarget ? toStage.stage.strategy : undefined;
          pushEdgeSegment({
            sourceId: fromNode.id,
            targetId: toNode.id,
            fromNodeId: fromEp.node_id,
            toNodeId: toEp.node_id,
            rule,
            portLabel,
            latency: lat,
            tone: sIdx === 0 ? 'accent' : 'ok',
            stageStrategy,
          });
          hopCache.set(edgeId, {
            edgeId,
            fromId: fromNode.id,
            toId: toNode.id,
            fromTitle: fromNode.title,
            toTitle: toNode.title,
            portLabel,
            latency: lat,
            stageStrategy,
          });
        }
      }
    }

    // Build leaf -> target edges & target nodes
    const lastStage = activeByStage[activeByStage.length - 1];
    for (const leafEp of lastStage.eps) {
      const leafNode = ensureMachineNode(leafEp.node_id);
      for (const target of enabledTargets) {
        const tKey = getTargetKeyForNode(leafEp.node_id, target.host, target.port);
        const tId = `target:${tKey}`;
        const endpoint = `${target.host}:${target.port}`;
        const landingNode = target.landing_node_id
          ? nodeMap.get(target.landing_node_id)
          : undefined;
        let targetTopo = topoNodesMap.get(tId);
        if (!targetTopo) {
          targetTopo = {
            id: tId,
            kind: 'target',
            column: 'target',
            title: endpoint,
            subtitle: landingNode
              ? `${landingNode.name}${
                  target.landing_protocol
                    ? ` · ${target.landing_protocol.toUpperCase()}`
                    : ''
                }`
              : isLoopbackHost(target.host)
                ? `${leafNode.title} · 本机服务`
                : '落地目标',
            portSummary: `:${target.port}`,
            targetHost: target.host,
            targetPort: target.port,
            targetRuleIds: [rule.id],
            online: true,
            worstStatus: 'unknown',
            uploadBps: rate.upload_bps,
            downloadBps: rate.download_bps,
          };
          topoNodesMap.set(tId, targetTopo);
        } else if (targetTopo.targetRuleIds && !targetTopo.targetRuleIds.includes(rule.id)) {
          targetTopo.targetRuleIds.push(rule.id);
          targetTopo.uploadBps += rate.upload_bps;
          targetTopo.downloadBps += rate.download_bps;
        }

        const leafLat = resolveHopLatency({
          hopLatencies,
          hopIndex,
          rules,
          rule,
          fromNodeId: leafEp.node_id,
          target: endpoint,
        });
        const leafPortLabel =
          activeByStage.length === 1 ? `:${leafEp.port} → :${target.port}` : `:${target.port}`;
        const leafEdgeId = `${leafNode.id}->${tId}`;
        const leafStrategy =
          enabledTargets.length > 1 ? rule.load_balance_strategy : undefined;
        pushEdgeSegment({
          sourceId: leafNode.id,
          targetId: tId,
          fromNodeId: leafEp.node_id,
          toTargetKey: tKey,
          rule,
          portLabel: leafPortLabel,
          latency: leafLat,
          tone: activeByStage.length === 1 ? 'accent' : 'ok',
          stageStrategy: leafStrategy,
        });
        hopCache.set(leafEdgeId, {
          edgeId: leafEdgeId,
          fromId: leafNode.id,
          toId: tId,
          fromTitle: leafNode.title,
          toTitle: endpoint,
          portLabel: leafPortLabel,
          latency: leafLat,
          stageStrategy: leafStrategy,
        });
      }
    }

    // Build end-to-end routes (up to 24 enumerated combinations per rule)
    const MAX_ROUTES_PER_RULE = 24;
    type StageSelection = { eps: RuleHopEndpoint[]; target: RuleTarget };
    const appendRoute = (chosenEps: RuleHopEndpoint[], target: RuleTarget) => {
      const lastEp = chosenEps[chosenEps.length - 1];
      const tKey = getTargetKeyForNode(lastEp.node_id, target.host, target.port);
      const tId = `target:${tKey}`;
      const endpoint = `${target.host}:${target.port}`;
      const fullHops: TopoRouteHop[] = [];
      for (let i = 0; i < chosenEps.length - 1; i += 1) {
        const edgeId = `node:${chosenEps[i].node_id}->node:${chosenEps[i + 1].node_id}`;
        const cached = hopCache.get(edgeId);
        if (cached) fullHops.push(cached);
      }
      const leafCached = hopCache.get(`node:${lastEp.node_id}->${tId}`);
      if (leafCached) fullHops.push(leafCached);
      if (fullHops.length === 0) return;

      let totalSum = 0;
      let knownHops = 0;
      let missingHops = 0;
      let inferredHops = 0;
      for (const h of fullHops) {
        if (h.latency.displayMs !== null && h.latency.status !== 'unknown') {
          totalSum += h.latency.displayMs;
          knownHops += 1;
          if (h.latency.inferred) inferredHops += 1;
        } else {
          missingHops += 1;
        }
      }
      const routeNodeIds = [fullHops[0].fromId, ...fullHops.map((h) => h.toId)];
      const pathSig = chosenEps.map((e) => e.node_id).join('-');
      routes.push({
        key: `${rule.id}:${pathSig}:${tKey}`,
        rule,
        targetKey: tKey,
        targetLabel: endpoint,
        nodeIds: routeNodeIds,
        edgeIds: fullHops.map((h) => h.edgeId),
        hops: fullHops,
        totalMs: knownHops > 0 && missingHops === 0 ? Number(totalSum.toFixed(1)) : null,
        knownHops,
        missingHops,
        inferredHops,
        hopCount: fullHops.length,
        worstStatus: worstLatencyStatus(fullHops.map((h) => h.latency.status)),
        uploadBps: rate.upload_bps,
        downloadBps: rate.download_bps,
      });
    };

    const combos: StageSelection[] = [];
    const enumerate = (idx: number, acc: RuleHopEndpoint[]) => {
      if (combos.length >= MAX_ROUTES_PER_RULE) return;
      if (idx >= activeByStage.length) {
        for (const t of enabledTargets) {
          if (combos.length >= MAX_ROUTES_PER_RULE) break;
          combos.push({ eps: acc, target: t });
        }
        return;
      }
      for (const ep of activeByStage[idx].eps) {
        enumerate(idx + 1, [...acc, ep]);
      }
    };
    enumerate(0, []);
    for (const c of combos) {
      appendRoute(c.eps, c.target);
    }
  }

  const edges: TopoEdge[] = Array.from(edgeAccumMap.values()).map((acc) => {
    const edgeRules = Array.from(acc.rulesById.values()).sort((a, b) => a.id - b.id);
    const perRuleLatencies = Array.from(acc.perRuleLatencies.values()).sort(
      (a, b) => a.rule.id - b.rule.id,
    );
    const uploadBps = perRuleLatencies.reduce((s, item) => s + item.uploadBps, 0);
    const downloadBps = perRuleLatencies.reduce((s, item) => s + item.downloadBps, 0);
    const nonFirstStrategy = acc.strategies.find((s) => s !== 'first');
    const stageStrategy =
      nonFirstStrategy ?? (acc.strategies.length > 0 ? acc.strategies[0] : undefined);
    return {
      id: acc.id,
      sourceId: acc.sourceId,
      targetId: acc.targetId,
      fromNodeId: acc.fromNodeId,
      toNodeId: acc.toNodeId,
      toTargetKey: acc.toTargetKey,
      rules: edgeRules,
      primaryRule: edgeRules[0],
      perRuleLatencies,
      hopLatency: pickRepresentativeHopLatency(perRuleLatencies),
      uploadBps,
      downloadBps,
      portSummary: summarizePortLabels(acc.portLabels),
      tone: acc.tone,
      stageStrategy,
    };
  });

  // Update per-node worstStatus based on incident edges and online status.
  const incidentStatuses = new Map<string, LatencyStatus[]>();
  for (const e of edges) {
    for (const id of [e.sourceId, e.targetId]) {
      let arr = incidentStatuses.get(id);
      if (!arr) {
        arr = [];
        incidentStatuses.set(id, arr);
      }
      arr.push(e.hopLatency.status);
    }
  }
  for (const node of topoNodesMap.values()) {
    const edgeWorst = worstLatencyStatus(incidentStatuses.get(node.id) ?? []);
    if (node.kind === 'node' && !node.online) {
      node.worstStatus = 'bad';
    } else {
      node.worstStatus = edgeWorst;
    }
  }

  const statusCounts: Record<LatencyStatus, number> = {
    good: 0,
    warn: 0,
    bad: 0,
    unknown: 0,
  };
  for (const edge of edges) {
    statusCounts[edge.hopLatency.status] += 1;
  }

  const nodeList = Array.from(topoNodesMap.values());
  const nodeById = new Map(nodeList.map((n) => [n.id, n]));
  const edgeById = new Map(edges.map((e) => [e.id, e]));

  return {
    nodes: nodeList,
    nodeById,
    edges,
    edgeById,
    routes,
    statusCounts,
  };
}

export function computeReachableChain(
  focus: TopoFocus,
  routes: TopoRoute[],
): { nodeIds: Set<string>; edgeIds: Set<string>; routes: TopoRoute[] } {
  if (!focus) {
    return {
      nodeIds: new Set(),
      edgeIds: new Set(),
      routes,
    };
  }
  const matched = routes.filter((rt) =>
    focus.kind === 'node'
      ? rt.nodeIds.includes(focus.nodeId)
      : rt.edgeIds.includes(focus.edgeId),
  );
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  for (const rt of matched) {
    for (const nid of rt.nodeIds) nodeIds.add(nid);
    for (const eid of rt.edgeIds) edgeIds.add(eid);
  }
  if (focus.kind === 'node') nodeIds.add(focus.nodeId);
  if (focus.kind === 'edge') edgeIds.add(focus.edgeId);
  return { nodeIds, edgeIds, routes: matched };
}

const COLUMN_ORDER: { key: TopoColumnKey; label: string }[] = [
  { key: 'entry', label: '入口 Entry' },
  { key: 'exit', label: 'IX 中继 Exit' },
  ...EGRESS_STAGE_KINDS.map((key, idx) => ({
    key,
    label: `出口 ${idx + 1} Egress`,
  })),
  { key: 'target', label: '落地目标 Target' },
];

function rectsOverlap(a: Rect2D, b: Rect2D, pad = 6): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function cubicPoint(
  x1: number,
  y1: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x2: number,
  y2: number,
  t: number,
): Point2D {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * x1 + 3 * uu * t * cx1 + 3 * u * tt * cx2 + ttt * x2,
    y: uuu * y1 + 3 * uu * t * cy1 + 3 * u * tt * cy2 + ttt * y2,
  };
}

function samplePolyline(pts: Point2D[], t: number): Point2D {
  if (pts.length === 0) return { x: 0, y: 0 };
  if (pts.length === 1) return pts[0];
  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    segLens.push(len);
    totalLen += len;
  }
  if (totalLen <= 0) return pts[0];
  let targetDist = Math.max(0, Math.min(1, t)) * totalLen;
  for (let i = 0; i < segLens.length; i++) {
    const len = segLens[i];
    if (targetDist <= len || i === segLens.length - 1) {
      const ratio = len > 0 ? targetDist / len : 0;
      return {
        x: pts[i].x + (pts[i + 1].x - pts[i].x) * ratio,
        y: pts[i].y + (pts[i + 1].y - pts[i].y) * ratio,
      };
    }
    targetDist -= len;
  }
  return pts[pts.length - 1];
}

function buildRoundedOrthoPath(pts: Point2D[], radius = 4): string {
  if (pts.length < 2) return '';
  const clean: Point2D[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    if (Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y) > 0.5) {
      clean.push(pts[i]);
    }
  }
  if (clean.length === 2) {
    return `M ${clean[0].x.toFixed(1)} ${clean[0].y.toFixed(1)} L ${clean[1].x.toFixed(1)} ${clean[1].y.toFixed(1)}`;
  }

  let d = `M ${clean[0].x.toFixed(1)} ${clean[0].y.toFixed(1)}`;
  for (let i = 1; i < clean.length - 1; i++) {
    const p0 = clean[i - 1];
    const p1 = clean[i];
    const p2 = clean[i + 1];
    const d1 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const d2 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) {
      d += ` L ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
      continue;
    }
    const ax = p1.x - ((p1.x - p0.x) / d1) * r;
    const ay = p1.y - ((p1.y - p0.y) / d1) * r;
    const bx = p1.x + ((p2.x - p1.x) / d2) * r;
    const by = p1.y + ((p2.y - p1.y) / d2) * r;
    d += ` L ${ax.toFixed(1)} ${ay.toFixed(1)} Q ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
  }
  const last = clean[clean.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

function estimateTextWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    width += text.charCodeAt(i) > 255 ? 11.5 : 6.7;
  }
  return width;
}

function placePillsOnCurves(
  samplers: {
    edge: TopoEdge;
    sample: (t: number) => Point2D;
    text: string;
    subText?: string;
    pillW: number;
    pillH: number;
  }[],
  nodeRects: Rect2D[],
): PlacedTopoPill[] {
  const placedRects: Rect2D[] = [];
  const tCandidates = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.2, 0.8];
  const yOffsets = [0, -24, 24, -46, 46];

  return samplers.map(({ edge, sample, text, subText, pillW, pillH }) => {
    let chosenCenter: Point2D = sample(0.5);
    let found = false;

    for (const dy of yOffsets) {
      for (const t of tCandidates) {
        const pt = sample(t);
        const cx = pt.x;
        const cy = pt.y + dy;
        const cand: Rect2D = {
          x: cx - pillW / 2,
          y: cy - pillH / 2,
          w: pillW,
          h: pillH,
        };
        const hitsNode = nodeRects.some((nr) => rectsOverlap(cand, nr, 8));
        const hitsPill = placedRects.some((pr) => rectsOverlap(cand, pr, 5));
        if (!hitsNode && !hitsPill) {
          chosenCenter = { x: cx, y: cy };
          placedRects.push(cand);
          found = true;
          break;
        }
      }
      if (found) break;
    }

    if (!found) {
      placedRects.push({
        x: chosenCenter.x - pillW / 2,
        y: chosenCenter.y - pillH / 2,
        w: pillW,
        h: pillH,
      });
    }

    return {
      x: chosenCenter.x,
      y: chosenCenter.y,
      width: pillW,
      height: pillH,
      text,
      subText,
      status: edge.hopLatency.status,
      inferred: edge.hopLatency.inferred,
    };
  });
}

export function computeTopologyLayout(
  model: TopoModel,
  opts: {
    containerWidth: number;
    curveStyle: TopoCurveStyle;
    showLabels: boolean;
    customPositions: TopoCustomPositions;
  },
): ComputedTopologyLayout {
  const isCompact = opts.containerWidth > 0 && opts.containerWidth < 680;
  const activeColumns = COLUMN_ORDER.filter((col) =>
    model.nodes.some((n) => n.column === col.key),
  );
  const colIndexMap = new Map(activeColumns.map((c, idx) => [c.key, idx]));

  const byCol = new Map<TopoColumnKey, TopoNode[]>();
  for (const col of activeColumns) {
    byCol.set(col.key, []);
  }
  for (const n of model.nodes) {
    byCol.get(n.column)?.push(n);
  }

  // Build adjacency for barycenter ordering so connected rows stay aligned.
  const neighborIds = new Map<string, string[]>();
  for (const e of model.edges) {
    const arrA = neighborIds.get(e.sourceId) ?? [];
    arrA.push(e.targetId);
    neighborIds.set(e.sourceId, arrA);

    const arrB = neighborIds.get(e.targetId) ?? [];
    arrB.push(e.sourceId);
    neighborIds.set(e.targetId, arrB);
  }

  for (const col of activeColumns) {
    const list = byCol.get(col.key)!;
    list.sort((a, b) => a.id.localeCompare(b.id));
  }

  const rowIndex = new Map<string, number>();
  const refreshRowIndex = () => {
    for (const col of activeColumns) {
      byCol.get(col.key)!.forEach((n, idx) => rowIndex.set(n.id, idx));
    }
  };
  refreshRowIndex();

  for (let pass = 0; pass < 3; pass++) {
    for (let ci = 1; ci < activeColumns.length; ci++) {
      const col = activeColumns[ci];
      const list = byCol.get(col.key)!;
      list.sort((a, b) => {
        const aNeighbors = (neighborIds.get(a.id) ?? []).filter(
          (nid) => (colIndexMap.get(model.nodeById.get(nid)?.column ?? 'target') ?? 99) < ci,
        );
        const bNeighbors = (neighborIds.get(b.id) ?? []).filter(
          (nid) => (colIndexMap.get(model.nodeById.get(nid)?.column ?? 'target') ?? 99) < ci,
        );
        const avgA =
          aNeighbors.length > 0
            ? aNeighbors.reduce((s, nid) => s + (rowIndex.get(nid) ?? 0), 0) / aNeighbors.length
            : (rowIndex.get(a.id) ?? 0);
        const avgB =
          bNeighbors.length > 0
            ? bNeighbors.reduce((s, nid) => s + (rowIndex.get(nid) ?? 0), 0) / bNeighbors.length
            : (rowIndex.get(b.id) ?? 0);
        if (Math.abs(avgA - avgB) > 0.01) return avgA - avgB;
        return a.id.localeCompare(b.id);
      });
      refreshRowIndex();
    }
  }

  const placedNodeMap = new Map<string, PlacedTopoNode>();
  const columnsMeta: ComputedTopologyLayout['columns'] = [];

  if (isCompact) {
    // Vertical stacked layout for narrow viewports (<680px)
    const canvasW = Math.max(320, Math.round(opts.containerWidth - 8));
    const cardW = Math.min(340, canvasW - 32);
    const nodeH = 92;
    const targetH = 74;
    const xPos = Math.round((canvasW - cardW) / 2);
    let cursorY = 20;

    activeColumns.forEach((col, ci) => {
      const items = byCol.get(col.key)!;
      columnsMeta.push({
        key: col.key,
        label: col.label,
        x: xPos,
        y: cursorY,
        count: items.length,
      });
      cursorY += 24;
      for (const n of items) {
        const h = n.kind === 'target' ? targetH : nodeH;
        placedNodeMap.set(n.id, {
          ...n,
          x: xPos,
          y: cursorY,
          width: cardW,
          height: h,
          colIndex: ci,
        });
        cursorY += h + 28;
      }
      cursorY += 22;
    });

    const nodeRects: Rect2D[] = Array.from(placedNodeMap.values()).map((n) => ({
      x: n.x,
      y: n.y,
      w: n.width,
      h: n.height,
    }));

    const edgeDrafts = model.edges.map((edge, idx) => {
      const src = placedNodeMap.get(edge.sourceId)!;
      const dst = placedNodeMap.get(edge.targetId)!;
      const forward = src.y < dst.y;
      const x1 = src.x + src.width / 2 + ((idx % 3) - 1) * 16;
      const y1 = forward ? src.y + src.height : src.y;
      const x2 = dst.x + dst.width / 2 + ((idx % 3) - 1) * 16;
      const y2 = forward ? dst.y : dst.y + dst.height;
      const dy = Math.max(36, Math.abs(y2 - y1) * 0.45);
      const cy1 = forward ? y1 + dy : y1 - dy;
      const cy2 = forward ? y2 - dy : y2 + dy;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${cy1.toFixed(1)} ${x2.toFixed(1)} ${cy2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const pillText = formatHopPillText(edge.hopLatency);
      const strategyBadge = edge.stageStrategy ? lbStrategyLabel(edge.stageStrategy) : '';
      const subText =
        [strategyBadge, opts.showLabels ? edge.portSummary : '']
          .filter(Boolean)
          .join(' · ') || undefined;
      const pillW = Math.max(
        78,
        Math.min(188, Math.ceil(Math.max(estimateTextWidth(pillText), subText ? estimateTextWidth(subText) : 0) + 20)),
      );
      const pillH = subText ? 34 : 22;
      return {
        edge,
        x1,
        y1,
        x2,
        y2,
        d,
        isBypass: false,
        pillText,
        subText,
        pillW,
        pillH,
        sample: (t: number) => cubicPoint(x1, y1, x1, cy1, x2, cy2, x2, y2, t),
      };
    });

    const pills = placePillsOnCurves(
      edgeDrafts.map((ed) => ({
        edge: ed.edge,
        sample: ed.sample,
        text: ed.pillText,
        subText: ed.subText,
        pillW: ed.pillW,
        pillH: ed.pillH,
      })),
      nodeRects,
    );

    const edges: PlacedTopoEdge[] = edgeDrafts.map((ed, i) => ({
      ...ed.edge,
      x1: ed.x1,
      y1: ed.y1,
      x2: ed.x2,
      y2: ed.y2,
      d: ed.d,
      isBypass: ed.isBypass,
      pill: pills[i],
    }));

    return {
      width: canvasW,
      height: Math.max(300, cursorY + 16),
      isCompact: true,
      columns: columnsMeta,
      nodes: Array.from(placedNodeMap.values()),
      edges,
    };
  }

  // Horizontal multi-column DAG layout
  const colCount = Math.max(2, activeColumns.length);
  const nodeW =
    colCount >= 7 ? 190 : colCount >= 5 ? 212 : colCount >= 4 ? 226 : colCount === 3 ? 242 : 262;
  const targetW =
    colCount >= 7 ? 176 : colCount >= 5 ? 194 : colCount >= 4 ? 204 : colCount === 3 ? 220 : 240;
  const nodeH = 98;
  const targetH = 78;
  const rowGap = 28;
  const topPad = 56;
  const sidePad = 34;

  const totalCardsW = activeColumns.reduce(
    (sum, c) => sum + (c.key === 'target' ? targetW : nodeW),
    0,
  );
  const naturalMinW = sidePad * 2 + totalCardsW + 115 * Math.max(1, colCount - 1);
  const baseMinW = colCount >= 5 ? 1480 : colCount >= 4 ? 1240 : colCount === 3 ? 980 : 760;
  const minWidth = Math.max(baseMinW, naturalMinW);
  const targetCanvasW = Math.max(minWidth, Math.round(opts.containerWidth || minWidth));
  const colGap = Math.max(115, (targetCanvasW - sidePad * 2 - totalCardsW) / Math.max(1, colCount - 1));

  let cursorX = sidePad;
  activeColumns.forEach((col, ci) => {
    const items = byCol.get(col.key)!;
    const w = col.key === 'target' ? targetW : nodeW;
    const h = col.key === 'target' ? targetH : nodeH;
    columnsMeta.push({
      key: col.key,
      label: col.label,
      x: Math.round(cursorX),
      y: 26,
      count: items.length,
    });

    items.forEach((n, rIdx) => {
      const defaultX = Math.round(cursorX);
      const defaultY = topPad + rIdx * (h + rowGap);
      const custom = opts.customPositions[n.id];
      placedNodeMap.set(n.id, {
        ...n,
        x: custom ? Math.round(custom.x) : defaultX,
        y: custom ? Math.round(custom.y) : defaultY,
        width: w,
        height: h,
        colIndex: ci,
      });
    });

    cursorX += w + colGap;
  });

  // Compute port offsets along source right edges and target left edges so parallel/shared
  // edges fan cleanly without bunching at one center pixel.
  const outgoingByNode = new Map<string, TopoEdge[]>();
  const incomingByNode = new Map<string, TopoEdge[]>();
  for (const e of model.edges) {
    const outArr = outgoingByNode.get(e.sourceId) ?? [];
    outArr.push(e);
    outgoingByNode.set(e.sourceId, outArr);

    const inArr = incomingByNode.get(e.targetId) ?? [];
    inArr.push(e);
    incomingByNode.set(e.targetId, inArr);
  }

  const outPortY = new Map<string, number>();
  for (const [nid, list] of outgoingByNode.entries()) {
    const node = placedNodeMap.get(nid)!;
    const sorted = [...list].sort((a, b) => {
      const ya = placedNodeMap.get(a.targetId)?.y ?? 0;
      const yb = placedNodeMap.get(b.targetId)?.y ?? 0;
      if (ya !== yb) return ya - yb;
      return a.id.localeCompare(b.id);
    });
    const span = Math.min(node.height * 0.62, Math.max(0, (sorted.length - 1) * 14));
    const center = node.y + node.height / 2;
    sorted.forEach((e, idx) => {
      const ratio = sorted.length <= 1 ? 0 : idx / (sorted.length - 1) - 0.5;
      outPortY.set(e.id, center + ratio * span);
    });
  }

  const inPortY = new Map<string, number>();
  for (const [nid, list] of incomingByNode.entries()) {
    const node = placedNodeMap.get(nid)!;
    const sorted = [...list].sort((a, b) => {
      const ya = placedNodeMap.get(a.sourceId)?.y ?? 0;
      const yb = placedNodeMap.get(b.sourceId)?.y ?? 0;
      if (ya !== yb) return ya - yb;
      return a.id.localeCompare(b.id);
    });
    const span = Math.min(node.height * 0.62, Math.max(0, (sorted.length - 1) * 14));
    const center = node.y + node.height / 2;
    sorted.forEach((e, idx) => {
      const ratio = sorted.length <= 1 ? 0 : idx / (sorted.length - 1) - 0.5;
      inPortY.set(e.id, center + ratio * span);
    });
  }

  const allPlacedNodes = Array.from(placedNodeMap.values());
  const nodeRects: Rect2D[] = allPlacedNodes.map((n) => ({
    x: n.x,
    y: n.y,
    w: n.width,
    h: n.height,
  }));

  let bottomClearance = allPlacedNodes.reduce((m, n) => Math.max(m, n.y + n.height), 180) + 34;
  let topClearance = Math.min(topPad - 20, ...allPlacedNodes.map((n) => n.y - 26));
  let bypassLaneTopCount = 0;
  let bypassLaneBottomCount = 0;

  const edgePrelim = model.edges.map((edge) => {
    const src = placedNodeMap.get(edge.sourceId)!;
    const dst = placedNodeMap.get(edge.targetId)!;
    const x1 = src.x + src.width;
    const y1 = outPortY.get(edge.id) ?? src.y + src.height / 2;
    const x2 = dst.x;
    const y2 = inPortY.get(edge.id) ?? dst.y + dst.height / 2;

    const minX = Math.min(x1, x2) + 6;
    const maxX = Math.max(x1, x2) - 6;
    const minY = Math.min(y1, y2) - 18;
    const maxY = Math.max(y1, y2) + 18;

    const blockers = allPlacedNodes.filter(
      (n) =>
        n.id !== src.id &&
        n.id !== dst.id &&
        n.x < maxX &&
        n.x + n.width > minX &&
        n.y < maxY &&
        n.y + n.height > minY,
    );

    let bypassY: number | undefined;
    let bypassLaneIdx = 0;
    if (blockers.length > 0 || x2 <= x1 + 20) {
      const avgSrcDstY = (y1 + y2) / 2;
      const blockerAvgY =
        blockers.length > 0
          ? blockers.reduce((s, b) => s + b.y + b.height / 2, 0) / blockers.length
          : avgSrcDstY;
      if (avgSrcDstY <= blockerAvgY && blockers.length > 0) {
        const minBlockerTop = Math.min(...blockers.map((b) => b.y));
        bypassLaneIdx = bypassLaneTopCount;
        bypassY = Math.min(topClearance, minBlockerTop - 26) - bypassLaneTopCount * 24;
        bypassLaneTopCount += 1;
        topClearance = Math.min(topClearance, bypassY - 14);
      } else {
        const maxBlockerBot =
          blockers.length > 0 ? Math.max(...blockers.map((b) => b.y + b.height)) : bottomClearance - 10;
        bypassLaneIdx = bypassLaneBottomCount;
        bypassY = Math.max(bottomClearance, maxBlockerBot + 26) + bypassLaneBottomCount * 24;
        bypassLaneBottomCount += 1;
        bottomClearance = Math.max(bottomClearance, bypassY + 28);
      }
    }

    return {
      edge,
      src,
      dst,
      x1,
      y1,
      x2,
      y2,
      bypassY,
      bypassLaneIdx,
      colPairKey: `${src.colIndex}->${dst.colIndex}`,
    };
  });

  // Stagger vertical orthogonal midX across parallel non-bypass edges that change Y
  // so vertical bus segments do not overlap cleanly.
  const orthoPairCounts = new Map<string, number>();
  for (const item of edgePrelim) {
    if (item.bypassY === undefined && Math.abs(item.y2 - item.y1) > 1) {
      orthoPairCounts.set(item.colPairKey, (orthoPairCounts.get(item.colPairKey) ?? 0) + 1);
    }
  }
  const orthoPairSeen = new Map<string, number>();

  const edgeDrafts = edgePrelim.map((item) => {
    const { edge, x1, y1, x2, y2, bypassY, bypassLaneIdx, colPairKey } = item;
    const dx = Math.max(70, Math.abs(x2 - x1));
    let d = '';
    let sample: (t: number) => Point2D;

    if (bypassY !== undefined) {
      if (opts.curveStyle === 'orthogonal') {
        const laneOffset = Math.min(28, bypassLaneIdx * 8);
        const elbowOut = x1 + 22 + laneOffset;
        const elbowIn = x2 - 22 - laneOffset;
        const pts: Point2D[] = [
          { x: x1, y: y1 },
          { x: elbowOut, y: y1 },
          { x: elbowOut, y: bypassY },
          { x: elbowIn, y: bypassY },
          { x: elbowIn, y: y2 },
          { x: x2, y: y2 },
        ];
        d = buildRoundedOrthoPath(pts, 4);
        sample = (t) => samplePolyline(pts, t);
      } else {
        const cx1 = x1 + dx * 0.25;
        const cx2 = x2 - dx * 0.25;
        d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${bypassY.toFixed(1)} ${cx2.toFixed(1)} ${bypassY.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        sample = (t) => cubicPoint(x1, y1, cx1, bypassY, cx2, bypassY, x2, y2, t);
      }
    } else if (opts.curveStyle === 'orthogonal') {
      const baseMidX = (x1 + x2) / 2;
      let midX = baseMidX;
      if (Math.abs(y2 - y1) > 1) {
        const count = orthoPairCounts.get(colPairKey) ?? 1;
        const rank = orthoPairSeen.get(colPairKey) ?? 0;
        orthoPairSeen.set(colPairKey, rank + 1);
        const offset = (rank - (count - 1) / 2) * 10;
        const minMid = Math.min(x1 + 24, baseMidX);
        const maxMid = Math.max(x2 - 24, baseMidX);
        midX = Math.max(minMid, Math.min(maxMid, baseMidX + offset));
      }
      const pts: Point2D[] = [
        { x: x1, y: y1 },
        { x: midX, y: y1 },
        { x: midX, y: y2 },
        { x: x2, y: y2 },
      ];
      d = buildRoundedOrthoPath(pts, 4);
      sample = (t) => samplePolyline(pts, t);
    } else {
      const cx1 = x1 + dx * 0.44;
      const cx2 = x2 - dx * 0.44;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${y1.toFixed(1)} ${cx2.toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      sample = (t) => cubicPoint(x1, y1, cx1, y1, cx2, y2, x2, y2, t);
    }

    const pillText = formatHopPillText(edge.hopLatency);
    const strategyBadge = edge.stageStrategy ? lbStrategyLabel(edge.stageStrategy) : '';
    const subText =
      [strategyBadge, opts.showLabels ? edge.portSummary : '']
        .filter(Boolean)
        .join(' · ') || undefined;
    const pillW = Math.max(
      76,
      Math.min(
        192,
        Math.ceil(
          Math.max(estimateTextWidth(pillText), subText ? estimateTextWidth(subText) : 0) + 20,
        ),
      ),
    );
    const pillH = subText ? 34 : 22;

    return {
      edge,
      x1,
      y1,
      x2,
      y2,
      d,
      isBypass: bypassY !== undefined,
      pillText,
      subText,
      pillW,
      pillH,
      sample,
    };
  });

  const pills = placePillsOnCurves(
    edgeDrafts.map((ed) => ({
      edge: ed.edge,
      sample: ed.sample,
      text: ed.pillText,
      subText: ed.subText,
      pillW: ed.pillW,
      pillH: ed.pillH,
    })),
    nodeRects,
  );

  // If any top bypass arc pushed above y=12, normalize vertical shift cleanly when no custom drag overrides exist.
  const minContentY = Math.min(
    18,
    ...allPlacedNodes.map((n) => n.y - 34),
    ...pills.map((p) => p.y - p.height / 2 - 10),
    topClearance,
  );
  const shiftY = minContentY < 14 ? Math.ceil(14 - minContentY) : 0;

  let maxRight = Math.max(targetCanvasW, Math.ceil(cursorX - colGap + sidePad));
  let maxBottom = 260;

  const finalNodes: PlacedTopoNode[] = allPlacedNodes.map((n) => {
    const ny = n.y + shiftY;
    maxRight = Math.max(maxRight, n.x + n.width + sidePad);
    maxBottom = Math.max(maxBottom, ny + n.height + 36);
    return { ...n, y: ny };
  });

  const finalCols = columnsMeta.map((c) => ({ ...c, y: c.y + shiftY }));

  const finalEdges: PlacedTopoEdge[] = edgeDrafts.map((ed, i) => {
    const pill = pills[i];
    const shiftedPill: PlacedTopoPill = { ...pill, y: pill.y + shiftY };
    maxBottom = Math.max(maxBottom, shiftedPill.y + shiftedPill.height / 2 + 24);
    if (shiftY === 0) {
      return {
        ...ed.edge,
        x1: ed.x1,
        y1: ed.y1,
        x2: ed.x2,
        y2: ed.y2,
        d: ed.d,
        isBypass: ed.isBypass,
        pill: shiftedPill,
      };
    }
    // Re-shift path strings if top bypass arcs required extra top headroom.
    const y1s = ed.y1 + shiftY;
    const y2s = ed.y2 + shiftY;
    const shiftedD = ed.d.replace(
      /([MCLQ])\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?))?(?:\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?))?/g,
      (_m, cmd, xA, yA, xB, yB, xC, yC) => {
        const p1 = `${xA} ${(Number(yA) + shiftY).toFixed(1)}`;
        if (xB === undefined) return `${cmd} ${p1}`;
        const p2 = `${xB} ${(Number(yB) + shiftY).toFixed(1)}`;
        if (xC === undefined) return `${cmd} ${p1} ${p2}`;
        const p3 = `${xC} ${(Number(yC) + shiftY).toFixed(1)}`;
        return `${cmd} ${p1} ${p2} ${p3}`;
      },
    );
    return {
      ...ed.edge,
      x1: ed.x1,
      y1: y1s,
      x2: ed.x2,
      y2: y2s,
      d: shiftedD,
      isBypass: ed.isBypass,
      pill: shiftedPill,
    };
  });

  maxBottom = Math.max(maxBottom, bottomClearance + shiftY);

  return {
    width: Math.ceil(maxRight),
    height: Math.ceil(maxBottom),
    isCompact: false,
    columns: finalCols,
    nodes: finalNodes,
    edges: finalEdges,
  };
}
