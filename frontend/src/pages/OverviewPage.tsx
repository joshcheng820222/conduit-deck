import { Fragment } from 'react';
import { ArrowRight, Plus, RefreshCw, Route, Server } from 'lucide-react';
import type {
  ForwardRule,
  LiveTrafficResponse,
  NodeView,
  OverviewResponse,
} from '../api/types';
import {
  formatBytes,
  formatMbps,
  formatRate,
  formatUptime,
  protocolLabel,
  roleBadgeTone,
  roleLabel,
} from '../utils/format';
import { resolveNodeCountry } from '../utils/country';
import { CountryLabel } from '../components/CountryFlag';
import {
  getEnabledStageNodes,
  getRuleStages,
  isEgressStageKind,
  lbStrategyLabel,
  ruleTopologyBadgeLabel,
} from '../utils/ruleHops';
import { GlobalTrafficMapCard } from '../components/overview/GlobalTrafficMapCard';
import {
  Badge,
  EmptyState,
  PageHeader,
  PanelHeader,
  StatusLed,
  TableSkeleton,
} from '../components/ui';

interface OverviewPageProps {
  data: OverviewResponse | null;
  live?: LiveTrafficResponse | null;
  loading: boolean;
  onRefresh: () => void;
  onCreateRule: () => void;
  onCreateNode: () => void;
  onNavigate: (tab: 'overview' | 'rules' | 'nodes' | 'topology' | 'flow') => void;
}

function splitMetricValue(formatted: string): [string, string] {
  const parts = formatted.trim().split(/\s+/);
  if (parts.length <= 1) return [formatted, ''];
  return [parts[0] ?? formatted, parts.slice(1).join(' ')];
}

