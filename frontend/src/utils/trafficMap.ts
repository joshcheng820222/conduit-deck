import type {
  ForwardRule,
  HopLatencyReport,
  LoadBalanceStrategy,
  NodeLiveRate,
  NodeRuleLiveRate,
  NodeView,
  RuleHopEndpoint,
  RuleLiveRate,
  RuleTarget,
} from '../api/types';
import {
  isLoopbackOrLinkLocalHost,
  isPrivateOrLoopbackHost,
  resolveGeoFromText,
  type ResolvedNodeGeo,
} from './geo';
import { resolveHopLatency, worstLatencyStatus, type LatencyStatus } from './latency';
import { getEnabledStageNodes, getRuleStages, type ResolvedRuleStage } from './ruleHops';

export interface MapEndpoint {
  key: string;
  kind: 'node' | 'origin' | 'target';
  node?: NodeView;
  nodeId?: number;
  label: string;
  cityName: string;
  enName: string;
  flag: string;
  lat: number;
  lon: number;
  online: boolean;
  uploadBps: number;
  downloadBps: number;
  totalBps: number;
  targetHosts?: string[];
}

export const CN_DIRECT_ORIGIN = {
  key: 'origin:cn-direct',
  label: '中国直连',
  cityName: '中国直连',
  enName: 'China Direct',
  flag: '🇨🇳',
  lat: 34.26,
  lon: 108.94,
} as const;

export interface AggregatedArc {
  key: string;
  fromKey: string;
  toKey: string;
  fromNodeId?: number;
  toNodeId?: number;
  ruleIds: number[];
  ruleNames: string[];
  enabledCount: number;
  uploadBps: number;
  downloadBps: number;
  totalBps: number;
  worstStatus: LatencyStatus;
  displayMs: number | null;
  lossPct: number;
  bowSign: 1 | -1;
}

export interface StageRate {
  upload_bps: number;
  download_bps: number;
}

export interface ActiveRuleStage {
  st: ResolvedRuleStage;
  eps: RuleHopEndpoint[];
}

const ZERO_RATE: StageRate = { upload_bps: 0, download_bps: 0 };

function toNonNegInt(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
}

function allocateProportionalIntegers(total: number, weights: number[]): number[] {
  const t = toNonNegInt(total);
  const wClean = weights.map(toNonNegInt);
  const out = Array<number>(wClean.length).fill(0);
  if (t === 0 || wClean.length === 0) return out;

  const wSum = wClean.reduce((acc, w) => acc + BigInt(w), 0n);
  if (wSum === 0n) return out;

  const tBig = BigInt(t);
  let floorSum = 0;
  const remainders: Array<{ idx: number; weight: number; rem: bigint }> = [];

  for (let i = 0; i < wClean.length; i += 1) {
    const w = wClean[i];
    if (w <= 0) continue;
    const prod = tBig * BigInt(w);
    const fl = Number(prod / wSum);
    out[i] = fl;
    floorSum += fl;
    remainders.push({ idx: i, weight: w, rem: prod % wSum });
  }

  remainders.sort(
    (a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : b.weight - a.weight || a.idx - b.idx),
  );
  const leftover = t - floorSum;
  for (let k = 0; k < leftover && k < remainders.length; k += 1) {
    out[remainders[k].idx] += 1;
  }
  return out;
}

