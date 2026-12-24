import { Fragment } from 'react';
import { ArrowRight } from 'lucide-react';
import type { ForwardRule, HopLatencyReport, NodeView } from '../../api/types';
import { formatBytes, lbLabel, protocolLabel } from '../../utils/format';
import {
  buildHopLatencyIndex,
  formatHopPillText,
  formatLatencyMs,
  latencyStatusBadgeTone,
  latencyStatusSoftBg,
  latencyStatusSoftFg,
  resolveHopLatency,
  worstLatencyStatus,
  type ResolvedHopLatency,
} from '../../utils/latency';
import {
  getEgressStages,
  getEnabledStageNodes,
  getRuleStages,
  isEgressStageKind,
  lbStrategyLabel,
  resolveStageHopHost,
  ruleTopologyBadgeLabel,
} from '../../utils/ruleHops';
import { Badge, type BadgeTone } from '../ui';

interface TopologyAuditListProps {
  nodes: NodeView[];
  rules: ForwardRule[];
  allRules: ForwardRule[];
  hopLatencies: HopLatencyReport[];
  onEditRule: (rule: ForwardRule) => void;
}

function HopLatencyPill({ latency }: { latency: ResolvedHopLatency }) {
  return (
    <span
      style={{
        backgroundColor: latencyStatusSoftBg(latency.status),
        color: latencyStatusSoftFg(latency.status),
      }}
      className="inline-flex items-center rounded-[var(--r-xs)] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular whitespace-nowrap"
      title={
        latency.inferred
          ? `同节点对参考 (规则 #${latency.inferredFromRuleId})`
          : latency.report?.target
      }
    >
      {formatHopPillText(latency)}
    </span>
  );
}

function summarizeEndToEnd(hops: ResolvedHopLatency[]): {
  text: string;
  tone: BadgeTone;
} {
  const worst = worstLatencyStatus(hops.map((h) => h.status));
  const known = hops.filter((h) => h.displayMs !== null && h.status !== 'unknown');
  if (known.length === 0) {
    return { text: '延迟未知', tone: 'neutral' };
  }
  const sum = known.reduce((acc, h) => acc + (h.displayMs ?? 0), 0);
  const inferredAny = known.some((h) => h.inferred);
  const prefix = inferredAny ? '~' : '';
  const missing = hops.length - known.length;
  return {
    text:
      missing === 0
        ? `端到端 ${prefix}${formatLatencyMs(sum)}`
        : `已知 ${prefix}${formatLatencyMs(sum)} (缺${missing}跳)`,
    tone: latencyStatusBadgeTone(worst),
  };
}

