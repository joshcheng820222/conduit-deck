import type { ForwardRule, HopLatencyPoint, HopLatencyReport } from '../api/types';
import type { BadgeTone } from '../components/ui';
import { getEnabledStageNodes, getRuleStages } from './ruleHops';

export type LatencyStatus = 'good' | 'warn' | 'bad' | 'unknown';

export interface ResolvedHopLatency {
  status: LatencyStatus;
  report: HopLatencyReport | null;
  lastMs: number | null;
  avgMs: number | null;
  displayMs: number | null;
  lossPct: number;
  samples: number;
  inferred: boolean;
  inferredFromRuleId?: number;
}

export interface LatencySeriesStats {
  avg: number | null;
  min: number | null;
  p95: number | null;
  max: number | null;
  lossPct: number;
  sampleCount: number;
  validCount: number;
}

const STATUS_RANK: Record<LatencyStatus, number> = {
  unknown: 0,
  good: 1,
  warn: 2,
  bad: 3,
};

export function classifyHopLatency(
  report: Pick<HopLatencyReport, 'avg_ms' | 'samples' | 'loss_pct'> | null | undefined,
): LatencyStatus {
  if (!report || report.samples <= 0) {
    return 'unknown';
  }
  if (
    (report.avg_ms === null && report.samples > 0) ||
    (report.avg_ms !== null && report.avg_ms >= 120) ||
    report.loss_pct >= 10
  ) {
    return 'bad';
  }
  if (
    (report.avg_ms !== null && report.avg_ms >= 60 && report.avg_ms < 120) ||
    (report.loss_pct >= 1 && report.loss_pct < 10)
  ) {
    return 'warn';
  }
  if (report.avg_ms !== null && report.avg_ms < 60 && report.loss_pct < 1) {
    return 'good';
  }
  return 'unknown';
}

export function worstLatencyStatus(statuses: Iterable<LatencyStatus>): LatencyStatus {
  let worst: LatencyStatus = 'unknown';
  for (const s of statuses) {
    if (STATUS_RANK[s] > STATUS_RANK[worst]) {
      worst = s;
    }
  }
  return worst;
}

export function latencyStatusRank(status: LatencyStatus): number {
  return STATUS_RANK[status];
}

export function latencyStatusColor(status: LatencyStatus): string {
  switch (status) {
    case 'good':
      return 'var(--ok)';
    case 'warn':
      return 'var(--warn)';
    case 'bad':
      return 'var(--err)';
    case 'unknown':
    default:
      return 'var(--text-muted)';
  }
}

export function latencyStatusTextColor(status: LatencyStatus): string {
  switch (status) {
    case 'good':
      return 'var(--ok)';
    case 'warn':
      return 'var(--warn-soft-fg)';
    case 'bad':
      return 'var(--err)';
    case 'unknown':
    default:
      return 'var(--text-muted)';
  }
}

export function latencyStatusSoftBg(status: LatencyStatus): string {
  switch (status) {
    case 'good':
      return 'var(--ok-soft)';
    case 'warn':
      return 'var(--warn-soft)';
    case 'bad':
      return 'var(--err-soft)';
    case 'unknown':
    default:
      return 'var(--bg-muted)';
  }
}

export function latencyStatusSoftFg(status: LatencyStatus): string {
  switch (status) {
    case 'good':
      return 'var(--ok-soft-fg)';
    case 'warn':
      return 'var(--warn-soft-fg)';
    case 'bad':
      return 'var(--err-soft-fg)';
    case 'unknown':
    default:
      return 'var(--text-muted)';
  }
}

export function latencyStatusBadgeTone(status: LatencyStatus): BadgeTone {
  switch (status) {
    case 'good':
      return 'ok';
    case 'warn':
      return 'warn';
    case 'bad':
      return 'err';
    case 'unknown':
    default:
      return 'neutral';
  }
}

export function latencyStatusLabel(status: LatencyStatus): string {
  switch (status) {
    case 'good':
      return '正常';
    case 'warn':
      return '告警';
    case 'bad':
      return '异常';
    case 'unknown':
    default:
      return '未知';
  }
}

export function buildHopLatencyIndex(
  hopLatencies: HopLatencyReport[],
): Map<string, HopLatencyReport> {
  const map = new Map<string, HopLatencyReport>();
  for (const h of hopLatencies) {
    map.set(`${h.rule_id}:${h.node_id}`, h);
  }
  return map;
}

function ruleHasDirectedNodeHop(
  rule: ForwardRule,
  fromNodeId: number,
  toNodeId: number,
): boolean {
  const stages = getRuleStages(rule);
  for (let i = 0; i < stages.length - 1; i++) {
    const curNodes = getEnabledStageNodes(stages[i]);
    const nextNodes = getEnabledStageNodes(stages[i + 1]);
    if (
      curNodes.some((ep) => ep.node_id === fromNodeId) &&
      nextNodes.some((ep) => ep.node_id === toNodeId)
    ) {
      return true;
    }
  }
  return false;
}

function ruleTargetsEndpoint(rule: ForwardRule, fromNodeId: number, target: string): boolean {
  const stages = getRuleStages(rule);
  const lastStage = stages[stages.length - 1];
  if (!lastStage) return false;
  const leafNodes = getEnabledStageNodes(lastStage);
  if (!leafNodes.some((ep) => ep.node_id === fromNodeId)) return false;
  return rule.targets.some((t) => t.enabled && `${t.host}:${t.port}` === target);
}