function allocateStageTransitionDirection(
  fromVals: number[],
  toVals: number[],
  toStageHasAnyTraffic: boolean,
): number[][] {
  const m = fromVals.length;
  const n = toVals.length;
  if (m === 0 || n === 0) return [];

  const f = fromVals.map(toNonNegInt);
  const t = toVals.map(toNonNegInt);

  if (m === 1 && n === 1) {
    return [[toStageHasAnyTraffic ? t[0] : f[0]]];
  }
  if (m === 1 && n > 1) {
    return [t.map((v) => v)];
  }
  if (m > 1 && n === 1) {
    return f.map((v) => [v]);
  }

  const fromSum = f.reduce((acc, v) => acc + v, 0);
  const toSum = t.reduce((acc, v) => acc + v, 0);
  const matrix = Array.from({ length: m }, () => Array<number>(n).fill(0));
  if (fromSum === 0 || toSum === 0) {
    return matrix;
  }

  const colTarget = allocateProportionalIntegers(fromSum, t);
  const toSumBig = BigInt(toSum);
  const rowUsed = Array<number>(m).fill(0);
  const colUsed = Array<number>(n).fill(0);
  const cells: Array<{ i: number; j: number; toW: number; rem: bigint }> = [];

  for (let i = 0; i < m; i += 1) {
    if (f[i] <= 0) continue;
    for (let j = 0; j < n; j += 1) {
      if (t[j] <= 0) continue;
      const num = BigInt(f[i]) * BigInt(t[j]);
      const fl = Number(num / toSumBig);
      matrix[i][j] = fl;
      rowUsed[i] += fl;
      colUsed[j] += fl;
      cells.push({ i, j, toW: t[j], rem: num % toSumBig });
    }
  }

  const rowDeficit = f.map((val, i) => val - rowUsed[i]);
  const colDeficit = colTarget.map((val, j) => val - colUsed[j]);

  cells.sort(
    (a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : b.toW - a.toW || a.i - b.i || a.j - b.j),
  );

  for (const cell of cells) {
    if (rowDeficit[cell.i] > 0 && colDeficit[cell.j] > 0) {
      matrix[cell.i][cell.j] += 1;
      rowDeficit[cell.i] -= 1;
      colDeficit[cell.j] -= 1;
    }
  }

  for (let i = 0; i < m; i += 1) {
    while (rowDeficit[i] > 0) {
      let bestJ = -1;
      for (let j = 0; j < n; j += 1) {
        if (t[j] > 0 && colDeficit[j] > 0 && (bestJ === -1 || colDeficit[j] > colDeficit[bestJ])) {
          bestJ = j;
        }
      }
      if (bestJ === -1) break;
      matrix[i][bestJ] += 1;
      rowDeficit[i] -= 1;
      colDeficit[bestJ] -= 1;
    }
  }

  return matrix;
}

export function allocateStageTransitionRates(
  fromRates: StageRate[],
  toRates: StageRate[],
): StageRate[][] {
  const toStageHasAnyTraffic = toRates.some(
    (r) => toNonNegInt(r.upload_bps) + toNonNegInt(r.download_bps) > 0,
  );
  const upMatrix = allocateStageTransitionDirection(
    fromRates.map((r) => r.upload_bps),
    toRates.map((r) => r.upload_bps),
    toStageHasAnyTraffic,
  );
  const downMatrix = allocateStageTransitionDirection(
    fromRates.map((r) => r.download_bps),
    toRates.map((r) => r.download_bps),
    toStageHasAnyTraffic,
  );

  return upMatrix.map((upRow, i) =>
    upRow.map((upload_bps, j) => ({
      upload_bps,
      download_bps: downMatrix[i]?.[j] ?? 0,
    })),
  );
}

function splitEvenly(total: number, count: number): number[] {
  if (count <= 0 || total <= 0) {
    return Array<number>(Math.max(0, count)).fill(0);
  }
  const base = Math.floor(total / count);
  const rem = total % count;
  return Array.from({ length: count }, (_, idx) => base + (idx < rem ? 1 : 0));
}

function allocateRatesOverIndices(
  length: number,
  indices: number[],
  rate: StageRate,
): StageRate[] {
  const out = Array.from({ length }, () => ({ ...ZERO_RATE }));
  if (indices.length === 0) return out;
  const ups = splitEvenly(rate.upload_bps, indices.length);
  const downs = splitEvenly(rate.download_bps, indices.length);
  indices.forEach((targetIdx, pos) => {
    out[targetIdx] = { upload_bps: ups[pos], download_bps: downs[pos] };
  });
  return out;
}

