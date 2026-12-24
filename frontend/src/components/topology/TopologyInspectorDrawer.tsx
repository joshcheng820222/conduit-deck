import { useEffect, useState } from 'react';
import { ArrowRight, ExternalLink, Pencil, ShieldAlert } from 'lucide-react';
import type { ForwardRule, NodeView } from '../../api/types';
import {
  formatBytes,
  formatNodeHealthMetrics,
  formatRate,
  formatUptime,
  lbLabel,
  protocolLabel,
  roleBadgeTone,
  roleLabel,
} from '../../utils/format';
import {
  formatHopPillText,
  formatLatencyMs,
  latencyStatusBadgeTone,
  latencyStatusColor,
  latencyStatusLabel,
  latencyStatusTextColor,
} from '../../utils/latency';
import { lbStrategyLabel } from '../../utils/ruleHops';
import { Badge, Drawer, HealthIndicator } from '../ui';
import { LatencyHistoryChart } from './LatencyHistoryChart';
import type { TopoEdge, TopoModel, TopoNode, TopoRoute, TopoSelection } from './types';

interface TopologyInspectorDrawerProps {
  selection: TopoSelection;
  model: TopoModel;
  onSelect: (next: TopoSelection) => void;
  onEditRule: (rule: ForwardRule) => void;
  onEditNode: (node: NodeView) => void;
}