export function TopologyAuditList({
  nodes,
  rules,
  allRules,
  hopLatencies,
  onEditRule,
}: TopologyAuditListProps) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const hopIndex = buildHopLatencyIndex(hopLatencies);
  const ixRules = rules.filter((r) => r.mode === 'ix_chain');
  const directRules = rules.filter((r) => r.mode === 'direct');

  if (rules.length === 0) {
    return (
      <div className="rd-surface px-6 py-10 text-center text-[13px] text-[var(--text-muted)]">
        当前筛选条件下无匹配转发规则
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {ixRules.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              IX 双跳专线路径 ({ixRules.length})
            </h2>
          </div>

          <div className="rd-surface divide-y divide-[var(--border)]">
            {ixRules.map((rule) => {
              const stages = getRuleStages(rule);
              const egressStages = getEgressStages(rule);
              const activeTargets = rule.targets.filter((t) => t.enabled);
              const firstTarget = activeTargets[0];

              const hopLatList: ResolvedHopLatency[] = [];
              for (let sIdx = 0; sIdx < stages.length; sIdx += 1) {
                const st = stages[sIdx];
                const primaryFrom = getEnabledStageNodes(st)[0];
                if (!primaryFrom) continue;
                const nextSt = stages[sIdx + 1];
                if (nextSt) {
                  const primaryTo = getEnabledStageNodes(nextSt)[0];
                  if (primaryTo) {
                    hopLatList.push(
                      resolveHopLatency({
                        hopLatencies,
                        hopIndex,
                        rules: allRules,
                        rule,
                        fromNodeId: primaryFrom.node_id,
                        toNodeId: primaryTo.node_id,
                      }),
                    );
                  }
                } else {
                  hopLatList.push(
                    resolveHopLatency({
                      hopLatencies,
                      hopIndex,
                      rules: allRules,
                      rule,
                      fromNodeId: primaryFrom.node_id,
                      target: firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined,
                    }),
                  );
                }
              }

              const totalBadge = summarizeEndToEnd(hopLatList);

              return (
                <div
                  key={rule.id}
                  onClick={() => onEditRule(rule)}
                  className={`flex flex-wrap ${stages.length > 4 ? '' : 'lg:flex-nowrap'} items-center gap-2.5 px-4 py-3.5 hover:bg-[var(--bg-muted)]/60 cursor-pointer transition-colors`}
                >
                  {/* Rule meta */}
                  <div className="w-full lg:w-[215px] shrink-0 min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: rule.enabled
                            ? 'var(--ok)'
                            : 'var(--border-strong)',
                        }}
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {rule.name}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 pl-4">
                      <Badge tone="accent">{ruleTopologyBadgeLabel(rule)}</Badge>
                      <Badge tone="neutral">{protocolLabel(rule.protocol)}</Badge>
                      <Badge tone={totalBadge.tone} className="font-mono">
                        {totalBadge.text}
                      </Badge>
                      {rule.ix_proxy_protocol && <Badge tone="ok">内网 PP v2</Badge>}
                      {egressStages.some((st) => st.proxy_protocol) && (
                        <Badge tone="ok">出口 PP v2</Badge>
                      )}
                    </div>
                  </div>

                  {/* Multi-stage Hop Cards */}
                  {stages.map((stage, stageIdx) => {
                    const activeEps = getEnabledStageNodes(stage);
                    const primaryEp = activeEps[0] ?? stage.nodes[0];
                    if (!primaryEp) return null;
                    const primaryNode = nodeMap.get(primaryEp.node_id);
                    const host = resolveStageHopHost(stage.kind, primaryNode) || '未填地址';
                    const boxBg =
                      stage.kind === 'exit'
                        ? 'bg-[var(--accent-soft)]/50'
                        : isEgressStageKind(stage.kind)
                          ? 'bg-[var(--ok-soft)]/50'
                          : 'bg-[var(--bg-canvas)]';
                    const addrClass =
                      stage.kind === 'exit'
                        ? 'text-[var(--accent-soft-fg)]'
                        : isEgressStageKind(stage.kind)
                          ? 'text-[var(--ok-soft-fg)]'
                          : 'text-[var(--text-secondary)]';
                    const prefix =
                      stage.kind === 'entry'
                        ? '监听'
                        : stage.kind === 'exit'
                          ? '中继'
                          : '出口中继';
                    const segLat = hopLatList[stageIdx];
                    const multiNodes = stage.nodes.length > 1;
                    return (
                      <Fragment key={`${stage.kind}-${stageIdx}`}>
                        {stageIdx > 0 && hopLatList[stageIdx - 1] && (
                          <div className="flex lg:flex-col items-center justify-center gap-1 shrink-0">
                            <ArrowRight
                              className="h-4 w-4 text-[var(--text-muted)]"
                              strokeWidth={1.75}
                            />
                            <HopLatencyPill latency={hopLatList[stageIdx - 1]} />
                            {multiNodes && (
                              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                {lbStrategyLabel(stage.strategy)}
                              </span>
                            )}
                          </div>
                        )}
                        <div
                          className={`min-w-[175px] flex-1 rounded-[var(--r-sm)] border border-[var(--border)] ${boxBg} px-3 py-2`}
                        >
                          <div className="flex items-center justify-between gap-1 text-[12px]">
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {primaryNode?.name ?? `#${primaryEp.node_id}`}
                              {multiNodes && (
                                <span className="ml-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                                  +{stage.nodes.length - 1}
                                </span>
                              )}
                            </span>
                            <Badge tone={primaryNode?.online ? 'ok' : 'err'}>
                              {primaryNode?.online ? '在线' : '离线'}
                            </Badge>
                          </div>
                          <div className={`mt-1 font-mono text-[12px] ${addrClass}`}>
                            {prefix} {host}:{primaryEp.port}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                            {multiNodes
                              ? stage.nodes
                                  .map(
                                    (ep) =>
                                      `${nodeMap.get(ep.node_id)?.name ?? `#${ep.node_id}`}:${ep.port}`,
                                  )
                                  .join(' / ')
                              : `出站源 IP: ${primaryEp.outbound_ip ?? '系统默认路由'}`}
                          </div>
                        </div>
                        {stageIdx === stages.length - 1 && segLat && (
                          <div className="flex lg:flex-col items-center justify-center gap-1 shrink-0">
                            <ArrowRight
                              className="h-4 w-4 text-[var(--text-muted)]"
                              strokeWidth={1.75}
                            />
                            <HopLatencyPill latency={segLat} />
                          </div>
                        )}
                      </Fragment>
                    );
                  })}

                  {/* Final Targets */}
                  <div className="min-w-[170px] flex-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2">
                    <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)]">
                      <span>{lbLabel(rule.load_balance_strategy)}</span>
                      <span className="font-mono tabular">
                        {formatBytes(rule.upload_bytes + rule.download_bytes)}
                      </span>
                    </div>
                    <div className="mt-1 space-y-0.5 font-mono text-[12px] text-[var(--text-primary)]">
                      {activeTargets.map((t, idx) => (
                        <div key={idx} className="truncate">
                          {t.host}:{t.port}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {directRules.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
            通用 / 直连路径 ({directRules.length})
          </h2>

          <div className="rd-surface divide-y divide-[var(--border)]">
            {directRules.map((rule) => {
              const stages = getRuleStages(rule);
              const activeTargets = rule.targets.filter((t) => t.enabled);
              const firstTarget = activeTargets[0];

              const hopLatList: ResolvedHopLatency[] = [];
              for (let sIdx = 0; sIdx < stages.length; sIdx += 1) {
                const st = stages[sIdx];
                const primaryFrom = getEnabledStageNodes(st)[0];
                if (!primaryFrom) continue;
                const nextSt = stages[sIdx + 1];
                if (nextSt) {
                  const primaryTo = getEnabledStageNodes(nextSt)[0];
                  if (primaryTo) {
                    hopLatList.push(
                      resolveHopLatency({
                        hopLatencies,
                        hopIndex,
                        rules: allRules,
                        rule,
                        fromNodeId: primaryFrom.node_id,
                        toNodeId: primaryTo.node_id,
                      }),
                    );
                  }
                } else {
                  hopLatList.push(
                    resolveHopLatency({
                      hopLatencies,
                      hopIndex,
                      rules: allRules,
                      rule,
                      fromNodeId: primaryFrom.node_id,
                      target: firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined,
                    }),
                  );
                }
              }

              const totalBadge = summarizeEndToEnd(hopLatList);

              return (
                <div
                  key={rule.id}
                  onClick={() => onEditRule(rule)}
                  className="grid grid-cols-1 lg:grid-cols-12 items-center gap-3 px-4 py-3.5 hover:bg-[var(--bg-muted)]/60 cursor-pointer transition-colors"
                >
                  <div className="lg:col-span-3 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: rule.enabled
                            ? 'var(--ok)'
                            : 'var(--border-strong)',
                        }}
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {rule.name}
                      </span>
                      <Badge tone="neutral">{protocolLabel(rule.protocol)}</Badge>
                      <Badge tone={totalBadge.tone} className="font-mono">
                        {totalBadge.text}
                      </Badge>
                    </div>
                  </div>

                  <div className="lg:col-span-4 flex flex-wrap items-center gap-1.5 font-mono text-[12px] text-[var(--text-primary)]">
                    {stages.map((st, sIdx) => {
                      const primaryEp = getEnabledStageNodes(st)[0] ?? st.nodes[0];
                      if (!primaryEp) return null;
                      const node = nodeMap.get(primaryEp.node_id);
                      const isEgress = isEgressStageKind(st.kind);
                      return (
                        <Fragment key={`${st.kind}-${sIdx}`}>
                          {sIdx > 0 && hopLatList[sIdx - 1] && (
                            <>
                              <ArrowRight
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                strokeWidth={1.75}
                              />
                              <HopLatencyPill latency={hopLatList[sIdx - 1]} />
                              <ArrowRight
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                strokeWidth={1.75}
                              />
                            </>
                          )}
                          <span
                            style={
                              isEgress
                                ? {
                                    backgroundColor: 'var(--ok-soft)',
                                    color: 'var(--ok-soft-fg)',
                                  }
                                : undefined
                            }
                            className={
                              isEgress
                                ? 'rounded-[var(--r-xs)] px-2 py-0.5 font-medium'
                                : undefined
                            }
                          >
                            {node?.name ?? `#${primaryEp.node_id}`}:{primaryEp.port}
                            {st.nodes.length > 1 && ` (+${st.nodes.length - 1})`}
                          </span>
                        </Fragment>
                      );
                    })}
                  </div>

                  <div className="lg:col-span-5 flex items-center justify-between gap-2 font-mono text-[12px]">
                    <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
                      <ArrowRight
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                        strokeWidth={1.75}
                      />
                      {hopLatList[hopLatList.length - 1] && (
                        <HopLatencyPill latency={hopLatList[hopLatList.length - 1]} />
                      )}
                      <ArrowRight
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                        strokeWidth={1.75}
                      />
                      <span>
                        {activeTargets.map((t) => `${t.host}:${t.port}`).join(', ')}
                      </span>
                    </div>
                    <span className="text-[var(--text-muted)] tabular">
                      {formatBytes(rule.upload_bytes + rule.download_bytes)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