export function buildUniqueNodeIpIndex(nodes: NodeView[]): Map<string, number> {
  const ipOwners = new Map<string, Set<number>>();

  const registerNodeIp = (raw: string | undefined, nodeId: number) => {
    if (!raw) return;
    const clean = raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (isLoopbackOrLinkLocalHost(clean)) return;
    let owners = ipOwners.get(clean);
    if (!owners) {
      owners = new Set<number>();
      ipOwners.set(clean, owners);
    }
    owners.add(nodeId);
  };

  for (const n of nodes) {
    registerNodeIp(n.public_ip, n.id);
    registerNodeIp(n.private_ip, n.id);
    for (const iface of n.interfaces) {
      registerNodeIp(iface.ipv4, n.id);
    }
  }

  const ipToNodeId = new Map<string, number>();
  for (const [ip, owners] of ipOwners.entries()) {
    if (owners.size === 1) {
      const sole = owners.values().next().value;
      if (sole !== undefined) {
        ipToNodeId.set(ip, sole);
      }
    }
  }
  return ipToNodeId;
}

/**
 * Attribute a rule's live rate across each enabled stage.
 * Single-node stages always take the rule rate; multi-node stages use measured per-node
 * rates when available, return zero when node_rule_rates telemetry exists but shows no
 * measured rate for that stage (never guessing eps[0]), and only fall back cleanly
 * by strategy when legacy backends omit node_rule_rates.
 */
export function resolveRuleStageRates({
  rule,
  activeByStage,
  nodeById,
  ruleRate,
  nodeRuleRateMap,
  hasNodeRuleTelemetry,
}: {
  rule: ForwardRule;
  activeByStage: ActiveRuleStage[];
  nodeById: Map<number, NodeView>;
  ruleRate: RuleLiveRate | undefined;
  nodeRuleRateMap: Map<string, NodeRuleLiveRate>;
  hasNodeRuleTelemetry: boolean;
}): StageRate[][] {
  return activeByStage.map(({ st, eps }) => {
    if (!rule.enabled) {
      return eps.map(() => ({ ...ZERO_RATE }));
    }

    const measured = eps.map((ep) => nodeRuleRateMap.get(`${ep.node_id}:${rule.id}`));
    const measuredTotal = measured.reduce(
      (acc, r) => acc + (r ? r.upload_bps + r.download_bps : 0),
      0,
    );
    if (measuredTotal > 0) {
      return measured.map((r) => ({
        upload_bps: r?.upload_bps ?? 0,
        download_bps: r?.download_bps ?? 0,
      }));
    }

    if (!ruleRate || (ruleRate.upload_bps === 0 && ruleRate.download_bps === 0)) {
      return eps.map(() => ({ ...ZERO_RATE }));
    }
    if (eps.length === 1) {
      return [{ upload_bps: ruleRate.upload_bps, download_bps: ruleRate.download_bps }];
    }

    if (hasNodeRuleTelemetry) {
      return eps.map(() => ({ ...ZERO_RATE }));
    }

    const onlineIndices = eps.reduce<number[]>((acc, ep, idx) => {
      if (nodeById.get(ep.node_id)?.online !== false) {
        acc.push(idx);
      }
      return acc;
    }, []);

    switch (st.strategy) {
      case 'first': {
        const primaryAlive = nodeById.get(eps[0].node_id)?.online !== false;
        return primaryAlive
          ? allocateRatesOverIndices(eps.length, [0], ruleRate)
          : eps.map(() => ({ ...ZERO_RATE }));
      }
      case 'round_robin':
        return allocateRatesOverIndices(eps.length, onlineIndices, ruleRate);
      case 'failover':
      case 'smart':
      default:
        return onlineIndices.length === 1
          ? allocateRatesOverIndices(eps.length, onlineIndices, ruleRate)
          : eps.map(() => ({ ...ZERO_RATE }));
    }
  });
}

