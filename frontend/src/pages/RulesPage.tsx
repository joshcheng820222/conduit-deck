import { Fragment, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Check,
  Copy,
  Download,
  FilePlus2,
  HelpCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Replace,
  Route,
  Search,
  Trash2,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  ForwardRule,
  HealthLevel,
  LoadBalanceStrategy,
  NodeView,
  Protocol,
  RuleDiagHop,
  RuleDiagResponse,
  RuleGroup,
  RuleLatencyReport,
  RuleMode,
} from '../api/types';
import {
  formatBytes,
  formatNodeHealthMetrics,
  lbLabel,
  protocolLabel,
  RULE_GROUP_OPTIONS,
  roleLabel,
  ruleGroupLabel,
  worstHealthLevel,
} from '../utils/format';
import {
  BatchDiagnoseModal,
  BatchImportDrawer,
  BatchReplaceTargetsModal,
  BatchSwitchNodesModal,
} from '../components/BatchRulesModals';
import {
  Badge,
  type BadgeTone,
  ConfirmDialog,
  EmptyState,
  HealthIndicator,
  TableSkeleton,
} from '../components/ui';

interface RulesPageProps {
  rules: ForwardRule[];
  nodes: NodeView[];
  ruleLatencies?: RuleLatencyReport[];
  currentRevision?: number;
  loading: boolean;
  onCreate: () => void;
  onEdit: (rule: ForwardRule) => void;
  onChanged: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

type RuleStatusFilter = 'all' | 'enabled' | 'disabled' | 'issue';

const RULE_GROUP_RANK: Record<RuleGroup, number> = {
  dedicated_only: 0,
  with_landing: 1,
  dns_relay: 2,
  telegram_relay: 3,
  other: 4,
};

function resolveEntryHost(node: NodeView | undefined): string {
  return node?.public_ip?.trim() || node?.private_ip?.trim() || '';
}

function resolveIxHost(node: NodeView | undefined): string {
  return node?.private_ip?.trim() || node?.public_ip?.trim() || '';
}

function resolveEgressHost(node: NodeView | undefined): string {
  return node?.public_ip?.trim() || node?.private_ip?.trim() || '';
}

function formatEndpoint(host: string, port: number | null | undefined): string {
  const clean = host.trim();
  if (!clean) {
    return port ? `未填节点地址:${port}` : '未填节点地址';
  }
  if (!port) {
    return clean;
  }
  if (clean.includes(':') && !clean.startsWith('[')) {
    return `[${clean}]:${port}`;
  }
  return `${clean}:${port}`;
}

function protocolMatchesListenerError(ruleProto: Protocol, errProto: string): boolean {
  if (ruleProto === 'tcp_udp') return errProto === 'tcp' || errProto === 'udp';
  return errProto === ruleProto;
}

function computeRuleSyncMeta(
  rule: ForwardRule,
  entry: NodeView | undefined,
  exit: NodeView | undefined,
  egress: NodeView | undefined,
  currentRevision?: number,
): { tone: BadgeTone; label: string; tooltip: string; hasIssue: boolean } | null {
  if (!rule.enabled) return null;

  const hops: { node: NodeView | undefined; port: number | null; title: string }[] = [
    { node: entry, port: rule.listen_port, title: '入口' },
  ];
  if (rule.mode === 'ix_chain') {
    hops.push({ node: exit, port: rule.ix_port, title: 'IX 出口' });
  }
  if (rule.egress_node_id) {
    hops.push({ node: egress, port: rule.egress_port, title: '出口' });
  }

  for (const h of hops) {
    if (h.node && h.port) {
      const err = h.node.listener_errors.find(
        (e) => e.port === h.port && protocolMatchesListenerError(rule.protocol, e.protocol),
      );
      if (err) {
        return {
          tone: 'err',
          label: '端口冲突',
          tooltip: `${h.title}节点「${h.node.name}」端口 ${h.port} 绑定失败: ${err.error}`,
          hasIssue: true,
        };
      }
    }
  }

  const offlineHop = hops.find((h) => !h.node?.online);
  if (offlineHop) {
    return {
      tone: 'warn',
      label: '节点离线',
      tooltip: `${offlineHop.title}节点「${offlineHop.node?.name ?? '未知'}」当前离线`,
      hasIssue: true,
    };
  }

  if (currentRevision !== undefined && currentRevision > 0) {
    const syncingHop = hops.find(
      (h) =>
        h.node?.applied_revision !== undefined &&
        h.node.applied_revision !== null &&
        h.node.applied_revision < currentRevision,
    );
    if (syncingHop) {
      return {
        tone: 'neutral',
        label: '同步中',
        tooltip: `等待「${syncingHop.node?.name ?? ''}」应用最新配置版本 rev=${currentRevision}`,
        hasIssue: false,
      };
    }
  }

  return {
    tone: 'ok',
    label: '已生效',
    tooltip: '链路各跳节点在线且无端口绑定异常',
    hasIssue: false,
  };
}

function isRuleHavingIssue(
  rule: ForwardRule,
  entry: NodeView | undefined,
  exit: NodeView | undefined,
  egress: NodeView | undefined,
  lat: RuleLatencyReport | undefined,
  currentRevision?: number,
): boolean {
  if (!rule.enabled) return false;
  const sync = computeRuleSyncMeta(rule, entry, exit, egress, currentRevision);
  if (sync?.hasIssue) return true;
  if (lat && lat.samples > 0 && (lat.avg_ms === null || lat.loss_pct >= 2)) {
    return true;
  }
  const healths = [
    entry?.security_health?.level,
    rule.mode === 'ix_chain' ? exit?.security_health?.level : undefined,
    rule.egress_node_id ? egress?.security_health?.level : undefined,
  ];
  return healths.some((lvl) => lvl === 'warn' || lvl === 'crit');
}

interface HopEndpointBoxProps {
  tone: 'neutral' | 'accent' | 'ok';
  nodeName: string;
  port: number | null | undefined;
  host: string;
  outboundIp?: string | null;
  outboundPrefix?: string;
  copied: boolean;
  onCopy: (endpoint: string) => void;
}

function HopEndpointBox({
  tone,
  nodeName,
  port,
  host,
  outboundIp,
  outboundPrefix = '出:',
  copied,
  onCopy,
}: HopEndpointBoxProps) {
  const cleanHost = host.trim();
  const endpointText = formatEndpoint(cleanHost, port);
  const canCopy = Boolean(cleanHost && port);
  const topLabel = port ? `${nodeName}:${port}` : nodeName;

  const boxStyle: React.CSSProperties =
    tone === 'accent'
      ? {
          backgroundColor: 'var(--accent-soft)',
          borderColor: 'color-mix(in srgb, var(--accent-soft-fg) 26%, transparent)',
          color: 'var(--accent-soft-fg)',
        }
      : tone === 'ok'
        ? {
            backgroundColor: 'var(--ok-soft)',
            borderColor: 'color-mix(in srgb, var(--ok-soft-fg) 26%, transparent)',
            color: 'var(--ok-soft-fg)',
          }
        : {
            backgroundColor: 'var(--bg-muted)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          };

  const inner = (
    <>
      <div className="flex items-center justify-between gap-1.5 leading-snug">
        <span className="font-medium whitespace-nowrap">
          {topLabel}
          {outboundIp && (
            <span className="ml-1 opacity-80">
              [{outboundPrefix}
              {outboundIp}]
            </span>
          )}
        </span>
      </div>
      <div
        className="mt-0.5 flex items-center justify-between gap-1.5 text-[11.5px] leading-snug tabular whitespace-nowrap"
        style={{
          color: tone === 'neutral' ? 'var(--text-secondary)' : 'inherit',
          opacity: tone === 'neutral' ? 1 : 0.88,
        }}
      >
        <span>{endpointText}</span>
        {canCopy &&
          (copied ? (
            <Check
              className="h-3 w-3 shrink-0"
              style={{ color: tone === 'neutral' ? 'var(--ok)' : 'currentColor' }}
              strokeWidth={2}
            />
          ) : (
            <Copy
              className="h-3 w-3 shrink-0 opacity-45 transition-opacity group-hover/hop:opacity-95"
              strokeWidth={1.75}
            />
          ))}
      </div>
    </>
  );

  if (!canCopy) {
    return (
      <div
        style={boxStyle}
        className="inline-flex flex-col rounded-[3px] border px-2.5 py-1 text-left"
      >
        {inner}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onCopy(endpointText)}
      style={boxStyle}
      title={`点击复制 ${endpointText}`}
      aria-label={`复制节点地址 ${endpointText}`}
      className="group/hop inline-flex flex-col rounded-[3px] border px-2.5 py-1 text-left transition-colors hover:brightness-[0.98] cursor-pointer"
    >
      {inner}
    </button>
  );
}

function renderLatencyCell(lat: RuleLatencyReport | undefined, protocol: Protocol) {
  if (!lat) {
    if (protocol === 'udp') {
      return (
        <div>
          <div className="text-[var(--text-secondary)]">纯 UDP 免握测</div>
          <div className="text-[11px] text-[var(--text-muted)]">支持右侧逐跳诊断</div>
        </div>
      );
    }
    return (
      <div>
        <div className="text-[var(--text-muted)]">等待上报</div>
        <div className="text-[11px] text-[var(--text-muted)]">10s × 60 均值</div>
      </div>
    );
  }
  if (lat.avg_ms === null) {
    return (
      <div>
        <div style={{ color: 'var(--err)' }} className="font-medium">
          探测超时
        </div>
        <div className="text-[11px] text-[var(--text-muted)]">
          丢包 {lat.loss_pct.toFixed(0)}% ({lat.samples}/60)
        </div>
      </div>
    );
  }
  const toneColor =
    lat.avg_ms <= 50 ? 'var(--ok)' : lat.avg_ms <= 150 ? 'var(--warn-soft-fg)' : 'var(--err)';
  const currentLabel = lat.last_ms !== null ? `${lat.last_ms.toFixed(1)}ms` : '超时';
  return (
    <div>
      <div style={{ color: toneColor }} className="font-medium">
        {lat.avg_ms.toFixed(1)} ms
      </div>
      <div className="text-[11px] text-[var(--text-muted)]">
        当前 {currentLabel} · {lat.samples}/60
        {lat.loss_pct > 0 ? ` · 丢包 ${lat.loss_pct.toFixed(0)}%` : ''}
      </div>
    </div>
  );
}

function renderRuleHealthCell(
  rule: ForwardRule,
  entry: NodeView | undefined,
  exit: NodeView | undefined,
  egress: NodeView | undefined,
  lat: RuleLatencyReport | undefined,
) {
  const pathOnline =
    rule.enabled &&
    Boolean(entry?.online) &&
    (rule.mode !== 'ix_chain' || Boolean(exit?.online)) &&
    (!rule.egress_node_id || Boolean(egress?.online));
  if (!pathOnline) {
    return <span className="text-[var(--text-muted)]">—</span>;
  }

  const entryHealth = entry?.security_health ?? null;
  const exitHealth = rule.mode === 'ix_chain' ? (exit?.security_health ?? null) : null;
  const egressHealth = rule.egress_node_id ? (egress?.security_health ?? null) : null;

  let latLevel: HealthLevel | null = null;
  let latLine: string | null = null;
  if (lat && lat.samples > 0) {
    if (lat.avg_ms === null) {
      latLevel = 'crit';
      latLine = `端内探测全部超时 (丢包 ${lat.loss_pct.toFixed(0)}%)`;
    } else if (lat.loss_pct >= 15) {
      latLevel = 'crit';
      latLine = `端内严重丢包 (${lat.loss_pct.toFixed(0)}%)`;
    } else if (
      lat.avg_ms >= 5 &&
      lat.last_ms !== null &&
      lat.last_ms > lat.avg_ms * 2.5 &&
      lat.last_ms - lat.avg_ms > 35
    ) {
      latLevel = 'crit';
      latLine = `端内延迟骤增 (当前 ${lat.last_ms.toFixed(1)}ms vs 均值 ${lat.avg_ms.toFixed(1)}ms)`;
    } else if (lat.loss_pct >= 2) {
      latLevel = 'warn';
      latLine = `端内出现丢包 (${lat.loss_pct.toFixed(0)}%)`;
    } else if (
      lat.avg_ms >= 5 &&
      lat.last_ms !== null &&
      lat.last_ms > lat.avg_ms * 1.6 &&
      lat.last_ms - lat.avg_ms > 18
    ) {
      latLevel = 'warn';
      latLine = `端内延迟偏高 (当前 ${lat.last_ms.toFixed(1)}ms vs 均值 ${lat.avg_ms.toFixed(1)}ms)`;
    } else {
      latLevel = 'ok';
      const cur = lat.last_ms !== null ? `${lat.last_ms.toFixed(1)}ms` : '—';
      latLine = `端内延迟正常: 当前 ${cur} / 均值 ${lat.avg_ms.toFixed(1)}ms`;
    }
  }

  if (rule.egress_node_id) {
    if (!egressHealth && latLevel === null) {
      return (
        <HealthIndicator
          state="pending"
          labelOverride="待测"
          tooltip="等待出口节点内核遥测与端内延迟采样上报"
        />
      );
    }
    const lines: string[] = [];
    if (egressHealth) {
      lines.push(
        ...formatNodeHealthMetrics(egressHealth, `出口 ${egress?.name ?? ''}`.trim()),
      );
    }
    if (latLine) {
      lines.push(latLine);
    }
    if (exitHealth && exitHealth.level !== 'ok') {
      const s = exitHealth.reasons.length > 0 ? exitHealth.reasons.join('；') : '异常';
      lines.push(
        `参考·IX 出口 ${exit?.name ?? ''} 当前${exitHealth.level === 'crit' ? '异常' : '警戒'}: ${s}`,
      );
    }
    if (entryHealth && entryHealth.level !== 'ok') {
      const s = entryHealth.reasons.length > 0 ? entryHealth.reasons.join('；') : '异常';
      lines.push(
        `参考·入口 ${entry?.name ?? ''} 当前${entryHealth.level === 'crit' ? '异常' : '警戒'}: ${s}`,
      );
    }
    const combinedLevel = worstHealthLevel(egressHealth?.level, latLevel);
    return <HealthIndicator state={combinedLevel} tooltip={lines.join('\n')} />;
  }

  if (rule.mode === 'ix_chain') {
    if (!exitHealth && latLevel === null) {
      return (
        <HealthIndicator
          state="pending"
          labelOverride="待测"
          tooltip="等待 IX 出口节点内核遥测与端内延迟采样上报"
        />
      );
    }
    const lines: string[] = [];
    if (exitHealth) {
      lines.push(...formatNodeHealthMetrics(exitHealth, `IX 出口 ${exit?.name ?? ''}`.trim()));
    }
    if (latLine) {
      lines.push(latLine);
    }
    if (entryHealth && entryHealth.level !== 'ok') {
      const entrySummary =
        entryHealth.reasons.length > 0 ? entryHealth.reasons.join('；') : '异常';
      lines.push(
        `参考·入口 ${entry?.name ?? ''} 当前${entryHealth.level === 'crit' ? '异常' : '警戒'}: ${entrySummary}`,
      );
    }
    const combinedLevel = worstHealthLevel(exitHealth?.level, latLevel);
    return <HealthIndicator state={combinedLevel} tooltip={lines.join('\n')} />;
  }

  if (!entryHealth && latLevel === null) {
    return (
      <HealthIndicator
        state="pending"
        labelOverride="待测"
        tooltip="等待节点内核安全遥测与端内延迟采样上报"
      />
    );
  }

  const lines: string[] = [];
  if (entryHealth) {
    lines.push(...formatNodeHealthMetrics(entryHealth, entry?.name?.trim()));
  }
  if (latLine) {
    lines.push(latLine);
  }

  const combinedLevel = worstHealthLevel(entryHealth?.level, latLevel);
  return <HealthIndicator state={combinedLevel} tooltip={lines.join('\n')} />;
}

function DiagHopCard({ hop }: { hop: RuleDiagHop }) {
  const okCount = hop.results.filter((r) => r.ok).length;
  const totalCount = hop.results.length;
  const titleText =
    hop.hop_index > 0 ? `${hop.node_name} (hop=${hop.hop_index})` : hop.node_name;

  return (
    <div
      style={{
        borderColor: 'var(--border)',
        backgroundColor: 'var(--bg-surface)',
      }}
      className="overflow-hidden rounded-[4px] border"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{
              backgroundColor: hop.ok ? 'var(--ok)' : 'var(--err)',
            }}
          />
          <span className="font-semibold text-[13.5px] text-[var(--text-primary)]">
            {titleText}
          </span>
          {hop.node_region && (
            <span className="text-[11.5px] text-[var(--text-muted)]">
              [{hop.node_region}]
            </span>
          )}
        </div>
        <Badge tone="accent" className="font-mono text-[11px]">
          NODE: {hop.node_id}
        </Badge>
      </div>

      <div className="px-4 pb-3.5">
        <div
          style={{ borderColor: 'var(--border)' }}
          className="overflow-hidden rounded-[3px] border text-[12.5px]"
        >
          <table className="w-full border-collapse text-left">
            <thead>
              <tr
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--bg-muted)',
                }}
                className="border-b text-[12px] font-medium text-[var(--text-secondary)]"
              >
                <th className="w-16 px-3 py-1.5">名称</th>
                <th className="px-3 py-1.5">诊断结果详情</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="px-3 py-2.5 align-top font-mono text-[var(--text-secondary)]">
                  0
                </td>
                <td className="px-3 py-2.5 align-top font-mono text-[12px] leading-relaxed">
                  {hop.error ? (
                    <div style={{ color: 'var(--err)' }}>{hop.error}</div>
                  ) : totalCount === 0 ? (
                    <div className="text-[var(--text-muted)]">无检测目标</div>
                  ) : (
                    <div className="space-y-0.5">
                      <div className="text-[var(--text-secondary)]">
                        目标地址数: {okCount}/{totalCount}
                      </div>
                      {hop.results.map((item, idx) => (
                        <div
                          key={`${item.target}-${idx}`}
                          style={{
                            color: item.ok ? 'var(--text-primary)' : 'var(--err)',
                          }}
                        >
                          {item.ok
                            ? `[${idx}] ${item.latency_ms !== null ? `用时 ${item.latency_ms} ms` : '投递正常'} 地址: ${item.target}${item.detail ? ` (${item.detail})` : ''}`
                            : `[${idx}] 失败 地址: ${item.target} (${item.error || '连接失败'})`}
                        </div>
                      ))}
                    </div>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export function RulesPage({
  rules,
  nodes,
  ruleLatencies = [],
  currentRevision,
  loading,
  onCreate,
  onEdit,
  onChanged,
  onNotify,
}: RulesPageProps) {
  const [query, setQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<'all' | RuleMode>('all');
  const [groupFilter, setGroupFilter] = useState<'all' | RuleGroup>('all');
  const [nodeFilter, setNodeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<RuleStatusFilter>('all');

  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [switchNodesOpen, setSwitchNodesOpen] = useState(false);
  const [replaceTargetsOpen, setReplaceTargetsOpen] = useState(false);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);

  const [batchDiagOpen, setBatchDiagOpen] = useState(false);
  const [batchDiagBusy, setBatchDiagBusy] = useState(false);
  const [batchDiagResults, setBatchDiagResults] = useState<RuleDiagResponse[]>([]);
  const [batchDiagError, setBatchDiagError] = useState<string | null>(null);

  const [deleting, setDeleting] = useState<ForwardRule | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [diagRule, setDiagRule] = useState<ForwardRule | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagResult, setDiagResult] = useState<RuleDiagResponse | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);

  const handleCopyEndpoint = async (key: string, endpoint: string) => {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopiedKey(key);
      onNotify('ok', `已复制节点地址 ${endpoint}`);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      onNotify('err', '浏览器阻止了剪贴板写入，请直接选中文本复制');
    }
  };

  const runDiagnose = async (rule: ForwardRule) => {
    setDiagRule(rule);
    setDiagBusy(true);
    setDiagResult(null);
    setDiagError(null);
    try {
      const res = await api.diagnoseRule(rule.id);
      setDiagResult(res);
    } catch (err) {
      setDiagError(err instanceof Error ? err.message : '诊断请求失败');
    } finally {
      setDiagBusy(false);
    }
  };

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const latencyMap = useMemo(
    () => new Map(ruleLatencies.map((l) => [l.rule_id, l])),
    [ruleLatencies],
  );

  const validSelectedIds = useMemo(() => {
    const ruleIdSet = new Set(rules.map((r) => r.id));
    const next = new Set<number>();
    for (const id of selectedIds) {
      if (ruleIdSet.has(id)) next.add(id);
    }
    return next;
  }, [rules, selectedIds]);

  const selectedRules = useMemo(
    () => rules.filter((r) => validSelectedIds.has(r.id)),
    [rules, validSelectedIds],
  );

  const issueCount = useMemo(
    () =>
      rules.filter((r) =>
        isRuleHavingIssue(
          r,
          nodeMap.get(r.entry_node_id),
          r.exit_node_id ? nodeMap.get(r.exit_node_id) : undefined,
          r.egress_node_id ? nodeMap.get(r.egress_node_id) : undefined,
          latencyMap.get(r.id),
          currentRevision,
        ),
      ).length,
    [rules, nodeMap, latencyMap, currentRevision],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filterNid = nodeFilter === 'all' ? null : Number(nodeFilter);

    const matched = rules.filter((r) => {
      if (modeFilter !== 'all' && r.mode !== modeFilter) return false;
      const g = r.rule_group || 'other';
      if (groupFilter !== 'all' && g !== groupFilter) return false;
      if (
        filterNid !== null &&
        r.entry_node_id !== filterNid &&
        r.exit_node_id !== filterNid &&
        r.egress_node_id !== filterNid
      ) {
        return false;
      }

      const entryNode = nodeMap.get(r.entry_node_id);
      const exitNode = r.exit_node_id ? nodeMap.get(r.exit_node_id) : undefined;
      const egressNode = r.egress_node_id ? nodeMap.get(r.egress_node_id) : undefined;

      if (statusFilter === 'enabled' && !r.enabled) return false;
      if (statusFilter === 'disabled' && r.enabled) return false;
      if (
        statusFilter === 'issue' &&
        !isRuleHavingIssue(
          r,
          entryNode,
          exitNode,
          egressNode,
          latencyMap.get(r.id),
          currentRevision,
        )
      ) {
        return false;
      }

      if (!q) return true;
      const entryName = entryNode?.name ?? '';
      const exitName = exitNode?.name ?? '';
      const egressName = egressNode?.name ?? '';
      const entryHost = resolveEntryHost(entryNode);
      const exitHost = resolveIxHost(exitNode);
      const egressHost = resolveEgressHost(egressNode);
      const targetsStr = r.targets.map((t) => `${t.host}:${t.port}`).join(' ');
      return (
        r.name.toLowerCase().includes(q) ||
        r.remark.toLowerCase().includes(q) ||
        ruleGroupLabel(g).toLowerCase().includes(q) ||
        entryName.toLowerCase().includes(q) ||
        exitName.toLowerCase().includes(q) ||
        egressName.toLowerCase().includes(q) ||
        entryHost.toLowerCase().includes(q) ||
        exitHost.toLowerCase().includes(q) ||
        egressHost.toLowerCase().includes(q) ||
        String(r.listen_port).includes(q) ||
        (r.ix_port ? String(r.ix_port).includes(q) : false) ||
        (r.egress_port ? String(r.egress_port).includes(q) : false) ||
        targetsStr.toLowerCase().includes(q)
      );
    });

    return matched.sort((a, b) => {
      const ga = RULE_GROUP_RANK[a.rule_group || 'other'] ?? 99;
      const gb = RULE_GROUP_RANK[b.rule_group || 'other'] ?? 99;
      if (ga !== gb) return ga - gb;
      return a.id - b.id;
    });
  }, [
    rules,
    modeFilter,
    groupFilter,
    nodeFilter,
    statusFilter,
    query,
    nodeMap,
    latencyMap,
    currentRevision,
  ]);

  const groupedSections = useMemo(() => {
    const map = new Map<RuleGroup, ForwardRule[]>();
    for (const rule of filtered) {
      const g: RuleGroup = rule.rule_group || 'other';
      const list = map.get(g);
      if (list) {
        list.push(rule);
      } else {
        map.set(g, [rule]);
      }
    }
    return RULE_GROUP_OPTIONS.filter((opt) => map.has(opt.value)).map((opt) => ({
      group: opt.value,
      label: opt.label,
      items: map.get(opt.value)!,
    }));
  }, [filtered]);

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((r) => validSelectedIds.has(r.id));

  const toggleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const r of filtered) next.delete(r.id);
      } else {
        for (const r of filtered) next.add(r.id);
      }
      return next;
    });
  };

  const toggleSelectGroup = (items: ForwardRule[]) => {
    const allInGroup = items.every((r) => validSelectedIds.has(r.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allInGroup) {
        for (const r of items) next.delete(r.id);
      } else {
        for (const r of items) next.add(r.id);
      }
      return next;
    });
  };

  const toggleSelectRow = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleExportJson = (exportRules: ForwardRule[]) => {
    if (exportRules.length === 0) {
      onNotify('err', '没有可导出的规则');
      return;
    }
    const cleanPayload = exportRules.map((r) => ({
      name: r.name,
      enabled: r.enabled,
      mode: r.mode,
      protocol: r.protocol,
      entry_node_id: r.entry_node_id,
      listen_port: r.listen_port,
      entry_outbound_ip: r.entry_outbound_ip,
      exit_node_id: r.exit_node_id,
      ix_port: r.ix_port,
      exit_outbound_ip: r.exit_outbound_ip,
      egress_node_id: r.egress_node_id,
      egress_port: r.egress_port,
      egress_outbound_ip: r.egress_outbound_ip,
      egress_proxy_protocol: r.egress_proxy_protocol,
      targets: r.targets,
      load_balance_strategy: r.load_balance_strategy,
      proxy_protocol_send: r.proxy_protocol_send,
      ix_proxy_protocol: r.ix_proxy_protocol,
      rule_group: r.rule_group,
      remark: r.remark,
    }));

    const blob = new Blob([JSON.stringify(cleanPayload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `conduit-deck-rules-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onNotify('ok', `已导出 ${exportRules.length} 条规则 JSON`);
  };

  const runQuickBatchOp = async (
    action:
      | { op: 'enable' }
      | { op: 'disable' }
      | { op: 'set_group'; rule_group: RuleGroup }
      | { op: 'set_load_balance'; load_balance_strategy: LoadBalanceStrategy },
    labelText: string,
  ) => {
    const ids = Array.from(validSelectedIds);
    if (ids.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      const res = await api.batchRules({ rule_ids: ids, action });
      onNotify('ok', `已${labelText} (${res.affected_count} 条规则)`);
      onChanged();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '批量操作失败');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDeleteConfirm = async () => {
    const ids = Array.from(validSelectedIds);
    if (ids.length === 0) return;
    setBatchBusy(true);
    try {
      const res = await api.batchRules({ rule_ids: ids, action: { op: 'delete' } });
      onNotify('ok', `已批量删除 ${res.affected_count} 条规则并释放端口`);
      setSelectedIds(new Set());
      setConfirmBatchDelete(false);
      onChanged();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '批量删除失败');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleRunBatchDiagnose = async () => {
    const ids = Array.from(validSelectedIds).slice(0, 30);
    if (ids.length === 0) return;
    setBatchDiagOpen(true);
    setBatchDiagBusy(true);
    setBatchDiagResults([]);
    setBatchDiagError(null);
    try {
      const res = await api.batchDiagnoseRules(ids);
      setBatchDiagResults(res);
    } catch (err) {
      setBatchDiagError(err instanceof Error ? err.message : '批量诊断失败');
    } finally {
      setBatchDiagBusy(false);
    }
  };

  const handleToggle = async (rule: ForwardRule) => {
    setBusyId(rule.id);
    try {
      await api.toggleRule(rule.id);
      onNotify('ok', rule.enabled ? `已暂停 ${rule.name}` : `已启用 ${rule.name}`);
      onChanged();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '切换失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setBusyId(deleting.id);
    try {
      await api.deleteRule(deleting.id);
      onNotify('ok', `已删除规则 ${deleting.name}`);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(deleting.id);
        return next;
      });
      setDeleting(null);
      onChanged();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusyId(null);
    }
  };

  const showGroupHeaders = groupFilter === 'all' && groupedSections.length > 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            专线规则
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            一屏编排多跳管道、按节点精准筛选、勾选批量切线/换目标 IP，以及文本与 JSON 批量导入导出
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="rd-btn-secondary"
            disabled={rules.length === 0}
            onClick={() =>
              handleExportJson(
                selectedRules.length > 0 ? selectedRules : filtered.length > 0 ? filtered : rules,
              )
            }
            title="导出已选规则或当前筛选列表为 JSON"
          >
            <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
            {selectedRules.length > 0
              ? `导出所选 (${selectedRules.length})`
              : '导出 JSON'}
          </button>
          <button
            type="button"
            className="rd-btn-secondary"
            disabled={nodes.length === 0}
            onClick={() => setImportOpen(true)}
          >
            <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.75} />
            批量添加 / 导入
          </button>
          <button
            type="button"
            className="rd-btn-primary"
            onClick={onCreate}
            disabled={nodes.length === 0}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            新建规则
          </button>
        </div>
      </div>

      {/* Mode tabs + Node filter + Status filter + Search */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-surface)' }}
            className="inline-flex rounded-[4px] border p-0.5"
          >
            {(
              [
                { key: 'all', label: `全部 (${rules.length})` },
                {
                  key: 'ix_chain',
                  label: `IX 专线 (${rules.filter((r) => r.mode === 'ix_chain').length})`,
                },
                {
                  key: 'direct',
                  label: `单跳直连 (${rules.filter((r) => r.mode === 'direct').length})`,
                },
              ] as const
            ).map((tab) => {
              const active = modeFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setModeFilter(tab.key)}
                  style={{
                    backgroundColor: active ? 'var(--bg-muted)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                  className="rounded-[2px] px-3 py-1 text-[12.5px] font-medium transition-colors cursor-pointer"
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <select
            aria-label="按涉及节点筛选"
            className="rd-input h-8 w-auto min-w-[160px] text-[12.5px]"
            value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value)}
          >
            <option value="all">全部涉及节点</option>
            {nodes.map((n) => (
              <option key={n.id} value={String(n.id)}>
                [{roleLabel(n.role)}] {n.name}
              </option>
            ))}
          </select>

          <select
            aria-label="按运行状态筛选"
            className="rd-input h-8 w-auto min-w-[132px] text-[12.5px]"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as RuleStatusFilter)}
          >
            <option value="all">全部状态</option>
            <option value="enabled">启用中 ({rules.filter((r) => r.enabled).length})</option>
            <option value="disabled">已暂停 ({rules.filter((r) => !r.enabled).length})</option>
            <option value="issue">异常 / 告警 ({issueCount})</option>
          </select>
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
            strokeWidth={1.75}
          />
          <input
            className="rd-input pl-8 h-8 text-[12.5px]"
            placeholder="搜索规则 / 节点 / IP域名 / 端口..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {/* Group filter pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setGroupFilter('all')}
          style={{
            backgroundColor: groupFilter === 'all' ? 'var(--accent-soft)' : 'var(--bg-surface)',
            borderColor: groupFilter === 'all' ? 'var(--accent)' : 'var(--border)',
            color: groupFilter === 'all' ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
          }}
          className="rounded-[3px] border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer"
        >
          全部分组 ({rules.length})
        </button>
        {RULE_GROUP_OPTIONS.map((opt) => {
          const cnt = rules.filter((r) => (r.rule_group || 'other') === opt.value).length;
          const active = groupFilter === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => setGroupFilter(opt.value)}
              style={{
                backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                borderColor: active ? 'var(--accent)' : 'var(--border)',
                color: active ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
              }}
              className="rounded-[3px] border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer"
            >
              {opt.label} ({cnt})
            </button>
          );
        })}
      </div>

      {/* Sticky Batch Operations Toolbar when rules are selected */}
      {validSelectedIds.size > 0 && (
        <div
          style={{
            borderColor: 'var(--accent)',
            backgroundColor: 'var(--bg-surface-solid)',
            boxShadow: 'var(--shadow-dialog)',
          }}
          className="sticky top-14 z-20 flex flex-wrap items-center justify-between gap-2.5 rounded-[4px] border px-4 py-2.5"
        >
          <div className="flex items-center gap-2.5 text-[13px]">
            <Badge tone="accent" className="font-mono">
              已选 {validSelectedIds.size} 条
            </Badge>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline cursor-pointer"
            >
              取消选择
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => runQuickBatchOp({ op: 'enable' }, '批量启用')}
              className="rd-btn-secondary h-8 px-2.5 text-[12px]"
            >
              <Play className="h-3.5 w-3.5 text-[var(--ok)]" strokeWidth={1.75} />
              启用
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => runQuickBatchOp({ op: 'disable' }, '批量暂停')}
              className="rd-btn-secondary h-8 px-2.5 text-[12px]"
            >
              <Pause className="h-3.5 w-3.5" strokeWidth={1.75} />
              暂停
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => setSwitchNodesOpen(true)}
              className="rd-btn-secondary h-8 px-2.5 text-[12px]"
            >
              <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} />
              批量切线
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => setReplaceTargetsOpen(true)}
              className="rd-btn-secondary h-8 px-2.5 text-[12px]"
            >
              <Replace className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} />
              替换目标 IP
            </button>

            <select
              aria-label="批量修改分组"
              disabled={batchBusy}
              value=""
              onChange={(e) => {
                const g = e.target.value as RuleGroup;
                if (!g) return;
                runQuickBatchOp(
                  { op: 'set_group', rule_group: g },
                  `批量移动至「${ruleGroupLabel(g)}」`,
                );
              }}
              className="rd-input h-8 w-auto text-[12px]"
            >
              <option value="">改分组…</option>
              {RULE_GROUP_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              aria-label="批量修改调度策略"
              disabled={batchBusy}
              value=""
              onChange={(e) => {
                const lb = e.target.value as LoadBalanceStrategy;
                if (!lb) return;
                runQuickBatchOp(
                  { op: 'set_load_balance', load_balance_strategy: lb },
                  `批量设为「${lbLabel(lb)}」`,
                );
              }}
              className="rd-input h-8 w-auto text-[12px]"
            >
              <option value="">改策略…</option>
              <option value="failover">故障转移</option>
              <option value="round_robin">轮询均衡</option>
              <option value="first">仅主目标</option>
            </select>

            <button
              type="button"
              disabled={batchBusy}
              onClick={handleRunBatchDiagnose}
              className="rd-btn-secondary h-8 px-2.5 text-[12px]"
              title="并发探测所选规则（单次最多前 30 条）"
            >
              <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.75} />
              批量诊断
            </button>

            <button
              type="button"
              disabled={batchBusy}
              onClick={() => setConfirmBatchDelete(true)}
              className="rd-btn-danger h-8 px-2.5 text-[12px]"
            >
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              删除
            </button>
          </div>
        </div>
      )}

      {loading && rules.length === 0 ? (
        <TableSkeleton rows={5} cols={9} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Route className="h-5 w-5" strokeWidth={1.75} />}
          title={rules.length === 0 ? '还没有配置任何转发规则' : '没有匹配的规则'}
          description={
            nodes.length === 0
              ? '请先前往节点管理添加入口与 IX 出口节点。'
              : rules.length === 0
                ? '点击右上角“新建规则”或“批量添加 / 导入”，秒级下发单跳或多跳专线管道。'
                : '试试重置筛选条件或清空搜索关键字。'
          }
          action={
            rules.length === 0 && nodes.length > 0 ? (
              <button type="button" className="rd-btn-primary" onClick={onCreate}>
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                新建规则
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="rd-surface overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr
                style={{ borderColor: 'var(--border)' }}
                className="border-b text-[12px] font-medium text-[var(--text-secondary)]"
              >
                <th className="w-10 px-3 py-2.5 text-center">
                  <input
                    type="checkbox"
                    aria-label="全选当前筛选规则"
                    checked={allFilteredSelected}
                    onChange={toggleSelectAllFiltered}
                    className="h-3.5 w-3.5 accent-[var(--accent)] cursor-pointer"
                  />
                </th>
                <th className="px-4 py-2.5 whitespace-nowrap">规则与同步回执</th>
                <th className="px-4 py-2.5 whitespace-nowrap">协议与策略</th>
                <th className="px-4 py-2.5 whitespace-nowrap">链路编排（入口 → IX 出口 → 目标）</th>
                <th
                  className="px-4 py-2.5 text-right whitespace-nowrap"
                  title="由规则入口节点每 10 秒 TCP 探测真实下一跳（IX 出口或直连目标）一次，取最近 60 次平均延迟"
                >
                  端内延迟
                </th>
                <th
                  className="px-4 py-2.5 text-center whitespace-nowrap"
                  title="综合出口/入口节点内核安全遥测（DDoS、SYN 半连接、丢包、SSH 扫段）与端内延迟波动"
                >
                  出口健康度
                </th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">流量 (↑ / ↓)</th>
                <th className="px-4 py-2.5 text-center whitespace-nowrap">启用</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)] text-[13px]">
              {groupedSections.map((section) => {
                const groupAllChecked = section.items.every((r) =>
                  validSelectedIds.has(r.id),
                );
                return (
                  <Fragment key={section.group}>
                    {showGroupHeaders && (
                      <tr style={{ backgroundColor: 'var(--bg-muted)' }}>
                        <td className="px-3 py-1.5 text-center">
                          <input
                            type="checkbox"
                            aria-label={`选择分组 ${section.label}`}
                            checked={groupAllChecked}
                            onChange={() => toggleSelectGroup(section.items)}
                            className="h-3.5 w-3.5 accent-[var(--accent)] cursor-pointer"
                          />
                        </td>
                        <td colSpan={8} className="px-4 py-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                              {section.label}
                            </span>
                            <span className="font-mono text-[11px] tabular text-[var(--text-secondary)]">
                              {section.items.length} 条
                            </span>
                          </div>
                        </td>
                      </tr>
                    )}
                    {section.items.map((rule) => {
                      const entry = nodeMap.get(rule.entry_node_id);
                      const exit = rule.exit_node_id
                        ? nodeMap.get(rule.exit_node_id)
                        : undefined;
                      const egress = rule.egress_node_id
                        ? nodeMap.get(rule.egress_node_id)
                        : undefined;
                      const enabledTargets = rule.targets.filter((t) => t.enabled);

                      const entryHost = resolveEntryHost(entry);
                      const exitHost = resolveIxHost(exit);
                      const egressHost = resolveEgressHost(egress);

                      const checked = validSelectedIds.has(rule.id);
                      const syncMeta = computeRuleSyncMeta(
                        rule,
                        entry,
                        exit,
                        egress,
                        currentRevision,
                      );

                      return (
                        <tr
                          key={rule.id}
                          style={
                            checked
                              ? { backgroundColor: 'var(--accent-soft)' }
                              : undefined
                          }
                          className={`hover:bg-[var(--bg-muted)]/60 ${
                            !rule.enabled ? 'opacity-65' : ''
                          }`}
                        >
                          <td className="px-3 py-3 align-top text-center">
                            <input
                              type="checkbox"
                              aria-label={`选择规则 ${rule.name}`}
                              checked={checked}
                              onChange={() => toggleSelectRow(rule.id)}
                              className="mt-1 h-3.5 w-3.5 accent-[var(--accent)] cursor-pointer"
                            />
                          </td>

                          <td className="px-4 py-3 align-top">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-[var(--text-primary)]">
                                {rule.name}
                              </span>
                              {syncMeta && (
                                <span title={syncMeta.tooltip} className="cursor-help">
                                  <Badge tone={syncMeta.tone}>{syncMeta.label}</Badge>
                                </span>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <Badge tone={rule.mode === 'ix_chain' ? 'accent' : 'neutral'}>
                                {rule.mode === 'ix_chain'
                                  ? rule.egress_node_id
                                    ? 'IX + 出口三跳'
                                    : 'IX 专线'
                                  : rule.egress_node_id
                                    ? '通用 + 出口'
                                    : '直连'}
                              </Badge>
                              <Badge tone="neutral">{ruleGroupLabel(rule.rule_group)}</Badge>
                              {rule.remark && (
                                <span className="text-[11.5px] text-[var(--text-muted)] truncate max-w-[160px]">
                                  {rule.remark}
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="px-4 py-3 align-top">
                            <div className="flex flex-wrap items-center gap-1">
                              <Badge tone="neutral">{protocolLabel(rule.protocol)}</Badge>
                              <Badge tone="neutral">{lbLabel(rule.load_balance_strategy)}</Badge>
                            </div>
                            <div className="mt-1 flex flex-wrap gap-1">
                              {rule.ix_proxy_protocol && (
                                <Badge tone="ok">内网 PP v2</Badge>
                              )}
                              {rule.egress_proxy_protocol && (
                                <Badge tone="ok">出口 PP v2</Badge>
                              )}
                              {rule.proxy_protocol_send !== 'off' && (
                                <Badge tone="warn">落地 PP {rule.proxy_protocol_send}</Badge>
                              )}
                            </div>
                          </td>

                          <td className="px-4 py-3 align-top font-mono text-[12px]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <HopEndpointBox
                                tone="neutral"
                                nodeName={entry?.name ?? `#${rule.entry_node_id}`}
                                port={rule.listen_port}
                                host={entryHost}
                                outboundIp={rule.entry_outbound_ip}
                                outboundPrefix="出:"
                                copied={copiedKey === `entry-${rule.id}`}
                                onCopy={(ep) => handleCopyEndpoint(`entry-${rule.id}`, ep)}
                              />

                              {rule.mode === 'ix_chain' && exit && (
                                <>
                                  <ArrowRight
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                    strokeWidth={1.75}
                                  />
                                  <HopEndpointBox
                                    tone="accent"
                                    nodeName={exit.name}
                                    port={rule.ix_port}
                                    host={exitHost}
                                    outboundIp={rule.exit_outbound_ip}
                                    outboundPrefix="出:"
                                    copied={copiedKey === `exit-${rule.id}`}
                                    onCopy={(ep) => handleCopyEndpoint(`exit-${rule.id}`, ep)}
                                  />
                                </>
                              )}

                              {egress && (
                                <>
                                  <ArrowRight
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                    strokeWidth={1.75}
                                  />
                                  <HopEndpointBox
                                    tone="ok"
                                    nodeName={egress.name}
                                    port={rule.egress_port}
                                    host={egressHost}
                                    outboundIp={rule.egress_outbound_ip}
                                    outboundPrefix="出:"
                                    copied={copiedKey === `egress-${rule.id}`}
                                    onCopy={(ep) => handleCopyEndpoint(`egress-${rule.id}`, ep)}
                                  />
                                </>
                              )}

                              <ArrowRight
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                strokeWidth={1.75}
                              />

                              <span className="text-[var(--text-secondary)] leading-snug">
                                {enabledTargets
                                  .map((t) => formatEndpoint(t.host, t.port))
                                  .join(', ')}
                              </span>
                            </div>
                          </td>

                          <td className="px-4 py-3 align-top text-right font-mono text-[12px] tabular whitespace-nowrap">
                            {rule.enabled ? (
                              renderLatencyCell(latencyMap.get(rule.id), rule.protocol)
                            ) : (
                              <span className="text-[var(--text-muted)]">—</span>
                            )}
                          </td>

                          <td className="px-4 py-3 align-top text-center whitespace-nowrap">
                            {renderRuleHealthCell(
                              rule,
                              entry,
                              exit,
                              egress,
                              latencyMap.get(rule.id),
                            )}
                          </td>

                          <td className="px-4 py-3 align-top text-right font-mono text-[12px] tabular text-[var(--text-secondary)] whitespace-nowrap">
                            <div>↑ {formatBytes(rule.upload_bytes)}</div>
                            <div className="text-[var(--text-muted)]">
                              ↓ {formatBytes(rule.download_bytes)}
                            </div>
                          </td>

                          <td className="px-4 py-3 align-top text-center">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={rule.enabled}
                              aria-label={`切换 ${rule.name} 启用状态`}
                              disabled={busyId === rule.id}
                              onClick={() => handleToggle(rule)}
                              style={{
                                backgroundColor: rule.enabled
                                  ? 'var(--accent)'
                                  : 'var(--border-strong)',
                              }}
                              className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer"
                            >
                              <span
                                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                                  rule.enabled ? 'translate-x-4.5' : 'translate-x-1'
                                }`}
                              />
                            </button>
                          </td>

                          <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => runDiagnose(rule)}
                                title="逐跳链路诊断"
                                aria-label={`诊断链路 ${rule.name}`}
                                className="rounded-[3px] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--accent-text)] cursor-pointer"
                              >
                                <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                              <button
                                type="button"
                                onClick={() => onEdit(rule)}
                                aria-label={`编辑 ${rule.name}`}
                                className="rounded-[3px] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleting(rule)}
                                aria-label={`删除 ${rule.name}`}
                                className="rounded-[3px] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {diagRule && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`诊断结果 #${diagRule.id}`}
        >
          <div
            className="fixed inset-0 bg-black/45"
            onClick={() => !diagBusy && setDiagRule(null)}
          />
          <div
            style={{
              backgroundColor: 'var(--bg-surface-solid)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-drawer)',
            }}
            className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col rounded-[4px] border"
          >
            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">
                  诊断结果 (#{diagRule.id})
                </h2>
                <Badge tone={diagRule.mode === 'ix_chain' ? 'accent' : 'neutral'}>
                  {diagRule.mode === 'ix_chain'
                    ? diagRule.egress_node_id
                      ? 'IX + 出口三跳'
                      : 'IX 双跳'
                    : diagRule.egress_node_id
                      ? '通用 + 出口双跳'
                      : '单跳直连'}
                </Badge>
                <span className="truncate text-[12.5px] text-[var(--text-secondary)]">
                  {diagRule.name}
                </span>
              </div>
            </div>

            <div className="space-y-4 overflow-y-auto px-5 py-4">
              {diagBusy ? (
                <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-[13px] text-[var(--text-secondary)]">
                  <RefreshCw
                    className="h-5 w-5 animate-spin text-[var(--accent)]"
                    strokeWidth={1.75}
                  />
                  <span>正在向入口及出口节点下发逐跳连通性测试…</span>
                </div>
              ) : diagError ? (
                <div
                  style={{
                    backgroundColor: 'var(--err-soft)',
                    color: 'var(--err-soft-fg)',
                  }}
                  className="rounded-[3px] px-4 py-3 text-[13px]"
                >
                  {diagError}
                </div>
              ) : diagResult ? (
                <>
                  <div className="space-y-2">
                    <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      入口诊断 (Inbound)
                    </h3>
                    <DiagHopCard hop={diagResult.inbound} />
                  </div>

                  {diagResult.outbounds.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                        出口诊断 (Outbounds)
                      </h3>
                      <div className="space-y-2.5">
                        {diagResult.outbounds.map((hop) => (
                          <DiagHopCard
                            key={`${hop.hop_index}-${hop.node_id}`}
                            hop={hop}
                          />
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      面板反馈 (Backend)
                    </h3>
                    <div
                      style={{
                        borderColor: 'var(--border)',
                        backgroundColor: 'var(--bg-surface)',
                      }}
                      className="space-y-1 rounded-[4px] border px-4 py-3 font-mono text-[12.5px] text-[var(--text-primary)]"
                    >
                      <div>发出任务  {diagResult.backend.sent}</div>
                      <div>发出失败  {diagResult.backend.failed}</div>
                      <div>回收任务  {diagResult.backend.received}</div>
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex items-center justify-end gap-2 border-t px-5 py-3"
            >
              <button
                type="button"
                disabled={diagBusy}
                onClick={() => runDiagnose(diagRule)}
                className="rd-btn-secondary"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${diagBusy ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                />
                重新检测
              </button>
              <button
                type="button"
                disabled={diagBusy}
                onClick={() => setDiagRule(null)}
                className="rd-btn-primary"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      <BatchImportDrawer
        open={importOpen}
        nodes={nodes}
        onClose={() => setImportOpen(false)}
        onCreated={onChanged}
        onNotify={onNotify}
      />

      <BatchSwitchNodesModal
        open={switchNodesOpen}
        selectedRules={selectedRules}
        nodes={nodes}
        onClose={() => setSwitchNodesOpen(false)}
        onSuccess={onChanged}
        onNotify={onNotify}
      />

      <BatchReplaceTargetsModal
        open={replaceTargetsOpen}
        selectedRules={selectedRules}
        onClose={() => setReplaceTargetsOpen(false)}
        onSuccess={onChanged}
        onNotify={onNotify}
      />

      <BatchDiagnoseModal
        open={batchDiagOpen}
        busy={batchDiagBusy}
        results={batchDiagResults}
        error={batchDiagError}
        onClose={() => setBatchDiagOpen(false)}
        onRerun={handleRunBatchDiagnose}
      />

      <ConfirmDialog
        open={confirmBatchDelete}
        title={`批量删除已选的 ${validSelectedIds.size} 条规则？`}
        description="删除后面板将在单次事务中清理所选规则，并立刻通知各跳节点释放对应监听端口。"
        busy={batchBusy}
        onConfirm={handleBatchDeleteConfirm}
        onCancel={() => setConfirmBatchDelete(false)}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        title={`删除规则「${deleting?.name ?? ''}」？`}
        description="删除后面板会立刻通知入口和 IX 出口节点释放对应监听端口。"
        busy={busyId === deleting?.id}
        onConfirm={handleDelete}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