export function resolveHopLatency({
  hopLatencies,
  hopIndex,
  rules,
  rule,
  fromNodeId,
  toNodeId,
  target,
}: {
  hopLatencies: HopLatencyReport[];
  hopIndex?: Map<string, HopLatencyReport>;
  rules: ForwardRule[];
  rule: ForwardRule;
  fromNodeId: number;
  toNodeId?: number;
  target?: string;
}): ResolvedHopLatency {
  const index = hopIndex ?? buildHopLatencyIndex(hopLatencies);
  const direct = index.get(`${rule.id}:${fromNodeId}`);
  if (direct && direct.samples > 0) {
    return {
      status: classifyHopLatency(direct),
      report: direct,
      lastMs: direct.last_ms,
      avgMs: direct.avg_ms,
      displayMs: direct.avg_ms ?? direct.last_ms,
      lossPct: direct.loss_pct,
      samples: direct.samples,
      inferred: false,
    };
  }

  // Fallback for pure UDP rules (or missing direct sample): look for another enabled non-UDP
  // rule traversing the same (fromNodeId -> toNodeId) hop (or same final target from leaf node).
  if (toNodeId !== undefined || target !== undefined) {
    let best: { report: HopLatencyReport; ruleId: number } | null = null;
    for (const cand of rules) {
      if (cand.id === rule.id || !cand.enabled || cand.protocol === 'udp') {
        continue;
      }
      const matchesHop =
        toNodeId !== undefined
          ? ruleHasDirectedNodeHop(cand, fromNodeId, toNodeId)
          : target !== undefined
            ? ruleTargetsEndpoint(cand, fromNodeId, target)
            : false;
      if (!matchesHop) continue;
      const report = index.get(`${cand.id}:${fromNodeId}`);
      if (!report || report.samples <= 0) continue;

      if (!best) {
        best = { report, ruleId: cand.id };
        continue;
      }
      const curHasAvg = report.avg_ms !== null ? 1 : 0;
      const bestHasAvg = best.report.avg_ms !== null ? 1 : 0;
      if (
        curHasAvg > bestHasAvg ||
        (curHasAvg === bestHasAvg &&
          (report.updated_at > best.report.updated_at ||
            (report.updated_at === best.report.updated_at && cand.id < best.ruleId)))
      ) {
        best = { report, ruleId: cand.id };
      }
    }

    if (best) {
      return {
        status: classifyHopLatency(best.report),
        report: best.report,
        lastMs: best.report.last_ms,
        avgMs: best.report.avg_ms,
        displayMs: best.report.avg_ms ?? best.report.last_ms,
        lossPct: best.report.loss_pct,
        samples: best.report.samples,
        inferred: true,
        inferredFromRuleId: best.ruleId,
      };
    }
  }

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

export function computeLatencyStats(points: HopLatencyPoint[]): LatencySeriesStats {
  if (points.length === 0) {
    return {
      avg: null,
      min: null,
      p95: null,
      max: null,
      lossPct: 0,
      sampleCount: 0,
      validCount: 0,
    };
  }

  const validValues: number[] = [];
  let sum = 0;
  let lossSum = 0;
  for (const pt of points) {
    lossSum += pt.loss_pct;
    if (pt.rtt_ms !== null && Number.isFinite(pt.rtt_ms)) {
      validValues.push(pt.rtt_ms);
      sum += pt.rtt_ms;
    }
  }

  const sampleCount = points.length;
  const validCount = validValues.length;
  const avgLossPct = Number((lossSum / sampleCount).toFixed(1));

  if (validCount === 0) {
    return {
      avg: null,
      min: null,
      p95: null,
      max: null,
      lossPct: avgLossPct > 0 ? avgLossPct : 100,
      sampleCount,
      validCount: 0,
    };
  }

  validValues.sort((a, b) => a - b);
  const p95Idx = Math.min(validCount - 1, Math.max(0, Math.ceil(validCount * 0.95) - 1));
  return {
    avg: Number((sum / validCount).toFixed(1)),
    min: Number(validValues[0].toFixed(1)),
    p95: Number(validValues[p95Idx].toFixed(1)),
    max: Number(validValues[validCount - 1].toFixed(1)),
    lossPct: avgLossPct,
    sampleCount,
    validCount,
  };
}

export function formatLatencyNum(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return ms < 100 ? ms.toFixed(1) : Math.round(ms).toString();
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return `${formatLatencyNum(ms)} ms`;
}

export function formatHopPillText(lat: ResolvedHopLatency): string {
  if (lat.status === 'unknown') return '—';
  const prefix = lat.inferred ? '~' : '';
  const lossSuffix = lat.lossPct >= 1 ? ` · ${lat.lossPct.toFixed(0)}%` : '';
  if (lat.displayMs === null) {
    return lat.status === 'bad' ? `${prefix}✕ 超时` : '—';
  }
  const msText = `${prefix}${formatLatencyMs(lat.displayMs)}`;
  if (lat.status === 'warn') return `⚠ ${msText}${lossSuffix}`;
  if (lat.status === 'bad') return `✕ ${msText}${lossSuffix}`;
  return `${msText}${lossSuffix}`;
}