export function OverviewPage({
  data,
  live,
  loading,
  onRefresh,
  onCreateRule,
  onCreateNode,
  onNavigate,
}: OverviewPageProps) {
  const nodes: NodeView[] = data?.nodes ?? [];
  const rules: ForwardRule[] = data?.rules ?? [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodeRateMap = new Map(
    (live?.node_rates ?? []).map((r) => [r.node_id, r]),
  );
  const offlineNodes = nodes.filter((n) => !n.online).length;
  const totalCumulativeBytes =
    (data?.total_upload_bytes ?? 0) + (data?.total_download_bytes ?? 0);
  const landingUsedBytes = nodes
    .filter((n) => n.role === 'landing')
    .reduce((sum, n) => sum + (n.traffic_quota?.used_bytes ?? 0), 0);
  const [totalNum, totalUnit] = splitMetricValue(formatBytes(totalCumulativeBytes));
  const onlineRatioPct =
    data && data.total_nodes > 0
      ? Math.round((data.online_nodes / data.total_nodes) * 100)
      : 0;
  const activeRulePct =
    data && data.total_rules > 0
      ? Math.round((data.active_rules / data.total_rules) * 100)
      : 0;

  const isRuleNodeOffline = (r: ForwardRule) =>
    r.enabled &&
    getRuleStages(r).some((st) =>
      getEnabledStageNodes(st).some((ep) => !nodeById.get(ep.node_id)?.online),
    );

  const sortedRules = [...rules].sort((a, b) => {
    const aOffline = isRuleNodeOffline(a);
    const bOffline = isRuleNodeOffline(b);
    if (aOffline !== bOffline) return aOffline ? -1 : 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.id - b.id;
  });

  return (
    <div className="space-y-6 rd-fade-up">
      <PageHeader
        kicker={
          <>
            <StatusLed tone={offlineNodes > 0 ? 'warn' : 'ok'} pulse={offlineNodes === 0} />
            <span>CONTROL PLANE · OVERVIEW</span>
          </>
        }
        title="运行总览"
        subtitle="前置入口与 IX 出口实时状态、专线链路及转发吞吐"
        actions={
          <>
            <button type="button" className="rd-btn-secondary" onClick={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
              刷新
            </button>
            <button type="button" className="rd-btn-primary" onClick={onCreateRule}>
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              新建规则
            </button>
          </>
        }
      />

      <GlobalTrafficMapCard
        nodes={nodes}
        rules={rules}
        live={live ?? null}
        hopLatencies={data?.hop_latencies ?? []}
        onNavigate={onNavigate}
      />

      {/* Precision Rack Telemetry KPI Bays */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rd-surface rd-sheen flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="rd-kicker text-[9.5px]">CH·01 · VOLUME</span>
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              累计转发流量
            </span>
          </div>
          <div className="mt-3 flex items-baseline gap-1.5">
            <span className="rd-metric text-[28px]">{totalNum}</span>
            {totalUnit && <span className="rd-metric-unit">{totalUnit}</span>}
          </div>
          <div className="rd-well mt-3 flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 font-mono text-[11px] tabular text-[var(--text-muted)]">
            <span>
              ↑{formatBytes(data?.total_upload_bytes ?? 0)} / ↓
              {formatBytes(data?.total_download_bytes ?? 0)}
            </span>
            {landingUsedBytes > 0 && (
              <span className="text-[var(--text-secondary)]">
                落地 {formatBytes(landingUsedBytes)}
              </span>
            )}
          </div>
        </div>

        <div className="rd-surface rd-sheen flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="rd-kicker text-[9.5px]">
              <StatusLed
                tone={offlineNodes > 0 ? 'warn' : 'ok'}
                className="!h-[5px] !w-[5px]"
              />
              CH·02 · FLEET
            </span>
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              在线节点
            </span>
          </div>
          <div className="mt-3 flex items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-1.5">
              <span className="rd-metric text-[28px]">{data?.online_nodes ?? 0}</span>
              <span className="rd-metric-unit">/ {data?.total_nodes ?? 0} 台</span>
            </div>
            {offlineNodes > 0 && (
              <Badge tone="err" className="font-mono">
                {offlineNodes} 离线
              </Badge>
            )}
          </div>
          <div className="rd-well mt-3 space-y-1.5 px-2.5 py-1.5">
            <div className="flex items-center justify-between font-mono text-[11px] tabular text-[var(--text-muted)]">
              <span>
                入口 {data?.entry_nodes ?? 0} · 出口 {data?.exit_nodes ?? 0}
              </span>
              <span style={{ color: offlineNodes > 0 ? 'var(--warn)' : 'var(--ok)' }}>
                {onlineRatioPct}%
              </span>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${onlineRatioPct}%`,
                  background: offlineNodes > 0 ? 'var(--warn)' : 'var(--ok)',
                }}
              />
            </div>
          </div>
        </div>

        <div className="rd-surface rd-sheen flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="rd-kicker text-[9.5px]">CH·03 · ROUTES</span>
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              启用规则
            </span>
          </div>
          <div className="mt-3 flex items-baseline gap-1.5">
            <span className="rd-metric text-[28px]">{data?.active_rules ?? 0}</span>
            <span className="rd-metric-unit">/ {data?.total_rules ?? 0} 条</span>
          </div>
          <div className="rd-well mt-3 space-y-1.5 px-2.5 py-1.5">
            <div className="flex items-center justify-between font-mono text-[11px] tabular text-[var(--text-muted)]">
              <span>IX 专线 {data?.ix_chain_rules ?? 0} 条</span>
              <span className="text-[var(--accent-text)]">{activeRulePct}%</span>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${activeRulePct}%`,
                  background: 'var(--accent)',
                }}
              />
            </div>
          </div>
        </div>

        <div className="rd-surface rd-sheen flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="rd-kicker text-[9.5px]">CH·04 · SOCKETS</span>
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              活跃连接数
            </span>
          </div>
          <div className="mt-3 flex items-baseline gap-1.5">
            <span className="rd-metric text-[28px]">{data?.active_connections ?? 0}</span>
            <span className="rd-metric-unit">ACTIVE</span>
          </div>
          <div className="rd-well mt-3 flex items-center justify-between px-2.5 py-1.5 font-mono text-[11px] tabular text-[var(--text-muted)]">
            <span>实时聚合会话</span>
            <span className="text-[var(--ok)]">
              ↓{formatRate(live?.total_download_bps ?? 0)}
            </span>
          </div>
        </div>
      </div>

      {/* Active Rules Snapshot */}
      <section className="space-y-3">
        <PanelHeader
          kicker="FORWARDING TABLE"
          title="最近转发规则"
          icon={<Route className="h-3.5 w-3.5" strokeWidth={1.75} />}
          actions={
            <button
              type="button"
              onClick={() => onNavigate('rules')}
              className="rd-link inline-flex items-center gap-1"
            >
              <span>查看全部规则</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          }
        />

        {loading && !data ? (
          <TableSkeleton rows={3} cols={5} />
        ) : rules.length === 0 ? (
          <EmptyState
            icon={<Route className="h-5 w-5" strokeWidth={1.75} />}
            title="暂无转发规则"
            description="配置好入口与 IX 出口节点后，即可创建双跳专线规则或单跳直连规则。"
            action={
              nodes.length > 0 ? (
                <button type="button" className="rd-btn-primary" onClick={onCreateRule}>
                  <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                  创建第一条规则
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="rd-surface overflow-hidden">
            <div className="overflow-x-auto">
              <table className="rd-table">
                <thead>
                  <tr>
                    <th>规则名称</th>
                    <th>拓扑</th>
                    <th>转发链路</th>
                    <th className="text-right">流量 (上行 / 下行)</th>
                    <th className="text-right">状态</th>
                  </tr>
                </thead>
                <tbody className="text-[13px]">
                  {sortedRules.slice(0, 8).map((r) => {
                    const stages = getRuleStages(r);
                    const hasOfflineNode = isRuleNodeOffline(r);
                    const firstTarget = r.targets.find((t) => t.enabled);
                    return (
                      <tr
                        key={r.id}
                        style={{
                          backgroundColor: hasOfflineNode ? 'var(--err-soft)' : undefined,
                        }}
                      >
                        <td className="font-medium text-[var(--text-primary)]">
                          <div className="flex items-center gap-2.5">
                            <StatusLed
                              tone={!r.enabled ? 'idle' : hasOfflineNode ? 'err' : 'ok'}
                              pulse={hasOfflineNode}
                            />
                            <span>{r.name}</span>
                          </div>
                        </td>
                        <td>
                          <div className="flex items-center gap-1.5">
                            <Badge tone={r.mode === 'ix_chain' ? 'accent' : 'neutral'}>
                              {ruleTopologyBadgeLabel(r)}
                            </Badge>
                            <Badge tone="neutral">{protocolLabel(r.protocol)}</Badge>
                          </div>
                        </td>
                        <td className="font-mono text-[12px]">
                          <div className="flex flex-wrap items-center gap-2 text-[var(--text-primary)]">
                            {stages.map((stage, stageIdx) => {
                              const activeEps = getEnabledStageNodes(stage);
                              const primaryEp = activeEps[0];
                              if (!primaryEp) return null;
                              const primaryNode = nodeById.get(primaryEp.node_id);
                              const extraCount = stage.nodes.length - 1;
                              const prevStage = stageIdx > 0 ? stages[stageIdx - 1] : null;
                              const isIxHop =
                                prevStage?.kind === 'entry' && stage.kind === 'exit';
                              const colorStyle =
                                stage.kind === 'exit'
                                  ? 'text-[var(--accent-soft-fg)] font-medium'
                                  : isEgressStageKind(stage.kind)
                                    ? 'font-medium'
                                    : '';
                              return (
                                <Fragment key={`${stage.kind}-${stageIdx}`}>
                                  {stageIdx > 0 &&
                                    (isIxHop ? (
                                      <span className="relative inline-block h-[2px] w-14 overflow-hidden rounded-full bg-[var(--border-strong)] align-middle">
                                        {r.enabled && !hasOfflineNode && (
                                          <span
                                            style={{ backgroundColor: 'var(--accent)' }}
                                            className="rd-packet-dot absolute top-[-1px] left-0 h-1 w-2.5 rounded-full"
                                          />
                                        )}
                                      </span>
                                    ) : (
                                      <ArrowRight
                                        className="h-3.5 w-3.5 text-[var(--text-muted)]"
                                        strokeWidth={1.75}
                                      />
                                    ))}
                                  <span
                                    style={
                                      isEgressStageKind(stage.kind)
                                        ? { color: 'var(--ok)' }
                                        : undefined
                                    }
                                    className={`inline-flex items-center gap-1 ${colorStyle}`}
                                  >
                                    <span>
                                      {primaryNode?.name ?? `#${primaryEp.node_id}`}:
                                      {primaryEp.port}
                                    </span>
                                    {extraCount > 0 && (
                                      <span
                                        title={stage.nodes
                                          .map(
                                            (ep) =>
                                              `${nodeById.get(ep.node_id)?.name ?? `#${ep.node_id}`}:${ep.port}`,
                                          )
                                          .join(' / ')}
                                        className="rd-chip !h-[18px] !px-1.5 !text-[10px]"
                                      >
                                        +{extraCount}
                                        {stage.kind !== 'entry'
                                          ? ` · ${lbStrategyLabel(stage.strategy)}`
                                          : ''}
                                      </span>
                                    )}
                                  </span>
                                </Fragment>
                              );
                            })}
                            <ArrowRight
                              className="h-3.5 w-3.5 text-[var(--text-muted)]"
                              strokeWidth={1.75}
                            />
                            <span className="text-[var(--text-secondary)]">
                              {firstTarget
                                ? `${firstTarget.host}:${firstTarget.port}`
                                : '—'}
                              {r.targets.filter((t) => t.enabled).length > 1 &&
                                ` (+${r.targets.filter((t) => t.enabled).length - 1})`}
                            </span>
                          </div>
                        </td>
                        <td className="text-right font-mono text-[12px] tabular text-[var(--text-secondary)]">
                          {formatBytes(r.upload_bytes)} / {formatBytes(r.download_bytes)}
                        </td>
                        <td className="text-right">
                          {hasOfflineNode ? (
                            <Badge tone="err">节点离线</Badge>
                          ) : (
                            <Badge tone={r.enabled ? 'ok' : 'neutral'}>
                              {r.enabled ? '运行中' : '已暂停'}
                            </Badge>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* Nodes health table */}
      <section className="space-y-3">
        <PanelHeader
          kicker="NODE TELEMETRY"
          title="节点状态"
          icon={<Server className="h-3.5 w-3.5" strokeWidth={1.75} />}
          actions={
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className="rd-link inline-flex items-center gap-1"
            >
              <span>管理全部节点</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          }
        />

        {loading && !data ? (
          <TableSkeleton rows={3} cols={7} />
        ) : nodes.length === 0 ? (
          <EmptyState
            icon={<Server className="h-5 w-5" strokeWidth={1.75} />}
            title="还没有接入转发节点"
            description="先添加前置入口节点和 IX 出口节点，再在服务器上启动 conduit-deck-node。"
            action={
              <button type="button" className="rd-btn-primary" onClick={onCreateNode}>
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                添加第一个节点
              </button>
            }
          />
        ) : (
          <div className="rd-surface overflow-hidden">
            <div className="overflow-x-auto">
              <table className="rd-table">
                <thead>
                  <tr>
                    <th>节点</th>
                    <th>角色</th>
                    <th>公网 / 专线内网 IP</th>
                    <th>网卡 IPv4</th>
                    <th>负载 (CPU / 内存)</th>
                    <th>实时速率 / 累计流量</th>
                    <th className="text-right">连接 / 运行时长</th>
                  </tr>
                </thead>
                <tbody className="text-[13px]">
                  {nodes.map((n) => {
                    const rate = nodeRateMap.get(n.id);
                    const downBps = rate?.download_bps ?? 0;
                    const upBps = rate?.upload_bps ?? 0;
                    const quota = n.traffic_quota;
                    const usedBytes = quota?.used_bytes ?? 0;
                    return (
                      <tr key={n.id}>
                        <td>
                          <div className="flex items-center gap-2.5">
                            <StatusLed tone={n.online ? 'ok' : 'err'} />
                            <span className="font-medium text-[var(--text-primary)]">
                              {n.name}
                            </span>
                            {resolveNodeCountry(n) && (
                              <span className="text-[12px] text-[var(--text-secondary)]">
                                <CountryLabel code={resolveNodeCountry(n)} />
                              </span>
                            )}
                            {n.region && (
                              <span className="text-[12px] text-[var(--text-muted)]">
                                {n.region}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <Badge tone={roleBadgeTone(n.role)}>{roleLabel(n.role)}</Badge>
                        </td>
                        <td className="font-mono text-[12.5px]">
                          <div className="text-[var(--text-primary)]">
                            {n.public_ip || '—'}
                          </div>
                          {n.private_ip && (
                            <div className="text-[11.5px] text-[var(--text-muted)]">
                              IX: {n.private_ip}
                            </div>
                          )}
                        </td>
                        <td className="font-mono text-[12px] text-[var(--text-secondary)]">
                          {n.interfaces.length > 0
                            ? n.interfaces.map((i) => `${i.name}:${i.ipv4}`).join(', ')
                            : '—'}
                        </td>
                        <td className="font-mono text-[12.5px] tabular">
                          {n.online && n.cpu_usage !== null && n.mem_usage !== null ? (
                            <span>
                              {n.cpu_usage.toFixed(0)}% / {n.mem_usage.toFixed(0)}%
                            </span>
                          ) : (
                            <span className="text-[var(--err)]">离线</span>
                          )}
                        </td>
                        <td className="font-mono text-[12px] tabular whitespace-nowrap">
                          {downBps > 0 || upBps > 0 ? (
                            <div
                              title={`↓ ${formatMbps(downBps)} / ↑ ${formatMbps(upBps)}`}
                              className="space-x-1.5"
                            >
                              <span style={{ color: 'var(--ok)' }}>↓{formatRate(downBps)}</span>
                              <span style={{ color: 'var(--accent-text)' }}>
                                ↑{formatRate(upBps)}
                              </span>
                            </div>
                          ) : (
                            <span className="text-[var(--text-muted)]">—</span>
                          )}
                          {usedBytes > 0 && (
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {quota && quota.cycle !== 'unlimited' && quota.limit_bytes
                                ? `${formatBytes(usedBytes)} / ${formatBytes(quota.limit_bytes)}`
                                : `累计 ${formatBytes(usedBytes)}`}
                            </div>
                          )}
                        </td>
                        <td className="text-right font-mono text-[12.5px] tabular">
                          <span>{n.active_connections}</span>
                          <span className="mx-1.5 text-[var(--text-faint)]">·</span>
                          <span className="text-[var(--text-secondary)]">
                            {n.online ? formatUptime(n.uptime_secs) : '—'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
