import { Fragment, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FilePlus2,
  Globe,
  HelpCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Replace,
  RotateCcw,
  Route,
  Share2,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  ForwardRule,
  HealthLevel,
  LandingNodeStateResponse,
  LandingProtocolKind,
  LoadBalanceStrategy,
  NodeView,
  Protocol,
  RuleDiagHop,
  RuleDiagResponse,
  RuleGroup,
  RuleLatencyReport,
  RuleMode,
  RuleTarget,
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
  getEgressStages,
  getEnabledStageNodes,
  getEntryHops,
  getRuleReferencedNodeIds,
  getRuleStages,
  isEgressStageKind,
  lbStrategyLabel,
  resolveStageHopHost,
  ruleTopologyBadgeLabel,
} from '../utils/ruleHops';
import {
  getDedicatedLineCountryPresets,
  resolveRuleDestinationCountry,
} from '../utils/country';
import { CountryFlag, CountryLabel } from '../components/CountryFlag';
import {
  LANDING_PROTOCOL_META,
  buildLandingClientConfigs,
} from '../utils/landingShare';
import { ruleMatchesQuery } from '../utils/search';
import {
  BackToTopButton,
  QuickSearchInput,
  StickyActionBar,
} from '../components/StickyActionBar';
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
  CopyButton,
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
  onCreate: (targetCountry?: string) => void;
  onEdit: (rule: ForwardRule) => void;
  onManageIxPairs?: (focusNodeId?: number | null) => void;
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
  nodeMap: Map<number, NodeView>,
  currentRevision?: number,
): { tone: BadgeTone; label: string; tooltip: string; hasIssue: boolean } | null {
  if (!rule.enabled) return null;

  const hops: { node: NodeView | undefined; port: number; title: string }[] = [];
  for (const stage of getRuleStages(rule)) {
    for (const ep of getEnabledStageNodes(stage)) {
      hops.push({
        node: nodeMap.get(ep.node_id),
        port: ep.port,
        title: stage.label,
      });
    }
  }

  for (const h of hops) {
    if (h.node && h.port > 0) {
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
  nodeMap: Map<number, NodeView>,
  lat: RuleLatencyReport | undefined,
  currentRevision?: number,
): boolean {
  if (!rule.enabled) return false;
  const sync = computeRuleSyncMeta(rule, nodeMap, currentRevision);
  if (sync?.hasIssue) return true;
  if (lat && lat.samples > 0 && (lat.avg_ms === null || lat.loss_pct >= 2)) {
    return true;
  }
  const healths = getRuleStages(rule).flatMap((st) =>
    getEnabledStageNodes(st).map((ep) => nodeMap.get(ep.node_id)?.security_health?.level),
  );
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
        className="inline-flex flex-col rounded-[var(--r-sm)] border px-2.5 py-1 text-left"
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
      className="group/hop inline-flex flex-col rounded-[var(--r-sm)] border px-2.5 py-1 text-left transition-colors hover:brightness-[0.98] cursor-pointer"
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
  nodeMap: Map<number, NodeView>,
  lat: RuleLatencyReport | undefined,
) {
  const stages = getRuleStages(rule);
  const pathOnline =
    rule.enabled &&
    stages.every((st) =>
      getEnabledStageNodes(st).every((ep) => Boolean(nodeMap.get(ep.node_id)?.online)),
    );
  if (!pathOnline) {
    return <span className="text-[var(--text-muted)]">—</span>;
  }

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

  const lastStage = stages[stages.length - 1];
  const lastNodes = lastStage
    ? getEnabledStageNodes(lastStage)
        .map((ep) => nodeMap.get(ep.node_id))
        .filter((n): n is NodeView => Boolean(n))
    : [];
  const lastHealths = lastNodes
    .map((n) => ({ node: n, health: n.security_health ?? null }))
    .filter((x): x is { node: NodeView; health: NonNullable<NodeView['security_health']> } =>
      Boolean(x.health),
    );

  if (lastHealths.length === 0 && latLevel === null) {
    return (
      <HealthIndicator
        state="pending"
        labelOverride="待测"
        tooltip={`等待${lastStage?.label ?? '节点'}内核遥测与端内延迟采样上报`}
      />
    );
  }

  const lines: string[] = [];
  let combinedLevel: HealthLevel = latLevel ?? 'ok';
  for (const { node, health } of lastHealths) {
    combinedLevel = worstHealthLevel(combinedLevel, health.level);
    lines.push(...formatNodeHealthMetrics(health, `${lastStage.label} ${node.name}`.trim()));
  }
  if (latLine) {
    lines.push(latLine);
  }

  // Upstream stages non-ok health shown as reference
  for (let i = stages.length - 2; i >= 0; i -= 1) {
    const st = stages[i];
    for (const ep of getEnabledStageNodes(st)) {
      const n = nodeMap.get(ep.node_id);
      const h = n?.security_health;
      if (h && h.level !== 'ok') {
        const s = h.reasons.length > 0 ? h.reasons.join('；') : '异常';
        lines.push(
          `参考·${st.label} ${n?.name ?? ''} 当前${h.level === 'crit' ? '异常' : '警戒'}: ${s}`,
        );
      }
    }
  }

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
      className="overflow-hidden rounded-[var(--r-md)] border"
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
          className="overflow-hidden rounded-[var(--r-sm)] border text-[12.5px]"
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
  onManageIxPairs,
  onChanged,
  onNotify,
}: RulesPageProps) {
  const [query, setQuery] = useState('');
  const [modeFilter, setModeFilter] = useState<'all' | RuleMode>('all');
  const [groupFilter, setGroupFilter] = useState<'all' | RuleGroup>('all');
  const [countryFilter, setCountryFilter] = useState<string>('all');
  const [nodeFilter, setNodeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<RuleStatusFilter>('all');
  const [filtersExpanded, setFiltersExpanded] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 768,
  );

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

  const [shareRule, setShareRule] = useState<ForwardRule | null>(null);
  const [shareTargetIdx, setShareTargetIdx] = useState(0);
  const [shareEntryIdx, setShareEntryIdx] = useState(0);
  const [shareLandingState, setShareLandingState] =
    useState<LandingNodeStateResponse | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const loadShareLanding = async (landingNodeId: number) => {
    setShareBusy(true);
    setShareError(null);
    setShareLandingState(null);
    try {
      const res = await api.getNodeLanding(landingNodeId);
      setShareLandingState(res);
      if (res.error) setShareError(res.error);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : '拉取落地节点凭据失败');
    } finally {
      setShareBusy(false);
    }
  };

  const openShareModal = (rule: ForwardRule) => {
    const managedTargets = rule.targets.filter(
      (t) => t.landing_node_id && t.landing_protocol,
    );
    const first = managedTargets[0];
    setShareRule(rule);
    setShareTargetIdx(0);
    setShareEntryIdx(0);
    if (first?.landing_node_id) {
      void loadShareLanding(first.landing_node_id);
    }
  };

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
  const countryPresets = useMemo(() => getDedicatedLineCountryPresets(nodes), [nodes]);
  const ruleCountryMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const r of rules) {
      m.set(r.id, resolveRuleDestinationCountry(r, nodeMap));
    }
    return m;
  }, [rules, nodeMap]);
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
        isRuleHavingIssue(r, nodeMap, latencyMap.get(r.id), currentRevision),
      ).length,
    [rules, nodeMap, latencyMap, currentRevision],
  );

  const filtered = useMemo(() => {
    const filterNid = nodeFilter === 'all' ? null : Number(nodeFilter);

    const matched = rules.filter((r) => {
      if (modeFilter !== 'all' && r.mode !== modeFilter) return false;
      const g = r.rule_group || 'other';
      if (groupFilter !== 'all' && g !== groupFilter) return false;
      if (countryFilter !== 'all' && ruleCountryMap.get(r.id) !== countryFilter) {
        return false;
      }
      if (filterNid !== null && !getRuleReferencedNodeIds(r).includes(filterNid)) {
        return false;
      }

      if (statusFilter === 'enabled' && !r.enabled) return false;
      if (statusFilter === 'disabled' && r.enabled) return false;
      if (
        statusFilter === 'issue' &&
        !isRuleHavingIssue(r, nodeMap, latencyMap.get(r.id), currentRevision)
      ) {
        return false;
      }

      return ruleMatchesQuery(r, nodeMap, query, ruleCountryMap.get(r.id));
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
    countryFilter,
    nodeFilter,
    statusFilter,
    query,
    nodeMap,
    ruleCountryMap,
    latencyMap,
    currentRevision,
  ]);

  const secondaryFilterCount =
    (nodeFilter !== 'all' ? 1 : 0) +
    (statusFilter !== 'all' ? 1 : 0) +
    (groupFilter !== 'all' ? 1 : 0) +
    (countryFilter !== 'all' ? 1 : 0);
  const hasActiveFilter =
    query.trim().length > 0 || modeFilter !== 'all' || secondaryFilterCount > 0;

  const resetFilters = () => {
    setQuery('');
    setModeFilter('all');
    setGroupFilter('all');
    setCountryFilter('all');
    setNodeFilter('all');
    setStatusFilter('all');
  };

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
      entry_hops: r.entry_hops,
      exit_hops: r.exit_hops,
      ix_load_balance_strategy: r.ix_load_balance_strategy,
      egress_stages: r.egress_stages,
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
    <div className="space-y-4">
      <div>
        <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
          专线规则
        </h1>
        <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
          一屏编排多跳管道、按节点精准筛选、勾选批量切线/换目标 IP，以及文本与 JSON 批量导入导出
        </p>
      </div>

      {/* Floating Sticky Control Dock: Search + Mode + Collapsible Filters + Primary & Batch Actions */}
      <StickyActionBar>
        {({ isStuck, scrollToTop }) => (
          <div className="divide-y divide-[var(--border)]">
            {/* Row 1: Search + Mode + Filter Toggle + Primary Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <QuickSearchInput
                  value={query}
                  onChange={setQuery}
                  ariaLabel="搜索专线规则"
                  placeholder="搜索规则 / 节点 / IP域名 / 端口 / 国家 / 协议..."
                  className="w-full sm:w-72 md:w-80"
                />

                <div
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: 'var(--bg-surface-solid)',
                  }}
                  className="inline-flex h-8 items-center rounded-[var(--r-sm)] border p-0.5"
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
                        className="h-full rounded-[var(--r-xs)] px-2.5 text-[12px] font-medium transition-colors cursor-pointer"
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => setFiltersExpanded((prev) => !prev)}
                  aria-expanded={filtersExpanded}
                  style={
                    secondaryFilterCount > 0 && !filtersExpanded
                      ? {
                          borderColor: 'var(--accent)',
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent-soft-fg)',
                        }
                      : undefined
                  }
                  className="rd-btn-secondary h-8 px-2.5 text-[12px]"
                  title={
                    filtersExpanded
                      ? '收起节点/状态/分组/国家筛选以腾出更多视野'
                      : '展开全部筛选条件'
                  }
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{filtersExpanded ? '收起筛选' : '展开筛选'}</span>
                  {secondaryFilterCount > 0 && (
                    <span
                      style={{
                        backgroundColor: 'var(--accent)',
                        color: 'var(--accent-fg)',
                      }}
                      className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 font-mono text-[10.5px] leading-none"
                    >
                      {secondaryFilterCount}
                    </span>
                  )}
                  {filtersExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5 opacity-75" strokeWidth={1.75} />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 opacity-75" strokeWidth={1.75} />
                  )}
                </button>

                {!filtersExpanded && hasActiveFilter && (
                  <div className="inline-flex items-center gap-2 text-[12px] text-[var(--text-muted)]">
                    <span className="font-mono tabular">
                      匹配 {filtered.length}/{rules.length}
                    </span>
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="inline-flex items-center gap-1 rounded-[var(--r-xs)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                      重置
                    </button>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  className="rd-btn-secondary h-8"
                  disabled={rules.length === 0}
                  onClick={() =>
                    handleExportJson(
                      selectedRules.length > 0
                        ? selectedRules
                        : filtered.length > 0
                          ? filtered
                          : rules,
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
                  className="rd-btn-secondary h-8"
                  disabled={nodes.length === 0}
                  onClick={() => setImportOpen(true)}
                >
                  <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                  批量添加 / 导入
                </button>
                <button
                  type="button"
                  className="rd-btn-primary h-8"
                  onClick={() =>
                    onCreate(countryFilter !== 'all' ? countryFilter : undefined)
                  }
                  disabled={nodes.length === 0}
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                  {countryFilter !== 'all'
                    ? `新建${countryPresets.find((c) => c.code === countryFilter)?.name ?? countryFilter}专线`
                    : '新建规则'}
                </button>
                <BackToTopButton visible={isStuck} onClick={scrollToTop} />
              </div>
            </div>

            {/* Row 2: Collapsible Secondary Filters (Node + Status + Group + Country) */}
            {filtersExpanded && (
              <div className="space-y-2 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="按涉及节点筛选"
                    className="rd-input h-8 w-auto min-w-[160px] text-[12px]"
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
                    className="rd-input h-8 w-auto min-w-[128px] text-[12px]"
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value as RuleStatusFilter)}
                  >
                    <option value="all">全部状态</option>
                    <option value="enabled">
                      启用中 ({rules.filter((r) => r.enabled).length})
                    </option>
                    <option value="disabled">
                      已暂停 ({rules.filter((r) => !r.enabled).length})
                    </option>
                    <option value="issue">异常 / 告警 ({issueCount})</option>
                  </select>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setGroupFilter('all')}
                      style={{
                        backgroundColor:
                          groupFilter === 'all'
                            ? 'var(--accent-soft)'
                            : 'var(--bg-surface-solid)',
                        borderColor:
                          groupFilter === 'all' ? 'var(--accent)' : 'var(--border)',
                        color:
                          groupFilter === 'all'
                            ? 'var(--accent-soft-fg)'
                            : 'var(--text-secondary)',
                      }}
                      className="rounded-[var(--r-sm)] border px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer"
                    >
                      全部分组 ({rules.length})
                    </button>
                    {RULE_GROUP_OPTIONS.map((opt) => {
                      const cnt = rules.filter(
                        (r) => (r.rule_group || 'other') === opt.value,
                      ).length;
                      const active = groupFilter === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setGroupFilter(opt.value)}
                          style={{
                            backgroundColor: active
                              ? 'var(--accent-soft)'
                              : 'var(--bg-surface-solid)',
                            borderColor: active ? 'var(--accent)' : 'var(--border)',
                            color: active
                              ? 'var(--accent-soft-fg)'
                              : 'var(--text-secondary)',
                          }}
                          className="rounded-[var(--r-sm)] border px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer"
                        >
                          {opt.label} ({cnt})
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] mr-0.5">
                      <Globe className="h-3.5 w-3.5" strokeWidth={1.75} />
                      国家专线：
                    </span>
                    <button
                      type="button"
                      onClick={() => setCountryFilter('all')}
                      style={{
                        backgroundColor:
                          countryFilter === 'all'
                            ? 'var(--accent-soft)'
                            : 'var(--bg-surface-solid)',
                        borderColor:
                          countryFilter === 'all' ? 'var(--accent)' : 'var(--border)',
                        color:
                          countryFilter === 'all'
                            ? 'var(--accent-soft-fg)'
                            : 'var(--text-secondary)',
                      }}
                      className="rounded-[var(--r-sm)] border px-2 py-0.5 text-[11.5px] font-medium transition-colors cursor-pointer"
                    >
                      全部国家
                    </button>
                    {countryPresets.map((preset) => {
                      const cnt = rules.filter(
                        (r) => ruleCountryMap.get(r.id) === preset.code,
                      ).length;
                      const active = countryFilter === preset.code;
                      return (
                        <button
                          key={preset.code}
                          type="button"
                          onClick={() => setCountryFilter(preset.code)}
                          style={{
                            backgroundColor: active
                              ? 'var(--accent-soft)'
                              : 'var(--bg-surface-solid)',
                            borderColor: active ? 'var(--accent)' : 'var(--border)',
                            color: active
                              ? 'var(--accent-soft-fg)'
                              : 'var(--text-secondary)',
                          }}
                          className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border px-2 py-0.5 text-[11.5px] font-medium transition-colors cursor-pointer"
                        >
                          <CountryFlag code={preset.code} flag={preset.flag} />
                          <span>{preset.name}专线</span>
                          <span className="font-mono text-[10.5px] opacity-80">({cnt})</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-2.5 text-[12px] text-[var(--text-muted)]">
                    <span className="font-mono tabular">
                      {hasActiveFilter
                        ? `匹配 ${filtered.length} / ${rules.length} 条`
                        : `共 ${rules.length} 条规则`}
                    </span>
                    {hasActiveFilter && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className="inline-flex items-center gap-1 rounded-[var(--r-xs)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                      >
                        <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                        重置筛选
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Row 3: Integrated Batch Operations Bar when rules are selected */}
            {validSelectedIds.size > 0 && (
              <div
                style={{
                  backgroundColor:
                    'color-mix(in srgb, var(--accent-soft) 50%, var(--bg-surface-solid))',
                }}
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-b-[4px] px-3.5 py-2"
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
                    <ArrowLeftRight
                      className="h-3.5 w-3.5 text-[var(--accent)]"
                      strokeWidth={1.75}
                    />
                    批量切线
                  </button>
                  <button
                    type="button"
                    disabled={batchBusy}
                    onClick={() => setReplaceTargetsOpen(true)}
                    className="rd-btn-secondary h-8 px-2.5 text-[12px]"
                  >
                    <Replace
                      className="h-3.5 w-3.5 text-[var(--accent)]"
                      strokeWidth={1.75}
                    />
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
                    <option value="smart">智能选路 (Smart)</option>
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
          </div>
        )}
      </StickyActionBar>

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
              <button
                type="button"
                className="rd-btn-primary"
                onClick={() =>
                  onCreate(countryFilter !== 'all' ? countryFilter : undefined)
                }
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                新建规则
              </button>
            ) : rules.length > 0 ? (
              <button type="button" className="rd-btn-secondary" onClick={resetFilters}>
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                重置筛选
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
                      const stages = getRuleStages(rule);
                      const egressStages = getEgressStages(rule);
                      const enabledTargets = rule.targets.filter((t) => t.enabled);

                      const checked = validSelectedIds.has(rule.id);
                      const destCountry = ruleCountryMap.get(rule.id);
                      const hasManagedLanding = rule.targets.some(
                        (t) => t.landing_node_id && t.landing_protocol,
                      );
                      const syncMeta = computeRuleSyncMeta(
                        rule,
                        nodeMap,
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
                              <Badge
                                tone={
                                  rule.mode === 'ix_chain'
                                    ? 'accent'
                                    : getEntryHops(rule).some(
                                          (h) => nodeMap.get(h.node_id)?.role === 'entry',
                                        )
                                      ? 'info'
                                      : 'neutral'
                                }
                              >
                                {ruleTopologyBadgeLabel(rule, nodeMap)}
                              </Badge>
                              <Badge tone="neutral">{ruleGroupLabel(rule.rule_group)}</Badge>
                              {destCountry && (
                                <Badge tone="neutral">
                                  <CountryLabel code={destCountry} />
                                </Badge>
                              )}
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
                              {egressStages.map((st, idx) =>
                                st.proxy_protocol ? (
                                  <Badge key={`eg-pp-${idx}`} tone="ok">
                                    {egressStages.length > 1 ? `出口${idx + 1} PP v2` : '出口 PP v2'}
                                  </Badge>
                                ) : null,
                              )}
                              {rule.proxy_protocol_send !== 'off' && (
                                <Badge tone="warn">落地 PP {rule.proxy_protocol_send}</Badge>
                              )}
                            </div>
                          </td>

                          <td className="px-4 py-3 align-top font-mono text-[12px]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {stages.map((stage, stageIdx) => {
                                const activeEps = getEnabledStageNodes(stage);
                                const primaryEp = activeEps[0] ?? stage.nodes[0];
                                if (!primaryEp) return null;
                                const primaryNode = nodeMap.get(primaryEp.node_id);
                                const primaryHost = resolveStageHopHost(stage.kind, primaryNode);
                                const boxTone =
                                  stage.kind === 'exit'
                                    ? 'accent'
                                    : isEgressStageKind(stage.kind)
                                      ? 'ok'
                                      : 'neutral';
                                const extraNodes = stage.nodes.slice(1);
                                const stageTooltip = stage.nodes
                                  .map((ep, i) => {
                                    const n = nodeMap.get(ep.node_id);
                                    const h = resolveStageHopHost(stage.kind, n);
                                    const ipInfo = ep.outbound_ip ? ` 出:${ep.outbound_ip}` : '';
                                    const off = ep.enabled ? '' : ' [已停用]';
                                    return `#${i + 1} ${n?.name ?? `#${ep.node_id}`} (${formatEndpoint(h, ep.port)}${ipInfo})${off}`;
                                  })
                                  .join('\n');
                                return (
                                  <Fragment key={`${stage.kind}-${stageIdx}`}>
                                    {stageIdx > 0 && (
                                      <div className="inline-flex items-center gap-1">
                                        <ArrowRight
                                          className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                          strokeWidth={1.75}
                                        />
                                        {stage.nodes.length > 1 && (
                                          <Badge tone="neutral">
                                            {lbStrategyLabel(stage.strategy)}
                                          </Badge>
                                        )}
                                      </div>
                                    )}
                                    <div className="inline-flex items-center gap-1">
                                      <HopEndpointBox
                                        tone={boxTone}
                                        nodeName={primaryNode?.name ?? `#${primaryEp.node_id}`}
                                        port={primaryEp.port}
                                        host={primaryHost}
                                        outboundIp={primaryEp.outbound_ip}
                                        outboundPrefix="出:"
                                        copied={copiedKey === `${stage.kind}-${rule.id}`}
                                        onCopy={(ep) =>
                                          handleCopyEndpoint(`${stage.kind}-${rule.id}`, ep)
                                        }
                                      />
                                      {extraNodes.length > 0 && (
                                        <span
                                          title={stageTooltip}
                                          style={{
                                            backgroundColor: 'var(--bg-muted)',
                                            borderColor: 'var(--border)',
                                          }}
                                          className="rounded-[var(--r-xs)] border px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] cursor-help"
                                        >
                                          +{extraNodes.length}
                                          {stage.kind === 'entry' ? ' 并行' : ''}
                                        </span>
                                      )}
                                    </div>
                                  </Fragment>
                                );
                              })}

                              <ArrowRight
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                strokeWidth={1.75}
                              />

                              <span className="text-[var(--text-secondary)] leading-snug">
                                {enabledTargets.map((t, ti) => {
                                  const ln = t.landing_node_id
                                    ? nodeMap.get(t.landing_node_id)
                                    : undefined;
                                  const lMeta = t.landing_protocol
                                    ? LANDING_PROTOCOL_META[t.landing_protocol]
                                    : null;
                                  return (
                                    <span key={`${t.host}-${t.port}-${ti}`}>
                                      {ti > 0 ? ', ' : ''}
                                      {ln && lMeta
                                        ? `${ln.name}[${lMeta.shortLabel}] `
                                        : ''}
                                      {formatEndpoint(t.host, t.port)}
                                    </span>
                                  );
                                })}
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
                            {renderRuleHealthCell(rule, nodeMap, latencyMap.get(rule.id))}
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
                              {hasManagedLanding && (
                                <button
                                  type="button"
                                  onClick={() => openShareModal(rule)}
                                  title="导出客户端连接配置（自动替换为专线入口 IP:端口）"
                                  aria-label={`导出客户端配置 ${rule.name}`}
                                  className="rounded-[var(--r-sm)] p-1.5 text-[var(--accent)] hover:bg-[var(--bg-muted)] cursor-pointer"
                                >
                                  <Share2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => runDiagnose(rule)}
                                title="逐跳链路诊断"
                                aria-label={`诊断链路 ${rule.name}`}
                                className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--accent-text)] cursor-pointer"
                              >
                                <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                              <button
                                type="button"
                                onClick={() => onEdit(rule)}
                                aria-label={`编辑 ${rule.name}`}
                                className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleting(rule)}
                                aria-label={`删除 ${rule.name}`}
                                className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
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
            className="fixed inset-0 rd-scrim"
            onClick={() => !diagBusy && setDiagRule(null)}
          />
          <div
            style={{
              backgroundColor: 'var(--bg-surface-solid)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-drawer)',
            }}
            className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col rounded-[var(--r-md)] border"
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
                  {ruleTopologyBadgeLabel(diagRule)}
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
                  className="rounded-[var(--r-sm)] px-4 py-3 text-[13px]"
                >
                  {diagError}
                </div>
              ) : diagResult ? (
                (() => {
                  const allHops = [diagResult.inbound, ...diagResult.outbounds];
                  const inboundHops = allHops.filter((h) => h.role === 'inbound');
                  const relayHops = allHops.filter((h) => h.role !== 'inbound');
                  return (
                    <>
                      <div className="space-y-2">
                        <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                          入口诊断 (Inbound{inboundHops.length > 1 ? ` ×${inboundHops.length}` : ''})
                        </h3>
                        <div className="space-y-2.5">
                          {(inboundHops.length > 0 ? inboundHops : [diagResult.inbound]).map(
                            (hop) => (
                              <DiagHopCard
                                key={`in-${hop.hop_index}-${hop.node_id}`}
                                hop={hop}
                              />
                            ),
                          )}
                        </div>
                      </div>

                      {relayHops.length > 0 && (
                        <div className="space-y-2">
                          <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            出口 / 中转诊断 (Outbounds ×{relayHops.length})
                          </h3>
                          <div className="space-y-2.5">
                            {relayHops.map((hop) => (
                              <DiagHopCard
                                key={`out-${hop.hop_index}-${hop.node_id}`}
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
                          className="space-y-1 rounded-[var(--r-md)] border px-4 py-3 font-mono text-[12.5px] text-[var(--text-primary)]"
                        >
                          <div>发出任务  {diagResult.backend.sent}</div>
                          <div>发出失败  {diagResult.backend.failed}</div>
                          <div>回收任务  {diagResult.backend.received}</div>
                        </div>
                      </div>
                    </>
                  );
                })()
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
        onOpenIxPairs={onManageIxPairs}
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

      {shareRule && (() => {
        const managedTargets: RuleTarget[] = shareRule.targets.filter(
          (t) => t.landing_node_id && t.landing_protocol,
        );
        const activeTarget = managedTargets[shareTargetIdx] ?? managedTargets[0];
        const entryHops = getEntryHops(shareRule);
        const activeEntryHop = entryHops[shareEntryIdx] ?? entryHops[0];
        const entryNode = activeEntryHop ? nodeMap.get(activeEntryHop.node_id) : undefined;
        const entryHost =
          entryNode?.public_ip.trim() ||
          entryNode?.private_ip.trim() ||
          '请在节点设置填写公网IP';
        const entryPort = activeEntryHop?.port || shareRule.listen_port;
        const landingNode = activeTarget?.landing_node_id
          ? nodeMap.get(activeTarget.landing_node_id)
          : undefined;
        const proto = activeTarget?.landing_protocol as LandingProtocolKind | undefined;
        const detail = proto
          ? shareLandingState?.protocols.find((p) => p.protocol === proto)
          : undefined;
        const configs =
          detail && proto
            ? buildLandingClientConfigs(detail, {
                serverHost: entryHost,
                serverPort: entryPort,
                tag: `${shareRule.name}-${LANDING_PROTOCOL_META[proto].shortLabel}`,
              })
            : null;

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="客户端配置"
          >
            <div
              className="fixed inset-0 rd-scrim"
              onClick={() => setShareRule(null)}
            />
            <div
              style={{
                backgroundColor: 'var(--bg-surface-solid)',
                borderColor: 'var(--border)',
                boxShadow: 'var(--shadow-drawer)',
              }}
              className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col rounded-[var(--r-md)] border"
            >
              <div
                style={{ borderColor: 'var(--border)' }}
                className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
              >
                <div>
                  <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">
                    客户端配置 · {shareRule.name}
                  </h2>
                  <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                    已自动将连接地址替换为前置入口 {entryHost}:{entryPort}，凭据实时取自落地节点「
                    {landingNode?.name ?? `#${activeTarget?.landing_node_id}`}」
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShareRule(null)}
                  className="rounded-[var(--r-sm)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="space-y-3.5 overflow-y-auto px-5 py-4">
                {(entryHops.length > 1 || managedTargets.length > 1) && (
                  <div className="flex flex-wrap gap-3 text-[12px]">
                    {entryHops.length > 1 && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-[var(--text-secondary)]">入口线路：</span>
                        <select
                          className="rd-input !w-auto !py-1 !text-[12px]"
                          value={shareEntryIdx}
                          onChange={(e) => setShareEntryIdx(Number(e.target.value))}
                        >
                          {entryHops.map((h, i) => {
                            const en = nodeMap.get(h.node_id);
                            return (
                              <option key={h.node_id} value={i}>
                                {en?.name ?? `节点#${h.node_id}`} ({en?.public_ip || '无公网IP'}:
                                {h.port})
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    )}
                    {managedTargets.length > 1 && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-[var(--text-secondary)]">关联落地：</span>
                        <select
                          className="rd-input !w-auto !py-1 !text-[12px]"
                          value={shareTargetIdx}
                          onChange={(e) => {
                            const idx = Number(e.target.value);
                            setShareTargetIdx(idx);
                            const nextT = managedTargets[idx];
                            if (nextT?.landing_node_id) {
                              void loadShareLanding(nextT.landing_node_id);
                            }
                          }}
                        >
                          {managedTargets.map((t, i) => (
                            <option key={`${t.host}-${t.port}-${i}`} value={i}>
                              {nodeMap.get(t.landing_node_id!)?.name ?? `落地#${t.landing_node_id}`} ·{' '}
                              {t.landing_protocol?.toUpperCase()} :{t.port}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}

                {shareBusy ? (
                  <div className="py-10 text-center text-[13px] text-[var(--text-muted)]">
                    正在向落地节点读取协议凭据与证书指纹…
                  </div>
                ) : shareError ? (
                  <div
                    style={{
                      backgroundColor: 'var(--err-soft)',
                      color: 'var(--err-soft-fg)',
                      borderColor: 'var(--err)',
                    }}
                    className="rounded-[var(--r-sm)] border px-3 py-2 text-[12.5px]"
                  >
                    {shareError}
                  </div>
                ) : !detail?.installed ? (
                  <div className="py-6 text-center text-[13px] text-[var(--text-muted)]">
                    该落地节点上尚未检测到对应协议的安装配置，请前往「节点管理 → 落地协议」检查。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {configs?.uri && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                            通用分享链接 (URI)
                          </span>
                          <CopyButton value={configs.uri} label="复制 URI" />
                        </div>
                        <pre className="overflow-x-auto rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-muted)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                          {configs.uri}
                        </pre>
                      </div>
                    )}
                    {configs?.surge && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                            Surge 节点配置
                          </span>
                          <CopyButton value={configs.surge} label="复制 Surge" />
                        </div>
                        <pre className="overflow-x-auto rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-muted)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                          {configs.surge}
                        </pre>
                      </div>
                    )}
                    {configs?.clash && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                            Clash / Mihomo YAML
                          </span>
                          <CopyButton value={configs.clash} label="复制 Clash" />
                        </div>
                        <pre className="overflow-x-auto rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-muted)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                          {configs.clash}
                        </pre>
                      </div>
                    )}
                    {configs?.singbox && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                            sing-box Outbound JSON
                          </span>
                          <CopyButton value={configs.singbox} label="复制 JSON" />
                        </div>
                        <pre className="overflow-x-auto rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-muted)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)]">
                          {configs.singbox}
                        </pre>
                      </div>
                    )}
                    {configs?.wgPeers && configs.wgPeers.length > 0 && (
                      <div className="space-y-2">
                        {configs.wgPeers.map((peer) => (
                          <div key={peer.name} className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                                WireGuard Peer：{peer.name} ({peer.ipv4})
                              </span>
                              <CopyButton value={peer.conf} label="复制 .conf" />
                            </div>
                            <pre className="overflow-x-auto rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-muted)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)] whitespace-pre-wrap">
                              {peer.conf}
                            </pre>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