export function resolveSelectedNodeRuleBps({
  rule,
  nodeId,
  nodeById,
  ruleRate,
  nodeRuleRateMap,
  hasNodeRuleTelemetry,
  ipToNodeId,
}: {
  rule: ForwardRule;
  nodeId: number;
  nodeById: Map<number, NodeView>;
  ruleRate: RuleLiveRate | undefined;
  nodeRuleRateMap: Map<string, NodeRuleLiveRate>;
  hasNodeRuleTelemetry: boolean;
  ipToNodeId?: Map<string, number>;
}): number {
  const activeByStage: ActiveRuleStage[] = getRuleStages(rule)
    .map((st) => ({ st, eps: getEnabledStageNodes(st) }))
    .filter((s) => s.eps.length > 0);
  if (activeByStage.length === 0) return 0;

  let stageIdx = -1;
  let epIdx = -1;
  for (let s = 0; s < activeByStage.length; s += 1) {
    const idx = activeByStage[s].eps.findIndex((ep) => ep.node_id === nodeId);
    if (idx >= 0) {
      stageIdx = s;
      epIdx = idx;
      break;
    }
  }

  if (stageIdx >= 0 && epIdx >= 0) {
    const stageRates = resolveRuleStageRates({
      rule,
      activeByStage,
      nodeById,
      ruleRate,
      nodeRuleRateMap,
      hasNodeRuleTelemetry,
    });
    const matched = stageRates[stageIdx]?.[epIdx];
    return matched ? matched.upload_bps + matched.download_bps : 0;
  }

  if (!rule.enabled) return 0;
  const enabledTargets = rule.targets.filter((t) => t.enabled);
  if (enabledTargets.length === 0) return 0;

  const resolvedIpMap = ipToNodeId ?? buildUniqueNodeIpIndex(Array.from(nodeById.values()));
  const targetMatchesNode = (target: RuleTarget): boolean => {
    if (target.landing_node_id === nodeId) return true;
    if (target.landing_node_id !== undefined && target.landing_node_id !== null) {
      return false;
    }
    const cleanHost = target.host.trim().replace(/^\[|\]$/g, '').toLowerCase();
    return resolvedIpMap.get(cleanHost) === nodeId;
  };
  if (!enabledTargets.some(targetMatchesNode)) return 0;

  const stageRates = resolveRuleStageRates({
    rule,
    activeByStage,
    nodeById,
    ruleRate,
    nodeRuleRateMap,
    hasNodeRuleTelemetry,
  });
  const lastStageIdx = activeByStage.length - 1;
  const lastEps = activeByStage[lastStageIdx].eps;
  const lastRates = stageRates[lastStageIdx];

  let totalBps = 0;
  lastEps.forEach((leafEp, leafIdx) => {
    if (leafEp.node_id === nodeId) return;
    const leafRate = lastRates[leafIdx] ?? ZERO_RATE;
    const targetRates = allocateOutboundTargetRates({
      targets: enabledTargets,
      strategy: rule.load_balance_strategy,
      leafRate,
      ipToNodeId: resolvedIpMap,
      nodeById,
    });
    enabledTargets.forEach((target, targetIdx) => {
      if (targetMatchesNode(target)) {
        const tr = targetRates[targetIdx];
        if (tr) {
          totalBps += tr.upload_bps + tr.download_bps;
        }
      }
    });
  });
  return totalBps;
}

function isTargetNodeOffline(
  target: RuleTarget,
  ipToNodeId: Map<string, number>,
  nodeById: Map<number, NodeView>,
): boolean {
  const cleanHost = target.host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const matchedNodeId = target.landing_node_id ?? ipToNodeId.get(cleanHost);
  return matchedNodeId !== undefined && nodeById.get(matchedNodeId)?.online === false;
}

/**
 * Attribute a leaf node's live rate across all enabled targets BEFORE filtering
 * unmapped/private hosts so unresolvable primary targets never leak rate onto standbys.
 */
