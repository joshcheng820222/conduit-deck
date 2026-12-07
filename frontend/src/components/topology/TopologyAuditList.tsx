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
      className="inline-flex items-center rounded-[2px] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular whitespace-nowrap"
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
              const entry = nodeMap.get(rule.entry_node_id);
              const exit = rule.exit_node_id ? nodeMap.get(rule.exit_node_id) : undefined;
              const egress = rule.egress_node_id
                ? nodeMap.get(rule.egress_node_id)
                : undefined;
              const ixHopIp =
                exit?.private_ip?.trim() || exit?.public_ip?.trim() || '未填地址';
              const egressHopIp =
                egress?.public_ip?.trim() || egress?.private_ip?.trim() || '未填地址';
              const activeTargets = rule.targets.filter((t) => t.enabled);
              const firstTarget = activeTargets[0];

              const latEntryExit = resolveHopLatency({
                hopLatencies,
                hopIndex,
                rules: allRules,
                rule,
                fromNodeId: rule.entry_node_id,
                toNodeId: rule.exit_node_id ?? undefined,
              });

              const latExitNext = rule.exit_node_id
                ? egress && rule.egress_node_id
                  ? resolveHopLatency({
                      hopLatencies,
                      hopIndex,
                      rules: allRules,
                      rule,
                      fromNodeId: rule.exit_node_id,
                      toNodeId: rule.egress_node_id,
                    })
                  : resolveHopLatency({
                      hopLatencies,
                      hopIndex,
                      rules: allRules,
                      rule,
                      fromNodeId: rule.exit_node_id,
                      target: firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined,
                    })
                : undefined;

              const latEgressTarget =
                egress && rule.egress_node_id
                  ? resolveHopLatency({
                      hopLatencies,
                      hopIndex,
                      rules: allRules,
                      rule,
                      fromNodeId: rule.egress_node_id,
                      target: firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined,
                    })
                  : undefined;

              const hopList = [latEntryExit, latExitNext, latEgressTarget].filter(
                (x): x is ResolvedHopLatency => Boolean(x),
              );
              const totalBadge = summarizeEndToEnd(hopList);

              return (
                <div
                  key={rule.id}
                  onClick={() => onEditRule(rule)}
                  className="flex flex-wrap lg:flex-nowrap items-center gap-2.5 px-4 py-3.5 hover:bg-[var(--bg-muted)]/60 cursor-pointer transition-colors"
                >
                  {/* Rule meta */}
                  <div className="w-full lg:w-[205px] shrink-0 min-w-0">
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
                      <Badge tone="neutral">{protocolLabel(rule.protocol)}</Badge>
                      <Badge tone={totalBadge.tone} className="font-mono">
                        {totalBadge.text}
                      </Badge>
                      {rule.ix_proxy_protocol && <Badge tone="ok">内网 PP v2</Badge>}
                      {rule.egress_proxy_protocol && <Badge tone="ok">出口 PP v2</Badge>}
                    </div>
                  </div>

                  {/* Hop 1: Entry */}
                  <div className="min-w-[185px] flex-1 rounded-[3px] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2">
                    <div className="flex items-center justify-between text-[12px]">
                      <span className="font-medium text-[var(--text-primary)]">
                        {entry?.name ?? `#${rule.entry_node_id}`}
                      </span>
                      <Badge tone={entry?.online ? 'ok' : 'err'}>
                        {entry?.online ? '在线' : '离线'}
                      </Badge>
                    </div>
                    <div className="mt-1 font-mono text-[12px] text-[var(--text-secondary)]">
                      监听 {entry?.public_ip || '0.0.0.0'}:{rule.listen_port}
                    </div>
                    {rule.entry_outbound_ip && (
                      <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-muted)]">
                        专线出站源 IP: {rule.entry_outbound_ip}
                      </div>
                    )}
                  </div>

                  <div className="flex lg:flex-col items-center justify-center gap-1 shrink-0">
                    <ArrowRight
                      className="h-4 w-4 text-[var(--text-muted)]"
                      strokeWidth={1.75}
                    />
                    <HopLatencyPill latency={latEntryExit} />
                  </div>

                  {/* Hop 2: IX Exit */}
                  <div className="min-w-[185px] flex-1 rounded-[3px] border border-[var(--border)] bg-[var(--accent-soft)]/50 px-3 py-2">
                    <div className="flex items-center justify-between text-[12px]">
                      <span className="font-medium text-[var(--text-primary)]">
                        {exit?.name ?? `#${rule.exit_node_id}`}
                      </span>
                      <Badge tone={exit?.online ? 'ok' : 'err'}>
                        {exit?.online ? '在线' : '离线'}
                      </Badge>
                    </div>
                    <div className="mt-1 font-mono text-[12px] text-[var(--accent-soft-fg)]">
                      中继 {ixHopIp}:{rule.ix_port}
                    </div>
                    <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
                      出站源 IP: {rule.exit_outbound_ip ?? '系统默认路由'}
                    </div>
                  </div>

                  {/* Optional Hop 3: Controlled Egress */}
                  {egress && (
                    <>
                      {latExitNext && (
                        <div className="flex lg:flex-col items-center justify-center gap-1 shrink-0">
                          <ArrowRight
                            className="h-4 w-4 text-[var(--text-muted)]"
                            strokeWidth={1.75}
                          />
                          <HopLatencyPill latency={latExitNext} />
                        </div>
                      )}
                      <div className="min-w-[185px] flex-1 rounded-[3px] border border-[var(--border)] bg-[var(--ok-soft)]/50 px-3 py-2">
                        <div className="flex items-center justify-between text-[12px]">
                          <span className="font-medium text-[var(--text-primary)]">
                            {egress.name}
                          </span>
                          <Badge tone={egress.online ? 'ok' : 'err'}>
                            {egress.online ? '在线' : '离线'}
                          </Badge>
                        </div>
                        <div
                          className="mt-1 font-mono text-[12px]"
                          style={{ color: 'var(--ok-soft-fg)' }}
                        >
                          出口中继 {egressHopIp}:{rule.egress_port}
                        </div>
                        <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
                          出站源 IP: {rule.egress_outbound_ip ?? '系统默认路由'}
                        </div>
                      </div>
                    </>
                  )}

                  {/* Final Targets */}
                  <div className="flex lg:flex-col items-center justify-center gap-1 shrink-0">
                    <ArrowRight
                      className="h-4 w-4 text-[var(--text-muted)]"
                      strokeWidth={1.75}
                    />
                    {(latEgressTarget ?? latExitNext) && (
                      <HopLatencyPill latency={(latEgressTarget ?? latExitNext)!} />
                    )}
                  </div>

                  <div className="min-w-[180px] flex-1 rounded-[3px] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2">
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
              const entry = nodeMap.get(rule.entry_node_id);
              const egress = rule.egress_node_id
                ? nodeMap.get(rule.egress_node_id)
                : undefined;
              const activeTargets = rule.targets.filter((t) => t.enabled);
              const firstTarget = activeTargets[0];

              const lat1 = egress
                ? resolveHopLatency({
                    hopLatencies,
                    hopIndex,
                    rules: allRules,
                    rule,
                    fromNodeId: rule.entry_node_id,
                    toNodeId: egress.id,
                  })
                : resolveHopLatency({
                    hopLatencies,
                    hopIndex,
                    rules: allRules,
                    rule,
                    fromNodeId: rule.entry_node_id,
                    target: firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined,
                  });

              const lat2 = egress
                ? resolveHopLatency({
                    hopLatencies,
                    hopIndex,
                    rules: allRules,
                    rule,
                    fromNodeId: egress.id,
                    target: firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined,
                  })
                : undefined;

              const hopList = lat2 ? [lat1, lat2] : [lat1];
              const totalBadge = summarizeEndToEnd(hopList);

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
                    <span>
                      {entry?.name ?? `#${rule.entry_node_id}`}:{rule.listen_port}
                      {rule.entry_outbound_ip && (
                        <span className="ml-1.5 text-[var(--text-muted)]">
                          [出:{rule.entry_outbound_ip}]
                        </span>
                      )}
                    </span>
                    {egress && (
                      <>
                        <ArrowRight
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                          strokeWidth={1.75}
                        />
                        <HopLatencyPill latency={lat1} />
                        <ArrowRight
                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                          strokeWidth={1.75}
                        />
                        <span
                          style={{
                            backgroundColor: 'var(--ok-soft)',
                            color: 'var(--ok-soft-fg)',
                          }}
                          className="rounded-[2px] px-2 py-0.5 font-medium"
                        >
                          {egress.name}:{rule.egress_port}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="lg:col-span-5 flex items-center justify-between gap-2 font-mono text-[12px]">
                    <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)]">
                      <ArrowRight
                        className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                        strokeWidth={1.75}
                      />
                      <HopLatencyPill latency={lat2 ?? lat1} />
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