function renderRouteRow(
  route: TopoRoute,
  onEditRule: (rule: ForwardRule) => void,
) {
  return (
    <div
      key={route.key}
      style={{
        borderColor: 'var(--border)',
        backgroundColor: 'var(--bg-canvas)',
      }}
      className="rounded-[var(--r-sm)] border px-3 py-2.5 space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: latencyStatusColor(route.worstStatus) }}
          />
          <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
            {route.rule.name}
          </span>
          <Badge tone="neutral">{protocolLabel(route.rule.protocol)}</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className="font-mono text-[12px] font-semibold tabular"
            style={{ color: latencyStatusTextColor(route.worstStatus) }}
          >
            {route.totalMs !== null
              ? `${route.inferredHops > 0 ? '~' : ''}${formatLatencyMs(route.totalMs)}`
              : `${route.hopCount}跳 · 部分未知`}
          </span>
          <button
            type="button"
            onClick={() => onEditRule(route.rule)}
            className="rounded-[var(--r-sm)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            title="编辑规则"
          >
            <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-mono text-[var(--text-secondary)]">
        {route.hops.map((hop, idx) => (
          <span key={`${hop.edgeId}-${idx}`} className="inline-flex items-center gap-1">
            {idx === 0 && (
              <span className="text-[var(--text-primary)]">{hop.fromTitle}</span>
            )}
            <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" strokeWidth={1.75} />
            <span
              className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-muted)',
                color: latencyStatusTextColor(hop.latency.status),
              }}
            >
              {formatHopPillText(hop.latency)}
            </span>
            <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" strokeWidth={1.75} />
            <span className="text-[var(--text-primary)]">{hop.toTitle}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function EdgeInspectorBody({
  edge,
  onSelectRule,
  selectedRuleId,
  onEditRule,
}: {
  edge: TopoEdge;
  selectedRuleId: number;
  onSelectRule: (id: number) => void;
  onEditRule: (rule: ForwardRule) => void;
}) {
  const activeItem =
    edge.perRuleLatencies.find((item) => item.rule.id === selectedRuleId) ??
    edge.perRuleLatencies[0];
  const lat = activeItem?.latency ?? edge.hopLatency;
  const historyRuleId = lat.inferredFromRuleId ?? activeItem.rule.id;
  const hasTraffic = edge.uploadBps + edge.downloadBps > 0;

  return (
    <div className="space-y-5">
      {/* Summary badges */}
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={latencyStatusBadgeTone(lat.status)}>
          {latencyStatusLabel(lat.status)}
        </Badge>
        {lat.inferred && (
          <Badge tone="warn">同节点对参考 (规则 #{lat.inferredFromRuleId})</Badge>
        )}
        <Badge tone="neutral">{edge.rules.length} 条规则共用此跳</Badge>
        {edge.stageStrategy && (
          <Badge tone="accent">调度 · {lbStrategyLabel(edge.stageStrategy)}</Badge>
        )}
      </div>

      {/* Metrics grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">最新 RTT</div>
          <div
            className="mt-0.5 font-mono text-[15px] font-semibold tabular"
            style={{ color: latencyStatusTextColor(lat.status) }}
          >
            {formatLatencyMs(lat.lastMs)}
          </div>
        </div>
        <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">滑动均值 (60s)</div>
          <div className="mt-0.5 font-mono text-[15px] font-semibold tabular text-[var(--text-primary)]">
            {formatLatencyMs(lat.avgMs)}
          </div>
        </div>
        <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">丢包率</div>
          <div
            className="mt-0.5 font-mono text-[15px] font-semibold tabular"
            style={{
              color:
                lat.lossPct >= 10
                  ? 'var(--err)'
                  : lat.lossPct >= 1
                    ? 'var(--warn-soft-fg)'
                    : 'var(--text-primary)',
            }}
          >
            {lat.samples > 0 ? `${lat.lossPct.toFixed(1)}%` : '—'}
          </div>
        </div>
        <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">实时带宽 / 样本</div>
          <div className="mt-0.5 font-mono text-[12px] font-medium tabular text-[var(--text-primary)]">
            {hasTraffic
              ? `↓${formatRate(edge.downloadBps)} ↑${formatRate(edge.uploadBps)}`
              : `${lat.samples} 次采样`}
          </div>
        </div>
      </div>

      {/* Rule selector if multiple rules traverse this edge */}
      {edge.perRuleLatencies.length > 1 && (
        <div className="space-y-1.5">
          <label className="block text-[12px] font-medium text-[var(--text-secondary)]">
            切换查看单条规则历史延迟
          </label>
          <select
            className="rd-input h-8 text-[12.5px]"
            value={activeItem.rule.id}
            onChange={(e) => onSelectRule(Number(e.target.value))}
          >
            {edge.perRuleLatencies.map((item) => (
              <option key={item.rule.id} value={item.rule.id}>
                {item.rule.name} ({protocolLabel(item.rule.protocol)} · {item.portLabel}) —{' '}
                {formatHopPillText(item.latency)}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Historical Latency Chart */}
      <LatencyHistoryChart
        ruleId={historyRuleId}
        nodeId={edge.fromNodeId}
        target={lat.report?.target ?? edge.portSummary}
        currentLatency={lat}
      />

      {/* Rules traversing this edge */}
      <div className="space-y-2">
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
          经过此跳的规则 ({edge.perRuleLatencies.length})
        </h3>
        <div className="divide-y divide-[var(--border)] rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-canvas)]">
          {edge.perRuleLatencies.map((item) => (
            <div
              key={item.rule.id}
              className="flex items-center justify-between gap-3 px-3 py-2.5"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                    {item.rule.name}
                  </span>
                  <Badge tone="neutral">{protocolLabel(item.rule.protocol)}</Badge>
                </div>
                <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-muted)]">
                  {item.portLabel}
                  {item.uploadBps + item.downloadBps > 0 &&
                    ` · ↓${formatRate(item.downloadBps)} ↑${formatRate(item.uploadBps)}`}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span
                  className="font-mono text-[12px] font-semibold tabular"
                  style={{ color: latencyStatusTextColor(item.latency.status) }}
                >
                  {formatHopPillText(item.latency)}
                </span>
                <button
                  type="button"
                  className="rd-btn-secondary h-7 px-2 text-[11.5px]"
                  onClick={() => onEditRule(item.rule)}
                >
                  <Pencil className="h-3 w-3" strokeWidth={1.75} />
                  编辑
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function NodeInspectorBody({
  node,
  model,
  onSelectEdge,
  onEditRule,
}: {
  node: TopoNode;
  model: TopoModel;
  onSelectEdge: (edgeId: string) => void;
  onEditRule: (rule: ForwardRule) => void;
}) {
  const inboundEdges = model.edges.filter((e) => e.targetId === node.id);
  const outboundEdges = model.edges.filter((e) => e.sourceId === node.id);
  const relatedRoutes = model.routes
    .filter((rt) => rt.nodeIds.includes(node.id))
    .sort((a, b) => {
      if (a.totalMs !== null && b.totalMs !== null) return a.totalMs - b.totalMs;
      if (a.totalMs !== null) return -1;
      if (b.totalMs !== null) return 1;
      return a.rule.id - b.rule.id;
    });

  const nv = node.nodeView;

  return (
    <div className="space-y-5">
      {nv ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={roleBadgeTone(nv.role)}>{roleLabel(nv.role)}</Badge>
            <Badge tone={nv.online ? 'ok' : 'err'}>
              {nv.online ? '在线' : '离线'}
            </Badge>
            {nv.region && <Badge tone="neutral">{nv.region}</Badge>}
            {nv.line_tag && <Badge tone="neutral">{nv.line_tag}</Badge>}
            {nv.security_health && (
              <HealthIndicator
                state={nv.security_health.level}
                tooltip={formatNodeHealthMetrics(nv.security_health, nv.name).join('\n')}
              />
            )}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-muted)]">公网 / 内网 IP</div>
              <div className="mt-0.5 font-mono text-[12px] text-[var(--text-primary)] break-all">
                {nv.public_ip || '—'}
              </div>
              {nv.private_ip && (
                <div className="font-mono text-[11px] text-[var(--text-muted)] break-all">
                  内网 {nv.private_ip}
                </div>
              )}
            </div>
            <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-muted)]">负载 / 运行</div>
              <div className="mt-0.5 font-mono text-[12px] text-[var(--text-primary)] tabular">
                CPU {nv.cpu_usage !== null ? `${nv.cpu_usage.toFixed(0)}%` : '—'} · 内存{' '}
                {nv.mem_usage !== null ? `${nv.mem_usage.toFixed(0)}%` : '—'}
              </div>
              <div className="font-mono text-[11px] text-[var(--text-muted)] tabular">
                {nv.active_connections} 连接 · 在线 {formatUptime(nv.uptime_secs)}
              </div>
            </div>
          </div>

          {nv.security_health && nv.security_health.level !== 'ok' && (
            <div
              style={{
                backgroundColor:
                  nv.security_health.level === 'crit'
                    ? 'var(--err-soft)'
                    : 'var(--warn-soft)',
                color:
                  nv.security_health.level === 'crit'
                    ? 'var(--err-soft-fg)'
                    : 'var(--warn-soft-fg)',
              }}
              className="rounded-[var(--r-sm)] px-3 py-2.5 text-[12px] space-y-1"
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldAlert className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                安全健康异常提示
              </div>
              {nv.security_health.reasons.map((reason, idx) => (
                <div key={idx}>{reason}</div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2.5 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[14px] font-semibold text-[var(--text-primary)]">
              {node.title}
            </span>
            <Badge tone="neutral">{node.subtitle}</Badge>
          </div>
          <div className="text-[12px] text-[var(--text-secondary)]">
            {node.targetRuleIds && node.targetRuleIds[0]
              ? `关联 ${node.targetRuleIds.length} 条转发规则 · 负载均衡 ${lbLabel(
                  model.routes.find((r) => r.targetKey === node.id.replace(/^target:/, ''))
                    ?.rule.load_balance_strategy ?? 'first',
                )}`
              : '最终落地目标节点'}
          </div>
          {node.uploadBps + node.downloadBps > 0 && (
            <div className="font-mono text-[12px] text-[var(--ok)] tabular">
              实时 ↓{formatRate(node.downloadBps)} · ↑{formatRate(node.uploadBps)}
            </div>
          )}
        </div>
      )}

      {/* Inbound & Outbound edges */}
      {(inboundEdges.length > 0 || outboundEdges.length > 0) && (
        <div className="space-y-3">
          {inboundEdges.length > 0 && (
            <div className="space-y-1.5">
              <h3 className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                入站跳延迟 ({inboundEdges.length})
              </h3>
              <div className="divide-y divide-[var(--border)] rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)]">
                {inboundEdges.map((e) => {
                  const src = model.nodeById.get(e.sourceId);
                  return (
                    <button
                      key={e.id}
                      type="button"
                      onClick={() => onSelectEdge(e.id)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-muted)]/60 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                          {src?.title ?? e.sourceId} → 本节点
                        </div>
                        <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                          {e.portSummary}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[12px] font-semibold">
                        <span style={{ color: latencyStatusTextColor(e.hopLatency.status) }}>
                          {formatHopPillText(e.hopLatency)}
                        </span>
                        <ExternalLink className="h-3 w-3 text-[var(--text-muted)]" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {outboundEdges.length > 0 && (
            <div className="space-y-1.5">
              <h3 className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                出站跳延迟 ({outboundEdges.length})
              </h3>
              <div className="divide-y divide-[var(--border)] rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-canvas)]">
                {outboundEdges.map((e) => {
                  const dst = model.nodeById.get(e.targetId);
                  return (
                    <button
                      key={e.id}
                      type="button"
                      onClick={() => onSelectEdge(e.id)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-muted)]/60 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                          本节点 → {dst?.title ?? e.targetId}
                        </div>
                        <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                          {e.portSummary}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[12px] font-semibold">
                        <span style={{ color: latencyStatusTextColor(e.hopLatency.status) }}>
                          {formatHopPillText(e.hopLatency)}
                        </span>
                        <ExternalLink className="h-3 w-3 text-[var(--text-muted)]" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Full end-to-end routes passing through this node */}
      <div className="space-y-2">
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
          经过本节点的端到端链路 ({relatedRoutes.length})
        </h3>
        {relatedRoutes.length === 0 ? (
          <div className="rounded-[var(--r-sm)] border border-dashed border-[var(--border)] px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">
            当前筛选范围内无关联规则
          </div>
        ) : (
          <div className="space-y-2">
            {relatedRoutes.map((rt) => renderRouteRow(rt, onEditRule))}
          </div>
        )}
      </div>

      {nv && (
        <div className="text-[11.5px] font-mono text-[var(--text-muted)]">
          累计节点规则流量统计请以节点列表及监控面板为准 · 节点版本 {nv.node_version || '未知'} ·{' '}
          {formatBytes(
            Array.from(new Map(relatedRoutes.map((rt) => [rt.rule.id, rt.rule])).values()).reduce(
              (acc, r) => acc + r.upload_bytes + r.download_bytes,
              0,
            ),
          )}
        </div>
      )}
    </div>
  );
}

export function TopologyInspectorDrawer({
  selection,
  model,
  onSelect,
  onEditRule,
  onEditNode,
}: TopologyInspectorDrawerProps) {
  const edge = selection?.kind === 'edge' ? model.edgeById.get(selection.edgeId) : undefined;
  const node = selection?.kind === 'node' ? model.nodeById.get(selection.nodeId) : undefined;

  const [selectedRuleId, setSelectedRuleId] = useState<number>(0);

  useEffect(() => {
    if (edge && edge.rules.length > 0) {
      setSelectedRuleId(edge.primaryRule.id);
    }
  }, [edge?.id]);

  const open = Boolean(edge || node);
  const srcNode = edge ? model.nodeById.get(edge.sourceId) : undefined;
  const dstNode = edge ? model.nodeById.get(edge.targetId) : undefined;

  const title = edge
    ? `${srcNode?.title ?? edge.sourceId} → ${dstNode?.title ?? edge.targetId}`
    : node
      ? node.title
      : '';

  const subtitle = edge
    ? `单跳链路实时延迟与历史走势 (${edge.portSummary || '转发跳'})`
    : node?.nodeView
      ? `节点拓扑详情 · ${roleLabel(node.nodeView.role)}`
      : node
        ? '最终落地目标节点详情'
        : undefined;

  const activeEdgeRule =
    edge?.perRuleLatencies.find((i) => i.rule.id === selectedRuleId)?.rule ??
    edge?.primaryRule;

  const footer = edge && activeEdgeRule ? (
    <>
      <button
        type="button"
        className="rd-btn-secondary"
        onClick={() => onSelect(null)}
      >
        关闭
      </button>
      <button
        type="button"
        className="rd-btn-primary"
        onClick={() => {
          onSelect(null);
          onEditRule(activeEdgeRule);
        }}
      >
        <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
        编辑规则
      </button>
    </>
  ) : node?.nodeView ? (
    <>
      <button
        type="button"
        className="rd-btn-secondary"
        onClick={() => onSelect(null)}
      >
        关闭
      </button>
      <button
        type="button"
        className="rd-btn-primary"
        onClick={() => {
          onSelect(null);
          onEditNode(node.nodeView!);
        }}
      >
        <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
        编辑节点
      </button>
    </>
  ) : (
    <button
      type="button"
      className="rd-btn-secondary"
      onClick={() => onSelect(null)}
    >
      关闭
    </button>
  );

  return (
    <Drawer
      open={open}
      onClose={() => onSelect(null)}
      title={title}
      subtitle={subtitle}
      footer={footer}
    >
      {edge && (
        <EdgeInspectorBody
          edge={edge}
          selectedRuleId={selectedRuleId}
          onSelectRule={setSelectedRuleId}
          onEditRule={(rule) => {
            onSelect(null);
            onEditRule(rule);
          }}
        />
      )}
      {node && (
        <NodeInspectorBody
          node={node}
          model={model}
          onSelectEdge={(edgeId) => onSelect({ kind: 'edge', edgeId })}
          onEditRule={(rule) => {
            onSelect(null);
            onEditRule(rule);
          }}
        />
      )}
    </Drawer>
  );
}