export function allocateOutboundTargetRates({
  targets,
  strategy,
  leafRate,
  ipToNodeId,
  nodeById,
}: {
  targets: RuleTarget[];
  strategy: LoadBalanceStrategy;
  leafRate: StageRate;
  ipToNodeId: Map<string, number>;
  nodeById: Map<number, NodeView>;
}): StageRate[] {
  if (targets.length === 0 || (leafRate.upload_bps === 0 && leafRate.download_bps === 0)) {
    return targets.map(() => ({ ...ZERO_RATE }));
  }

  const activeIndices = targets.reduce<number[]>((acc, target, idx) => {
    if (!isTargetNodeOffline(target, ipToNodeId, nodeById)) {
      acc.push(idx);
    }
    return acc;
  }, []);

  if (targets.length === 1) {
    return activeIndices.length === 1
      ? [{ upload_bps: leafRate.upload_bps, download_bps: leafRate.download_bps }]
      : [{ ...ZERO_RATE }];
  }

  switch (strategy) {
    case 'first': {
      const primaryAlive = !isTargetNodeOffline(targets[0], ipToNodeId, nodeById);
      return primaryAlive
        ? allocateRatesOverIndices(targets.length, [0], leafRate)
        : targets.map(() => ({ ...ZERO_RATE }));
    }
    case 'round_robin':
      return allocateRatesOverIndices(targets.length, activeIndices, leafRate);
    case 'failover':
    case 'smart':
    default:
      return activeIndices.length === 1
        ? allocateRatesOverIndices(targets.length, activeIndices, leafRate)
        : targets.map(() => ({ ...ZERO_RATE }));
  }
}

export function buildTrafficMapGraph({
  nodes,
  rules,
  nodeGeoMap,
  nodeRateMap,
  ruleRateMap,
  nodeRuleRateMap,
  hasNodeRuleTelemetry,
  hopLatencies,
  hopIndex,
}: {
  nodes: NodeView[];
  rules: ForwardRule[];
  nodeGeoMap: Map<number, ResolvedNodeGeo | null>;
  nodeRateMap: Map<number, NodeLiveRate>;
  ruleRateMap: Map<number, RuleLiveRate>;
  nodeRuleRateMap: Map<string, NodeRuleLiveRate>;
  hasNodeRuleTelemetry: boolean;
  hopLatencies: HopLatencyReport[];
  hopIndex: Map<string, HopLatencyReport>;
}): { endpoints: MapEndpoint[]; arcs: AggregatedArc[]; maxArcBps: number } {
  const endpointMap = new Map<string, MapEndpoint>();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const ipToNodeId = buildUniqueNodeIpIndex(nodes);

  for (const n of nodes) {
    const geo = nodeGeoMap.get(n.id);
    if (!geo) continue;
    const rate = nodeRateMap.get(n.id);
    const up = rate?.upload_bps ?? 0;
    const down = rate?.download_bps ?? 0;
    endpointMap.set(`node:${n.id}`, {
      key: `node:${n.id}`,
      kind: 'node',
      node: n,
      nodeId: n.id,
      label: n.name,
      cityName: geo.name,
      enName: geo.enName,
      flag: geo.flag,
      lat: geo.lat,
      lon: geo.lon,
      online: n.online,
      uploadBps: up,
      downloadBps: down,
      totalBps: up + down,
    });
  }

  const ensureCnDirectOrigin = (): MapEndpoint => {
    let origin = endpointMap.get(CN_DIRECT_ORIGIN.key);
    if (!origin) {
      origin = {
        key: CN_DIRECT_ORIGIN.key,
        kind: 'origin',
        label: CN_DIRECT_ORIGIN.label,
        cityName: CN_DIRECT_ORIGIN.cityName,
        enName: CN_DIRECT_ORIGIN.enName,
        flag: CN_DIRECT_ORIGIN.flag,
        lat: CN_DIRECT_ORIGIN.lat,
        lon: CN_DIRECT_ORIGIN.lon,
        online: true,
        uploadBps: 0,
        downloadBps: 0,
        totalBps: 0,
      };
      endpointMap.set(CN_DIRECT_ORIGIN.key, origin);
    }
    return origin;
  };

  interface ArcAccum {
    fromKey: string;
    toKey: string;
    fromNodeId?: number;
    toNodeId?: number;
    ruleIds: number[];
    ruleNames: string[];
    enabledCount: number;
    uploadBps: number;
    downloadBps: number;
    statuses: LatencyStatus[];
    worstRttMs: number | null;
    worstLossPct: number;
  }

  const arcMap = new Map<string, ArcAccum>();

  const addDirectedHop = (
    fromKey: string,
    toKey: string,
    rule: ForwardRule,
    fromNodeId: number | undefined,
    toNodeId: number | undefined,
    targetStr: string | undefined,
    hopUploadBps: number,
    hopDownloadBps: number,
  ) => {
    if (fromKey === toKey) return;
    const epA = endpointMap.get(fromKey);
    const epB = endpointMap.get(toKey);
    if (!epA || !epB) return;

    const pairKey = `${fromKey}->${toKey}`;
    let acc = arcMap.get(pairKey);
    if (!acc) {
      acc = {
        fromKey,
        toKey,
        fromNodeId,
        toNodeId,
        ruleIds: [],
        ruleNames: [],
        enabledCount: 0,
        uploadBps: 0,
        downloadBps: 0,
        statuses: [],
        worstRttMs: null,
        worstLossPct: 0,
      };
      arcMap.set(pairKey, acc);
    }

    if (!acc.ruleIds.includes(rule.id)) {
      acc.ruleIds.push(rule.id);
      acc.ruleNames.push(rule.name);
      if (rule.enabled) {
        acc.enabledCount += 1;
        acc.uploadBps += hopUploadBps;
        acc.downloadBps += hopDownloadBps;
      }
    }

    if (fromNodeId !== undefined) {
      const lat = resolveHopLatency({
        hopLatencies,
        hopIndex,
        rules,
        rule,
        fromNodeId,
        toNodeId,
        target: targetStr,
      });
      if (lat.status !== 'unknown') {
        acc.statuses.push(lat.status);
        if (lat.displayMs !== null) {
          acc.worstRttMs =
            acc.worstRttMs === null ? lat.displayMs : Math.max(acc.worstRttMs, lat.displayMs);
        }
        acc.worstLossPct = Math.max(acc.worstLossPct, lat.lossPct);
      }
    }
  };

  for (const rule of rules) {
    const activeByStage: ActiveRuleStage[] = getRuleStages(rule)
      .map((st) => ({ st, eps: getEnabledStageNodes(st) }))
      .filter((s) => s.eps.length > 0);
    if (activeByStage.length === 0) continue;

    const ruleRate = rule.enabled ? ruleRateMap.get(rule.id) : undefined;
    const stageRates = resolveRuleStageRates({
      rule,
      activeByStage,
      nodeById,
      ruleRate,
      nodeRuleRateMap,
      hasNodeRuleTelemetry,
    });

    // Synthesize inbound China Direct origin arc when an overseas node serves as entry
    // for an overseas_direct node or a single-hop direct rule.
    const firstStageEps = activeByStage[0].eps;
    const firstStageRates = stageRates[0];
    firstStageEps.forEach((entryEp, entryIdx) => {
      const entryNode = nodeById.get(entryEp.node_id);
      const entryGeo = nodeGeoMap.get(entryEp.node_id);
      if (!entryNode || !entryGeo || entryGeo.countryCode === 'CN') return;
      if (entryNode.role !== 'overseas_direct' && activeByStage.length > 1) return;

      const entryHopRate = firstStageRates[entryIdx] ?? ZERO_RATE;
      const origin = ensureCnDirectOrigin();
      origin.uploadBps += entryHopRate.upload_bps;
      origin.downloadBps += entryHopRate.download_bps;
      origin.totalBps = origin.uploadBps + origin.downloadBps;

      addDirectedHop(
        CN_DIRECT_ORIGIN.key,
        `node:${entryEp.node_id}`,
        rule,
        undefined,
        entryEp.node_id,
        undefined,
        entryHopRate.upload_bps,
        entryHopRate.download_bps,
      );
    });

    // Inter-node hops across rule stages
    for (let sIdx = 0; sIdx < activeByStage.length - 1; sIdx += 1) {
      const fromEps = activeByStage[sIdx].eps;
      const toEps = activeByStage[sIdx + 1].eps;
      const fromRates = stageRates[sIdx];
      const toRates = stageRates[sIdx + 1];

      const validFrom = fromEps
        .map((ep, idx) => ({ ep, rate: fromRates[idx] ?? ZERO_RATE }))
        .filter(({ ep }) => nodeById.has(ep.node_id));
      const validTo = toEps
        .map((ep, idx) => ({ ep, rate: toRates[idx] ?? ZERO_RATE }))
        .filter(({ ep }) => nodeById.has(ep.node_id));

      const hopMatrix = allocateStageTransitionRates(
        validFrom.map((x) => x.rate),
        validTo.map((x) => x.rate),
      );

      validFrom.forEach(({ ep: fromEp }, i) => {
        validTo.forEach(({ ep: toEp }, j) => {
          const hopRate = hopMatrix[i]?.[j] ?? ZERO_RATE;
          addDirectedHop(
            `node:${fromEp.node_id}`,
            `node:${toEp.node_id}`,
            rule,
            fromEp.node_id,
            toEp.node_id,
            undefined,
            hopRate.upload_bps,
            hopRate.download_bps,
          );
        });
      });
    }

    // Leaf stage -> managed node or external resolved target city
    const lastStageIdx = activeByStage.length - 1;
    const lastEps = activeByStage[lastStageIdx].eps;
    const lastRates = stageRates[lastStageIdx];
    const enabledTargets = rule.targets.filter((t) => t.enabled);

    lastEps.forEach((leafEp, leafIdx) => {
      const leafGeo = nodeGeoMap.get(leafEp.node_id);
      if (!leafGeo) return;
      const leafRate = lastRates[leafIdx] ?? ZERO_RATE;
      const targetRates = allocateOutboundTargetRates({
        targets: enabledTargets,
        strategy: rule.load_balance_strategy,
        leafRate,
        ipToNodeId,
        nodeById,
      });

      interface OutboundHopAcc {
        toKey: string;
        toNodeId?: number;
        hostLabel: string;
        isTargetEndpoint: boolean;
        uploadBps: number;
        downloadBps: number;
      }
      const outboundHops = new Map<string, OutboundHopAcc>();

      enabledTargets.forEach((target, targetIdx) => {
        const cleanHost = target.host.trim().replace(/^\[|\]$/g, '');
        const hostLabel = `${target.host}:${target.port}`;
        const tRate = targetRates[targetIdx] ?? ZERO_RATE;
        const matchedNodeId = target.landing_node_id ?? ipToNodeId.get(cleanHost.toLowerCase());

        if (
          matchedNodeId !== undefined &&
          matchedNodeId !== leafEp.node_id &&
          nodeGeoMap.get(matchedNodeId)
        ) {
          const toKey = `node:${matchedNodeId}`;
          const existing = outboundHops.get(toKey);
          if (existing) {
            existing.uploadBps += tRate.upload_bps;
            existing.downloadBps += tRate.download_bps;
          } else {
            outboundHops.set(toKey, {
              toKey,
              toNodeId: matchedNodeId,
              hostLabel,
              isTargetEndpoint: false,
              uploadBps: tRate.upload_bps,
              downloadBps: tRate.download_bps,
            });
          }
          return;
        }

        if (isPrivateOrLoopbackHost(cleanHost)) return;
        const targetPlace = resolveGeoFromText(cleanHost) ?? resolveGeoFromText(rule.name);
        if (!targetPlace) return;
        if (targetPlace.id === leafGeo.placeId) return;
        if (
          Math.abs(targetPlace.lat - leafGeo.lat) <= 0.35 &&
          Math.abs(targetPlace.lon - leafGeo.lon) <= 0.35
        ) {
          return;
        }

        const tKey = `target:${targetPlace.id}`;
        const existingTarget = endpointMap.get(tKey);
        if (!existingTarget) {
          endpointMap.set(tKey, {
            key: tKey,
            kind: 'target',
            label: targetPlace.name,
            cityName: targetPlace.name,
            enName: targetPlace.enName,
            flag: targetPlace.flag,
            lat: targetPlace.lat,
            lon: targetPlace.lon,
            online: true,
            uploadBps: 0,
            downloadBps: 0,
            totalBps: 0,
            targetHosts: [hostLabel],
          });
        } else if (existingTarget.targetHosts && !existingTarget.targetHosts.includes(hostLabel)) {
          existingTarget.targetHosts.push(hostLabel);
        }

        const existingHop = outboundHops.get(tKey);
        if (existingHop) {
          existingHop.uploadBps += tRate.upload_bps;
          existingHop.downloadBps += tRate.download_bps;
        } else {
          outboundHops.set(tKey, {
            toKey: tKey,
            hostLabel,
            isTargetEndpoint: true,
            uploadBps: tRate.upload_bps,
            downloadBps: tRate.download_bps,
          });
        }
      });

      for (const hop of outboundHops.values()) {
        if (rule.enabled && hop.isTargetEndpoint && (hop.uploadBps > 0 || hop.downloadBps > 0)) {
          const tEp = endpointMap.get(hop.toKey);
          if (tEp) {
            tEp.uploadBps += hop.uploadBps;
            tEp.downloadBps += hop.downloadBps;
            tEp.totalBps = tEp.uploadBps + tEp.downloadBps;
          }
        }
        addDirectedHop(
          `node:${leafEp.node_id}`,
          hop.toKey,
          rule,
          leafEp.node_id,
          hop.toNodeId,
          hop.hostLabel,
          hop.uploadBps,
          hop.downloadBps,
        );
      }
    });
  }

  const arcList: AggregatedArc[] = [];
  let maxBps = 0;
  for (const [key, acc] of arcMap.entries()) {
    const totalBps = acc.uploadBps + acc.downloadBps;
    if (totalBps > maxBps) maxBps = totalBps;
    const reverseKey = `${acc.toKey}->${acc.fromKey}`;
    const bowSign: 1 | -1 = arcMap.has(reverseKey) && acc.fromKey > acc.toKey ? -1 : 1;
    arcList.push({
      key,
      fromKey: acc.fromKey,
      toKey: acc.toKey,
      fromNodeId: acc.fromNodeId,
      toNodeId: acc.toNodeId,
      ruleIds: acc.ruleIds,
      ruleNames: acc.ruleNames,
      enabledCount: acc.enabledCount,
      uploadBps: acc.uploadBps,
      downloadBps: acc.downloadBps,
      totalBps,
      worstStatus: worstLatencyStatus(acc.statuses),
      displayMs: acc.worstRttMs,
      lossPct: acc.worstLossPct,
      bowSign,
    });
  }

  for (const ep of endpointMap.values()) {
    if (
      ep.kind === 'node' &&
      ep.node &&
      (ep.node.role === 'landing' ||
        (ep.node.landing_protocols ?? []).some((p) => p.installed)) &&
      ep.totalBps === 0
    ) {
      let inUp = 0;
      let inDown = 0;
      for (const arc of arcList) {
        if (arc.toKey === ep.key && arc.totalBps > 0) {
          inUp += arc.uploadBps;
          inDown += arc.downloadBps;
        }
      }
      if (inUp + inDown > 0) {
        ep.uploadBps = inUp;
        ep.downloadBps = inDown;
        ep.totalBps = inUp + inDown;
      }
    }
  }

  return {
    endpoints: Array.from(endpointMap.values()),
    arcs: arcList,
    maxArcBps: Math.max(1, maxBps),
  };
}
