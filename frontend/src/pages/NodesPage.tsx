import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Gauge,
  Globe,
  Layers,
  LayoutGrid,
  Link2,
  List,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  IpStack,
  LiveTrafficResponse,
  NodeLiveRate,
  NodeRole,
  NodeView,
  TcpBufferProfile,
  TcpTuningConfig,
} from '../api/types';
import {
  formatBlockedProtocolsBadge,
  formatBlockedProtocolsTooltip,
  formatBytes,
  formatMbps,
  formatNodeHealthMetrics,
  formatQuotaPct,
  formatQuotaSchedule,
  formatUptime,
  normalizeBlockedProtocols,
  quotaTextToneColor,
  quotaToneColor,
  roleBadgeTone,
  roleLabel,
  roleSupportsBlockedProtocols,
  roleSupportsLandingProtocols,
  trafficCountModeShort,
  trafficCycleLabel,
} from '../utils/format';
import {
  buildNodeUninstallSnippet,
  buildNodeViewDeploySnippet,
  nodeServiceName,
} from '../utils/deploy';
import { parseSemverSupportsBlockedProtocols } from '../utils/ruleHops';
import { resolveNodeCountry } from '../utils/country';
import { countTotalIxPairs } from '../utils/ixPairs';
import { CountryLabel } from '../components/CountryFlag';
import { LANDING_PROTOCOL_META } from '../utils/landingShare';
import { edgeRegionLabel } from '../utils/edge';
import {
  isAgentVersionOutdated,
  normalizeAgentVersion,
  resolveUpstreamAgentVersion,
} from '../utils/agentVersion';
import {
  TCP_BUFFER_PROFILE_OPTIONS,
  TCP_COMMON_CC_OPTIONS,
  TCP_QDISC_OPTIONS,
  TCP_TUNING_PRESETS,
  bufferProfileLabel,
  formatTcpStateBadge,
  formatTcpStateTooltip,
  isOptimalFqBbr,
  nodeSupportsTcpTuning,
  recommendedBufferProfileForRole,
} from '../utils/tcpTuning';
import { nodeMatchesQuery } from '../utils/search';
import {
  NODE_SORT_OPTIONS,
  type NodeDisplaySection,
  type NodeSectionKey,
  type NodeSortKey,
  groupNodesWithOfflinePinned,
  sortNodesPinOffline,
} from '../utils/nodeGroups';
import {
  BackToTopButton,
  QuickSearchInput,
  StickyActionBar,
} from '../components/StickyActionBar';
import { TerminalModal } from '../components/TerminalModal';
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  HealthIndicator,
  OverlayPortal,
  PageHeader,
  StatusLed,
  TableSkeleton,
} from '../components/ui';

interface NodesPageProps {
  nodes: NodeView[];
  live?: LiveTrafficResponse | null;
  loading: boolean;
  targetNodeVersion?: string | null;
  onCreate: () => void;
  onEdit: (node: NodeView) => void;
  onManageLanding?: (node: NodeView) => void;
  onManageIxPairs?: (focusNodeId?: number | null) => void;
  onChanged: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

const WS_DISCONNECTED_BADGE_TOOLTIP =
  'HTTP 心跳正常，但 WebSocket 控制通道未连接；远程终端、规则诊断与一键升级暂不可用，请重启节点服务或升级至 v1.3.1+';
const WS_DISCONNECTED_ACTION_TOOLTIP =
  '控制通道未连接，请先重启节点或升级至 v1.3.1+';

function isWsDisconnected(n: NodeView): boolean {
  return n.online && n.ws_connected === false;
}

function isNodeOutdated(n: NodeView, upstreamVersion: string): boolean {
  return (
    !n.security_health ||
    isAgentVersionOutdated(n.node_version, upstreamVersion) ||
    n.traffic_quota?.source === 'forward_fallback'
  );
}

function usageBarColor(pct: number): string {
  if (pct >= 90) return 'var(--err)';
  if (pct >= 75) return 'var(--warn)';
  return 'var(--ok)';
}

export function NodesPage({
  nodes,
  live = null,
  loading,
  targetNodeVersion = null,
  onCreate,
  onEdit,
  onManageLanding,
  onManageIxPairs,
  onChanged,
  onNotify,
}: NodesPageProps) {
  const upstreamVersion = resolveUpstreamAgentVersion(targetNodeVersion);
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | NodeRole>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline'>('all');
  const [sortKey, setSortKey] = useState<NodeSortKey>(() => {
    const saved = localStorage.getItem('rd_nodes_sort');
    if (
      saved === 'name' ||
      saved === 'online_name' ||
      saved === 'rate' ||
      saved === 'rules' ||
      saved === 'id'
    ) {
      return saved;
    }
    return 'name';
  });
  const [collapsedSections, setCollapsedSections] = useState<Set<NodeSectionKey>>(
    () => new Set(),
  );
  const [viewMode, setViewMode] = useState<'table' | 'cards'>(() => {
    const saved = localStorage.getItem('rd_nodes_view');
    return saved === 'cards' ? 'cards' : 'table';
  });
  const [deleting, setDeleting] = useState<NodeView | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedAction, setCopiedAction] = useState<{
    id: number;
    kind: 'install' | 'uninstall';
  } | null>(null);
  const [termNodeId, setTermNodeId] = useState<number | null>(null);
  const [upgradingIds, setUpgradingIds] = useState<Set<number>>(new Set());
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchRole, setBatchRole] = useState<'all' | NodeRole>('all');
  const [batchIpStack, setBatchIpStack] = useState<'all' | IpStack>('all');
  const [batchPendingOnly, setBatchPendingOnly] = useState(true);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchStatuses, setBatchStatuses] = useState<
    Record<number, { state: 'idle' | 'running' | 'ok' | 'err'; text?: string }>
  >({});

  const [bbrBatchOpen, setBbrBatchOpen] = useState(false);
  const [bbrBatchRole, setBbrBatchRole] = useState<'all' | NodeRole>('all');
  const [bbrBatchOnlyNonOptimal, setBbrBatchOnlyNonOptimal] = useState(false);
  const [bbrBatchQdisc, setBbrBatchQdisc] = useState('fq');
  const [bbrBatchCc, setBbrBatchCc] = useState('bbr');
  const [bbrBatchBufferMode, setBbrBatchBufferMode] = useState<'auto_by_role' | TcpBufferProfile>(
    'auto_by_role',
  );
  const [bbrBatchExcludedIds, setBbrBatchExcludedIds] = useState<Set<number>>(new Set());
  const [bbrBatchRunning, setBbrBatchRunning] = useState(false);
  const [bbrBatchStatuses, setBbrBatchStatuses] = useState<
    Record<number, { state: 'idle' | 'running' | 'ok' | 'err'; text?: string }>
  >({});

  const switchViewMode = (mode: 'table' | 'cards') => {
    setViewMode(mode);
    localStorage.setItem('rd_nodes_view', mode);
  };

  const handleSortChange = (next: NodeSortKey) => {
    setSortKey(next);
    localStorage.setItem('rd_nodes_sort', next);
  };

  const toggleSectionCollapsed = (key: NodeSectionKey) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const nodeRateMap = useMemo(() => {
    const map = new Map<number, NodeLiveRate>();
    for (const r of live?.node_rates ?? []) {
      map.set(r.node_id, r);
    }
    return map;
  }, [live]);

  const termNode = useMemo(
    () => (termNodeId !== null ? nodes.find((n) => n.id === termNodeId) ?? null : null),
    [nodes, termNodeId],
  );

  const onlineNodes = useMemo(() => nodes.filter((n) => n.online), [nodes]);
  const upgradableOnlineNodes = useMemo(
    () => onlineNodes.filter((n) => !n.terminal_disabled && n.ws_connected !== false),
    [onlineNodes],
  );
  const pendingUpgradeCount = useMemo(
    () => upgradableOnlineNodes.filter((n) => isNodeOutdated(n, upstreamVersion)).length,
    [upgradableOnlineNodes, upstreamVersion],
  );
  const batchTargets = useMemo(() => {
    return upgradableOnlineNodes.filter((n) => {
      if (batchRole !== 'all' && n.role !== batchRole) return false;
      const stack = n.ip_stack || 'ipv4';
      if (batchIpStack !== 'all' && stack !== batchIpStack) return false;
      if (batchPendingOnly && !isNodeOutdated(n, upstreamVersion)) return false;
      return true;
    });
  }, [upgradableOnlineNodes, batchRole, batchIpStack, batchPendingOnly, upstreamVersion]);

  useEffect(() => {
    if (!bbrBatchOpen && !batchOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (batchOpen && !batchRunning) {
        setBatchOpen(false);
      } else if (bbrBatchOpen && !bbrBatchRunning) {
        setBbrBatchOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bbrBatchOpen, bbrBatchRunning, batchOpen, batchRunning]);

  const bbrEligibleOnlineNodes = useMemo(
    () =>
      onlineNodes.filter(
        (n) =>
          !n.disable_terminal &&
          !n.terminal_disabled &&
          n.ws_connected !== false &&
          nodeSupportsTcpTuning(n.node_version),
      ),
    [onlineNodes],
  );
  const bbrNonOptimalCount = useMemo(
    () => bbrEligibleOnlineNodes.filter((n) => !isOptimalFqBbr(n.tcp_state)).length,
    [bbrEligibleOnlineNodes],
  );
  const bbrBatchCandidates = useMemo(() => {
    return onlineNodes.filter((n) => {
      if (n.disable_terminal || n.terminal_disabled || n.ws_connected === false) return false;
      if (bbrBatchRole !== 'all' && n.role !== bbrBatchRole) return false;
      if (bbrBatchOnlyNonOptimal && isOptimalFqBbr(n.tcp_state)) return false;
      return true;
    });
  }, [onlineNodes, bbrBatchRole, bbrBatchOnlyNonOptimal]);
  const bbrBatchSelectedTargets = useMemo(
    () =>
      bbrBatchCandidates.filter(
        (n) => nodeSupportsTcpTuning(n.node_version) && !bbrBatchExcludedIds.has(n.id),
      ),
    [bbrBatchCandidates, bbrBatchExcludedIds],
  );

  const openBatchBbr = () => {
    setBbrBatchRole(roleFilter);
    setBbrBatchOnlyNonOptimal(false);
    setBbrBatchQdisc('fq');
    setBbrBatchCc('bbr');
    setBbrBatchBufferMode('auto_by_role');
    setBbrBatchExcludedIds(new Set());
    setBbrBatchStatuses({});
    setBbrBatchOpen(true);
  };

  const resolveBatchTcpTuning = (node: NodeView): TcpTuningConfig => {
    const bufferProfile: TcpBufferProfile =
      bbrBatchBufferMode === 'auto_by_role'
        ? bbrBatchQdisc === 'keep' && bbrBatchCc === 'keep'
          ? 'keep'
          : recommendedBufferProfileForRole(node.role)
        : bbrBatchBufferMode;
    return {
      qdisc: bbrBatchQdisc,
      congestion_control: bbrBatchCc,
      buffer_profile: bufferProfile,
    };
  };

  const handleBatchApplyBbr = async () => {
    const targets = [...bbrBatchSelectedTargets];
    if (targets.length === 0 || bbrBatchRunning) return;
    setBbrBatchRunning(true);
    const init: Record<number, { state: 'idle' | 'running' | 'ok' | 'err'; text?: string }> = {};
    for (const n of targets) {
      init[n.id] = { state: 'running', text: '调优中…' };
    }
    setBbrBatchStatuses(init);

    let okCount = 0;
    let errCount = 0;

    await Promise.all(
      targets.map(async (node) => {
        const cfg = resolveBatchTcpTuning(node);
        try {
          const res = await api.applyNodeTcpTuning(node.id, cfg);
          if (res.ok) {
            okCount += 1;
            setBbrBatchStatuses((prev) => ({
              ...prev,
              [node.id]: { state: 'ok', text: res.message || '已生效' },
            }));
          } else {
            errCount += 1;
            setBbrBatchStatuses((prev) => ({
              ...prev,
              [node.id]: { state: 'err', text: res.message || '执行失败' },
            }));
          }
        } catch (err) {
          errCount += 1;
          setBbrBatchStatuses((prev) => ({
            ...prev,
            [node.id]: {
              state: 'err',
              text: err instanceof Error ? err.message : '下发失败',
            },
          }));
        }
      }),
    );

    setBbrBatchRunning(false);
    if (errCount === 0) {
      onNotify('ok', `已完成 ${okCount} 台节点的 TCP / BBR 批量调优`);
    } else {
      onNotify('err', `批量 BBR 调优完成：${okCount} 台成功，${errCount} 台失败`);
    }
    onChanged();
  };

  const openBatchUpgrade = () => {
    setBatchRole(roleFilter);
    setBatchIpStack('all');
    setBatchPendingOnly(
      upgradableOnlineNodes.some((n) => isNodeOutdated(n, upstreamVersion)),
    );
    setBatchStatuses({});
    setBatchOpen(true);
  };

  const handleUpgradeSingle = async (node: NodeView) => {
    setUpgradingIds((prev) => new Set(prev).add(node.id));
    try {
      await api.upgradeNode(node.id);
      onNotify('ok', `已向「${node.name}」下发远程升级任务，预计 5-10 秒后重连`);
      onChanged();
      window.setTimeout(() => onChanged(), 7000);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : `升级「${node.name}」失败`);
    } finally {
      setUpgradingIds((prev) => {
        const next = new Set(prev);
        next.delete(node.id);
        return next;
      });
    }
  };

  const handleBatchUpgrade = async () => {
    const targets = [...batchTargets];
    if (targets.length === 0 || batchRunning) return;
    setBatchRunning(true);
    const initial: Record<number, { state: 'idle' | 'running' | 'ok' | 'err'; text?: string }> = {};
    for (const n of targets) {
      initial[n.id] = { state: 'running', text: '下发中…' };
    }
    setBatchStatuses(initial);
    setUpgradingIds((prev) => {
      const next = new Set(prev);
      for (const n of targets) next.add(n.id);
      return next;
    });

    let okCount = 0;
    let errCount = 0;

    await Promise.all(
      targets.map(async (node) => {
        try {
          await api.upgradeNode(node.id);
          okCount += 1;
          setBatchStatuses((prev) => ({
            ...prev,
            [node.id]: { state: 'ok', text: '已下发，等待重连' },
          }));
        } catch (err) {
          errCount += 1;
          setBatchStatuses((prev) => ({
            ...prev,
            [node.id]: {
              state: 'err',
              text: err instanceof Error ? err.message : '下发失败',
            },
          }));
        } finally {
          setUpgradingIds((prev) => {
            const next = new Set(prev);
            next.delete(node.id);
            return next;
          });
        }
      }),
    );

    setBatchRunning(false);
    if (errCount === 0) {
      onNotify('ok', `已向 ${okCount} 台在线节点下发远程升级任务，约 5-10 秒后自动重启上线`);
    } else {
      onNotify('err', `批量升级下发完成：${okCount} 台成功，${errCount} 台失败`);
    }
    onChanged();
    window.setTimeout(() => onChanged(), 7500);
  };

  const handleCopyCommand = async (
    node: NodeView,
    kind: 'install' | 'uninstall',
  ) => {
    const cmd =
      kind === 'install'
        ? buildNodeViewDeploySnippet(node)
        : buildNodeUninstallSnippet(node.role);
    const label = kind === 'install' ? '专属安装命令' : '卸载命令';
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedAction({ id: node.id, kind });
      onNotify('ok', `已复制「${node.name}」的${label}`);
      window.setTimeout(() => {
        setCopiedAction((prev) =>
          prev?.id === node.id && prev.kind === kind ? null : prev,
        );
      }, 1800);
    } catch {
      onNotify('err', '浏览器阻止了剪贴板读取，请点右侧编辑图标手动复制');
    }
  };

  const filtered = useMemo(() => {
    const matched = nodes.filter((n) => {
      if (roleFilter !== 'all' && n.role !== roleFilter) return false;
      if (statusFilter === 'online' && !n.online) return false;
      if (statusFilter === 'offline' && n.online) return false;
      if (!nodeMatchesQuery(n, query)) return false;
      return true;
    });
    return sortNodesPinOffline(matched, sortKey, nodeRateMap);
  }, [nodes, roleFilter, statusFilter, query, sortKey, nodeRateMap]);

  const displaySections = useMemo(
    () => groupNodesWithOfflinePinned(filtered, sortKey, nodeRateMap),
    [filtered, sortKey, nodeRateMap],
  );
  const showRoleGroups = roleFilter === 'all';

  const offlineNodesCount = nodes.length - onlineNodes.length;
  const hasActiveFilter =
    query.trim().length > 0 || roleFilter !== 'all' || statusFilter !== 'all';

  const resetFilters = () => {
    setQuery('');
    setRoleFilter('all');
    setStatusFilter('all');
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.deleteNode(deleting.id);
      onNotify('ok', `已删除节点 ${deleting.name}`);
      setDeleting(null);
      onChanged();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5 rd-fade-up">
      <PageHeader
        kicker={
          <>
            <StatusLed tone={offlineNodesCount > 0 ? 'warn' : 'ok'} pulse={offlineNodesCount === 0} />
            <span>NODE FLEET · PROBES</span>
          </>
        }
        title="节点管理与探针状态"
        subtitle="统一管理前置入口、IX 出口、通用节点、海外直连机与独立出口机，支持运维表格与实时探针状态卡片双视图切换"
        actions={
          <div className="rd-well inline-flex items-center gap-2 px-3 py-1.5 font-mono text-[11.5px]">
            <StatusLed
              tone={pendingUpgradeCount > 0 ? 'warn' : 'ok'}
              className="!h-[6px] !w-[6px]"
            />
            <span className="text-[var(--text-secondary)]">
              上游 Agent{' '}
              <span className="font-semibold text-[var(--text-primary)]">
                v{upstreamVersion}
              </span>
            </span>
            <Badge tone={pendingUpgradeCount > 0 ? 'warn' : 'ok'}>
              {pendingUpgradeCount > 0 ? `待升级 ${pendingUpgradeCount} 台` : '全部最新'}
            </Badge>
          </div>
        }
      />

      <StickyActionBar>
        {({ isStuck, scrollToTop }) => (
          <div className="divide-y divide-[var(--border)]">
            {/* Primary row: Search + Status + View toggle + Primary actions */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <QuickSearchInput
                  value={query}
                  onChange={setQuery}
                  ariaLabel="搜索节点"
                  placeholder="搜索节点名 / IP / 地区 / 网卡 / 协议 / 备注..."
                  className="w-full sm:w-72 md:w-80"
                />

                <select
                  aria-label="按在线状态筛选节点"
                  className="rd-input h-8 w-auto min-w-[116px] text-[12.5px]"
                  value={statusFilter}
                  onChange={(e) =>
                    setStatusFilter(e.target.value as 'all' | 'online' | 'offline')
                  }
                >
                  <option value="all">全部状态 ({nodes.length})</option>
                  <option value="online">在线 ({onlineNodes.length})</option>
                  <option value="offline">离线 ({offlineNodesCount})</option>
                </select>

                <div className="inline-flex items-center gap-1.5">
                  <ArrowUpDown
                    className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0 hidden sm:block"
                    strokeWidth={1.75}
                  />
                  <select
                    aria-label="节点排序方式"
                    className="rd-input h-8 w-auto min-w-[148px] text-[12.5px]"
                    value={sortKey}
                    onChange={(e) => handleSortChange(e.target.value as NodeSortKey)}
                  >
                    {NODE_SORT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div
                  className="rd-seg"
                  role="group"
                  aria-label="节点视图模式切换"
                >
                  <button
                    type="button"
                    onClick={() => switchViewMode('table')}
                    data-active={viewMode === 'table'}
                    className="rd-seg-btn"
                  >
                    <List className="h-3.5 w-3.5" strokeWidth={1.75} />
                    运维列表
                  </button>
                  <button
                    type="button"
                    onClick={() => switchViewMode('cards')}
                    data-active={viewMode === 'cards'}
                    className="rd-seg-btn"
                  >
                    <LayoutGrid className="h-3.5 w-3.5" strokeWidth={1.75} />
                    探针卡片
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {onManageIxPairs && (
                  <button
                    type="button"
                    className="rd-btn-secondary h-8"
                    onClick={() => onManageIxPairs(null)}
                    title="配置前置入口与 IX 出口的联通配对关系，新建 IX 规则时严格按配对过滤出口"
                  >
                    <Link2 className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} />
                    IX 配对管理
                    <span
                      style={{
                        backgroundColor: 'var(--bg-muted)',
                        color: 'var(--text-secondary)',
                      }}
                      className="rounded-[var(--r-xs)] px-1.5 py-0 text-[11px] font-mono"
                    >
                      {countTotalIxPairs(nodes)}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="rd-btn-secondary h-8"
                  disabled={onlineNodes.length === 0}
                  onClick={openBatchBbr}
                  title={
                    onlineNodes.length === 0
                      ? '当前没有在线节点'
                      : '一键批量配置节点 BBR 拥塞控制、Qdisc 与 TCP 缓冲窗口'
                  }
                >
                  <Gauge className="h-3.5 w-3.5 text-[var(--ok)]" strokeWidth={1.75} />
                  批量 BBR 调优
                  {bbrNonOptimalCount > 0 && (
                    <span
                      style={{
                        backgroundColor: 'var(--warn-soft)',
                        color: 'var(--warn-soft-fg)',
                      }}
                      className="rounded-[var(--r-xs)] px-1.5 py-0 text-[11px] font-mono"
                    >
                      {bbrNonOptimalCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="rd-btn-secondary h-8"
                  disabled={nodes.length === 0}
                  onClick={openBatchUpgrade}
                  title={
                    nodes.length === 0
                      ? '当前暂无节点'
                      : `按机器类型与 IPv4 / IPv6 / 双栈批量远程升级至 v${upstreamVersion}`
                  }
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                  一键远程升级
                  {pendingUpgradeCount > 0 && (
                    <span
                      style={{
                        backgroundColor: 'var(--warn-soft)',
                        color: 'var(--warn-soft-fg)',
                      }}
                      className="rounded-[var(--r-xs)] px-1.5 py-0 text-[11px] font-mono"
                    >
                      {pendingUpgradeCount}
                    </span>
                  )}
                </button>
                <button type="button" className="rd-btn-primary h-8" onClick={onCreate}>
                  <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                  添加节点
                </button>
                <BackToTopButton visible={isStuck} onClick={scrollToTop} />
              </div>
            </div>

            {/* Secondary row: Role tabs + dedicated Offline tab + match summary */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
              <div className="rd-seg flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    setRoleFilter('all');
                    setStatusFilter('all');
                  }}
                  data-active={roleFilter === 'all' && statusFilter !== 'offline'}
                  className="rd-seg-btn"
                >
                  全部 ({nodes.length})
                </button>
                {(offlineNodesCount > 0 || statusFilter === 'offline') && (
                  <button
                    type="button"
                    onClick={() => {
                      setRoleFilter('all');
                      setStatusFilter('offline');
                    }}
                    data-active={roleFilter === 'all' && statusFilter === 'offline'}
                    style={
                      offlineNodesCount > 0
                        ? { color: 'var(--err-soft-fg)' }
                        : undefined
                    }
                    className="rd-seg-btn"
                  >
                    <StatusLed
                      tone={offlineNodesCount > 0 ? 'err' : 'idle'}
                      pulse={offlineNodesCount > 0}
                      className="!h-[6px] !w-[6px]"
                    />
                    离线节点 ({offlineNodesCount})
                  </button>
                )}
                {(
                  [
                    {
                      key: 'entry',
                      label: `前置入口 (${nodes.filter((n) => n.role === 'entry').length})`,
                    },
                    {
                      key: 'exit',
                      label: `IX 出口 (${nodes.filter((n) => n.role === 'exit').length})`,
                    },
                    {
                      key: 'relay',
                      label: `通用 (${nodes.filter((n) => n.role === 'relay').length})`,
                    },
                    {
                      key: 'egress',
                      label: `出口 (${nodes.filter((n) => n.role === 'egress').length})`,
                    },
                    {
                      key: 'landing',
                      label: `落地 (${nodes.filter((n) => n.role === 'landing').length})`,
                    },
                    {
                      key: 'overseas_direct',
                      label: `海外直连机 (${nodes.filter((n) => n.role === 'overseas_direct').length})`,
                    },
                  ] as const
                ).map((tab) => {
                  const active = roleFilter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => {
                        setRoleFilter(tab.key);
                        if (statusFilter === 'offline') {
                          setStatusFilter('all');
                        }
                      }}
                      data-active={active}
                      className="rd-seg-btn"
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2.5 text-[12px] text-[var(--text-muted)]">
                <span className="font-mono tabular">
                  {hasActiveFilter
                    ? `匹配 ${filtered.length} / ${nodes.length} 台`
                    : `在线 ${onlineNodes.length} / 共 ${nodes.length} 台`}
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
      </StickyActionBar>

      {loading && nodes.length === 0 ? (
        <TableSkeleton rows={4} cols={7} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Server className="h-5 w-5" strokeWidth={1.75} />}
          title={nodes.length === 0 ? '还没有节点' : '没有匹配的节点'}
          description={
            nodes.length === 0
              ? '添加前置入口节点或 IX 出口节点后，复制部署环境变量即可秒级接入。'
              : '试试调整搜索关键词或重置当前筛选条件。'
          }
          action={
            nodes.length === 0 ? (
              <button type="button" className="rd-btn-primary" onClick={onCreate}>
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                添加节点
              </button>
            ) : (
              <button type="button" className="rd-btn-secondary" onClick={resetFilters}>
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                重置筛选
              </button>
            )
          }
        />
      ) : viewMode === 'cards' ? (
        <div className="space-y-5">
          {(showRoleGroups
            ? displaySections
            : ([
                {
                  key: roleFilter as NodeRole,
                  role: roleFilter as NodeRole,
                  isOfflineGroup: false,
                  label: roleLabel(roleFilter as NodeRole),
                  hint: '',
                  items: filtered,
                  onlineCount: filtered.filter((n) => n.online).length,
                },
              ] as NodeDisplaySection[])
          ).map((section) => {
            const collapsed = showRoleGroups && collapsedSections.has(section.key);
            const isOfflineSec = Boolean(section.isOfflineGroup);
            return (
              <section key={section.key} className="space-y-2.5">
                {showRoleGroups && (
                  <div
                    style={
                      isOfflineSec
                        ? {
                            backgroundColor: 'var(--err-soft)',
                            borderColor: 'color-mix(in srgb, var(--err) 38%, var(--border))',
                          }
                        : undefined
                    }
                    className={`rd-well flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 ${
                      isOfflineSec ? 'border' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSectionCollapsed(section.key)}
                      className="flex min-w-0 items-center gap-2 text-left cursor-pointer"
                    >
                      {collapsed ? (
                        <ChevronRight className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" strokeWidth={1.75} />
                      ) : (
                        <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" strokeWidth={1.75} />
                      )}
                      {isOfflineSec ? (
                        <Badge tone="err">
                          <StatusLed tone="err" pulse className="!h-[5px] !w-[5px]" />
                          {section.label}
                        </Badge>
                      ) : (
                        <Badge tone={roleBadgeTone(section.role!)}>{section.label}</Badge>
                      )}
                      <span
                        className="truncate text-[12px]"
                        style={{
                          color: isOfflineSec ? 'var(--err-soft-fg)' : 'var(--text-muted)',
                        }}
                      >
                        {section.hint}
                      </span>
                    </button>
                    <div className="flex items-center gap-2.5 text-[12px]">
                      <span
                        className="font-mono tabular"
                        style={{
                          color: isOfflineSec ? 'var(--err-soft-fg)' : 'var(--text-secondary)',
                        }}
                      >
                        {isOfflineSec
                          ? `共 ${section.items.length} 台离线`
                          : `在线 ${section.onlineCount} / ${section.items.length} 台`}
                      </span>
                      {isOfflineSec ? (
                        statusFilter !== 'offline' && (
                          <button
                            type="button"
                            onClick={() => {
                              setRoleFilter('all');
                              setStatusFilter('offline');
                            }}
                            className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--err-soft-fg)] hover:bg-[var(--err-soft)] cursor-pointer"
                          >
                            仅看离线
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          onClick={() => setRoleFilter(section.role!)}
                          className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                        >
                          仅看此类
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {!collapsed && (
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
                    {section.items.map((n) => {
            const rate = nodeRateMap.get(n.id);
            const downBps = rate?.download_bps ?? 0;
            const upBps = rate?.upload_bps ?? 0;
            const cpu = Math.min(100, Math.max(0, n.cpu_usage ?? 0));
            const mem = Math.min(100, Math.max(0, n.mem_usage ?? 0));
            const termLocked = Boolean(n.disable_terminal || n.terminal_disabled);
            const runtimeTermLocked = Boolean(n.terminal_disabled);
            const wsDisconnected = isWsDisconnected(n);
            const blockedList = roleSupportsBlockedProtocols(n.role)
              ? normalizeBlockedProtocols(n.blocked_protocols)
              : [];
            const blockedNeedsUpgrade =
              n.online &&
              blockedList.length > 0 &&
              !parseSemverSupportsBlockedProtocols(n.node_version);
            const nodeCountry = resolveNodeCountry(n);
            const tcpBadge = formatTcpStateBadge(n.tcp_state);
            const landingInstalled = (n.landing_protocols ?? []).filter((p) => p.installed);
            const showLandingAction = roleSupportsLandingProtocols(n.role) || landingInstalled.length > 0;

            return (
              <div
                key={n.id}
                className="rd-surface rd-sheen flex flex-col justify-between p-4 space-y-3.5"
              >
                <div className="space-y-3">
                  {/* Top Header */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <StatusLed
                          tone={n.online ? 'ok' : 'idle'}
                          pulse={n.online && downBps + upBps > 0}
                        />
                        <span className="truncate text-[14.5px] font-semibold text-[var(--text-primary)]">
                          {n.name}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <Badge tone={roleBadgeTone(n.role)}>{roleLabel(n.role)}</Badge>
                        {nodeCountry && (
                          <Badge tone="neutral">
                            <CountryLabel code={nodeCountry} />
                          </Badge>
                        )}
                        {n.ip_stack === 'ipv6' ? (
                          <Badge tone="neutral">IPv6</Badge>
                        ) : n.ip_stack === 'dual' ? (
                          <Badge tone="ok">双栈</Badge>
                        ) : (
                          <Badge tone="neutral">IPv4</Badge>
                        )}
                        {n.region && <Badge tone="neutral">{n.region}</Badge>}
                        {n.line_tag && <Badge tone="neutral">{n.line_tag}</Badge>}
                        {n.edge_enabled && (
                          <Badge
                            tone={
                              n.edge_status?.last_error
                                ? 'warn'
                                : n.edge_status?.running
                                  ? 'accent'
                                  : 'neutral'
                            }
                            title={
                              n.edge_status?.last_error
                                ? `边缘异常: ${n.edge_status.last_error}`
                                : `边缘节点已启用 · 路由 ${n.edge_status?.active_routes ?? 0} 条 · 证书 ${n.edge_status?.loaded_certs ?? 0} 张`
                            }
                          >
                            <Globe className="h-2.5 w-2.5" strokeWidth={2} />
                            Edge · {edgeRegionLabel(n.edge_region)}
                          </Badge>
                        )}
                        {tcpBadge && (
                          <Badge
                            tone={tcpBadge.tone}
                            className="font-mono cursor-help"
                            title={formatTcpStateTooltip(n.tcp_state, n.tcp_tuning)}
                          >
                            <Gauge className="h-2.5 w-2.5" strokeWidth={2} />
                            {tcpBadge.label}
                          </Badge>
                        )}
                        {n.is_po_intranet && <Badge tone="warn">PO 内网</Badge>}
                        {wsDisconnected && (
                          <Badge
                            tone="warn"
                            title={WS_DISCONNECTED_BADGE_TOOLTIP}
                            className="cursor-help"
                          >
                            <AlertTriangle className="h-2.5 w-2.5" strokeWidth={2} />
                            WS 断开
                          </Badge>
                        )}
                        {termLocked && (
                          <Badge tone="warn">
                            <Lock className="h-2.5 w-2.5" strokeWidth={2} />
                            禁终端
                          </Badge>
                        )}
                        {blockedList.length > 0 && (
                          <Badge
                            tone={blockedNeedsUpgrade ? 'warn' : 'neutral'}
                            title={formatBlockedProtocolsTooltip(
                              blockedList,
                              blockedNeedsUpgrade,
                            )}
                            className="cursor-help"
                          >
                            <Shield className="h-2.5 w-2.5" strokeWidth={2} />
                            {formatBlockedProtocolsBadge(blockedList)}
                          </Badge>
                        )}
                        {(n.role === 'entry' || n.role === 'exit') && (
                          <button
                            type="button"
                            onClick={() => onManageIxPairs?.(n.id)}
                            title={
                              n.role === 'entry'
                                ? '点击管理该前置入口配对的 IX 出口'
                                : '点击管理配对到该 IX 出口的前置入口'
                            }
                            className="inline-flex cursor-pointer"
                          >
                            <Badge
                              tone={(n.paired_ix_node_ids?.length ?? 0) > 0 ? 'accent' : 'warn'}
                            >
                              <Link2 className="h-2.5 w-2.5" strokeWidth={2} />
                              {n.role === 'entry'
                                ? (n.paired_ix_node_ids?.length ?? 0) > 0
                                  ? `配对 ${n.paired_ix_node_ids?.length} IX`
                                  : '未配对 IX'
                                : (n.paired_ix_node_ids?.length ?? 0) > 0
                                  ? `${n.paired_ix_node_ids?.length} 入口`
                                  : '未配对入口'}
                            </Badge>
                          </button>
                        )}
                        {n.landing_deploy_job?.running && (
                          <Badge tone="accent">
                            <RefreshCw className="h-2.5 w-2.5 animate-spin" strokeWidth={2} />
                            {n.role === 'overseas_direct' ? '部署协议中' : '部署落地中'}
                          </Badge>
                        )}
                        {landingInstalled.map((lp) => (
                          <Badge
                            key={lp.protocol}
                            tone={lp.running ? 'ok' : 'warn'}
                            className="font-mono"
                            title={lp.detail || LANDING_PROTOCOL_META[lp.protocol].label}
                          >
                            {LANDING_PROTOCOL_META[lp.protocol].shortLabel}:{lp.port}
                          </Badge>
                        ))}
                      </div>
                    </div>

                    <div className="shrink-0 text-right">
                      {!n.online ? (
                        <Badge tone="neutral">离线</Badge>
                      ) : n.security_health ? (
                        <HealthIndicator
                          state={n.security_health.level}
                          tooltip={formatNodeHealthMetrics(n.security_health).join('\n')}
                        />
                      ) : (
                        <HealthIndicator
                          state="pending"
                          labelOverride="待更新"
                          tooltip="当前节点版本尚未上报内核安全遥测"
                        />
                      )}
                      {(() => {
                        const cur = normalizeAgentVersion(n.node_version);
                        const outdated = isAgentVersionOutdated(n.node_version, upstreamVersion);
                        return (
                          <div
                            className="mt-1 flex items-center justify-end gap-1 font-mono text-[10.5px] whitespace-nowrap"
                            title={
                              outdated
                                ? `当前 Agent: ${cur ? `v${cur}` : '未知'} · 上游版本: v${upstreamVersion}`
                                : `当前 Agent: v${cur} · 上游版本: v${upstreamVersion}（已是最新）`
                            }
                          >
                            {outdated ? (
                              <span style={{ color: 'var(--warn-soft-fg)' }}>
                                当前 {cur ? `v${cur}` : '未知'} → 上游 v{upstreamVersion}
                              </span>
                            ) : (
                              <>
                                <span className="text-[var(--text-muted)]">当前 v{cur}</span>
                                <Badge tone="ok" className="!h-[16px] !px-1 !text-[9.5px]">
                                  最新
                                </Badge>
                              </>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  {/* Live Throughput & Session Telemetry Strip */}
                  <div
                    style={{
                      backgroundColor: 'var(--bg-muted)',
                      borderColor: 'var(--border)',
                    }}
                    className="grid grid-cols-3 gap-2 rounded-[var(--r-sm)] border px-3 py-2 font-mono text-[11.5px] tabular"
                  >
                    <div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">实时速率</div>
                      <div
                        style={{
                          color: downBps > 0 ? 'var(--ok)' : 'var(--text-primary)',
                        }}
                        className="font-medium"
                      >
                        ↓ {formatMbps(downBps)}
                      </div>
                      <div
                        style={{
                          color: upBps > 0 ? 'var(--accent-text)' : 'var(--text-secondary)',
                        }}
                      >
                        ↑ {formatMbps(upBps)}
                      </div>
                    </div>

                    <div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">并发 / 承载</div>
                      <div className="font-medium text-[var(--text-primary)]">
                        {n.online ? `${n.active_connections} 连接` : '—'}
                      </div>
                      <div className="text-[var(--text-secondary)]">
                        {n.rule_count} 条规则
                      </div>
                    </div>

                    <div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">在线时长</div>
                      <div className="font-medium text-[var(--text-primary)]">
                        {n.online ? formatUptime(n.uptime_secs) : '已离线'}
                      </div>
                      <div className="text-[var(--text-muted)] truncate">
                        端口 {n.port_range}
                      </div>
                    </div>
                  </div>

                  {/* CPU & Memory Precision Bars */}
                  <div className="grid grid-cols-2 gap-3 font-mono text-[11.5px] tabular">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[var(--text-secondary)]">CPU</span>
                        <span className="text-[var(--text-primary)]">
                          {n.online ? `${cpu.toFixed(0)}%` : '—'}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-[var(--r-xs)] bg-[var(--bg-muted)]">
                        <div
                          className="h-full rounded-[var(--r-xs)] transition-all"
                          style={{
                            width: n.online ? `${Math.max(cpu, 2)}%` : '0%',
                            backgroundColor: usageBarColor(cpu),
                          }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[var(--text-secondary)]">MEM</span>
                        <span className="text-[var(--text-primary)]">
                          {n.online ? `${mem.toFixed(0)}%` : '—'}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-[var(--r-xs)] bg-[var(--bg-muted)]">
                        <div
                          className="h-full rounded-[var(--r-xs)] transition-all"
                          style={{
                            width: n.online ? `${Math.max(mem, 2)}%` : '0%',
                            backgroundColor: usageBarColor(mem),
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Traffic Quota Progress */}
                  {n.traffic_quota && (
                    <div
                      style={{
                        borderColor: 'var(--border)',
                        backgroundColor: 'var(--bg-canvas)',
                      }}
                      className="rounded-[var(--r-sm)] border px-2.5 py-2 font-mono text-[11px] tabular"
                    >
                      {n.traffic_quota.cycle === 'unlimited' ? (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2 text-[var(--text-secondary)]">
                            <span>流量额度 · 无限</span>
                            <span className="text-[var(--text-primary)]">
                              累计 {formatBytes(n.traffic_quota.used_bytes)}
                            </span>
                          </div>
                          {(n.traffic_quota.tx_bytes > 0 || n.traffic_quota.rx_bytes > 0) && (
                            <div className="flex items-center justify-end gap-2 text-[10.5px] text-[var(--text-muted)]">
                              <span>↑出 {formatBytes(n.traffic_quota.tx_bytes)}</span>
                              <span>·</span>
                              <span>↓入 {formatBytes(n.traffic_quota.rx_bytes)}</span>
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <span className="text-[var(--text-secondary)] truncate">
                              {trafficCycleLabel(n.traffic_quota.cycle)} ·{' '}
                              {trafficCountModeShort(n.traffic_quota.count_mode)} ·{' '}
                              {formatQuotaSchedule(n.traffic_quota)}
                            </span>
                            <span
                              className="font-semibold shrink-0"
                              style={{ color: quotaTextToneColor(n.traffic_quota.usage_pct) }}
                            >
                              {n.traffic_quota.usage_pct !== null
                                ? formatQuotaPct(n.traffic_quota.usage_pct)
                                : '—'}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-[var(--r-xs)] bg-[var(--bg-muted)]">
                            <div
                              className="h-full rounded-[var(--r-xs)] transition-all"
                              style={{
                                width: `${Math.min(
                                  100,
                                  Math.max(n.traffic_quota.usage_pct ?? 0, 2),
                                )}%`,
                                backgroundColor: quotaToneColor(n.traffic_quota.usage_pct),
                              }}
                            />
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                            <span>
                              {formatBytes(n.traffic_quota.used_bytes)} /{' '}
                              {formatBytes(n.traffic_quota.limit_bytes ?? 0)}
                            </span>
                            <span>
                              {n.traffic_quota.days_until_reset === 0
                                ? '今日重置'
                                : n.traffic_quota.days_until_reset !== null
                                  ? `${n.traffic_quota.days_until_reset}天后重置`
                                  : ''}
                            </span>
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {/* Addresses & NICs */}
                  <div className="space-y-1 font-mono text-[11.5px]">
                    <div className="flex items-center justify-between gap-2 text-[var(--text-secondary)]">
                      <span className="truncate">公网: {n.public_ip || '—'}</span>
                      <span className="truncate">IX: {n.private_ip || '—'}</span>
                    </div>
                    {n.interfaces.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {n.interfaces.map((iface) => (
                          <span
                            key={`${iface.name}-${iface.ipv4}`}
                            style={{
                              backgroundColor: 'var(--bg-muted)',
                              borderColor: 'var(--border)',
                            }}
                            className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border px-1.5 py-0.5 text-[10.5px]"
                          >
                            <span className="text-[var(--text-muted)]">{iface.name}</span>
                            <span className="text-[var(--text-primary)]">{iface.ipv4}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {n.listener_errors.length > 0 && (
                      <div className="flex items-center gap-1 pt-0.5 text-[var(--err)]">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                        <span>{n.listener_errors.length} 个端口绑定冲突</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Card Footer Actions */}
                <div
                  style={{ borderColor: 'var(--border)' }}
                  className="flex flex-wrap items-center justify-between gap-1.5 border-t pt-2.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {showLandingAction && onManageLanding && (
                      <button
                        type="button"
                        onClick={() => onManageLanding(n)}
                        className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--bg-muted)] cursor-pointer"
                      >
                        <Layers className="h-3 w-3" strokeWidth={1.75} />
                        {n.role === 'overseas_direct' ? '协议管理' : '落地协议'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!n.online || wsDisconnected || termLocked}
                      onClick={() => setTermNodeId(n.id)}
                      title={
                        termLocked
                          ? '该节点已启用 DISABLE_TERMINAL 安全隔离，禁用远程终端'
                          : !n.online
                            ? '节点离线'
                            : wsDisconnected
                              ? WS_DISCONNECTED_ACTION_TOOLTIP
                              : '打开 Web 反向 PTY 终端'
                      }
                      className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Terminal className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.75} />
                      终端
                    </button>
                    <button
                      type="button"
                      disabled={
                        !n.online ||
                        wsDisconnected ||
                        runtimeTermLocked ||
                        upgradingIds.has(n.id)
                      }
                      onClick={() => handleUpgradeSingle(n)}
                      title={
                        runtimeTermLocked
                          ? '节点端已禁用远程命令执行 (DISABLE_TERMINAL)，请通过 SSH 手动升级'
                          : !n.online
                            ? '节点离线'
                            : wsDisconnected
                              ? WS_DISCONNECTED_ACTION_TOOLTIP
                              : '一键原地远程升级'
                      }
                      className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <RefreshCw
                        className={`h-3 w-3 text-[var(--ok)] ${
                          upgradingIds.has(n.id) ? 'animate-spin' : ''
                        }`}
                        strokeWidth={1.75}
                      />
                      升级
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopyCommand(n, 'install')}
                      className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {copiedAction?.id === n.id && copiedAction.kind === 'install' ? (
                        <>
                          <Check className="h-3 w-3 text-[var(--ok)]" strokeWidth={2} />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" strokeWidth={1.75} />
                          安装命令
                        </>
                      )}
                    </button>
                  </div>

                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onEdit(n)}
                      aria-label={`编辑 ${n.name}`}
                      className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleting(n)}
                      aria-label={`删除 ${n.name}`}
                      className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="rd-surface overflow-hidden">
          <div className="overflow-x-auto">
          <table className="rd-table">
            <thead>
              <tr>
                <th>节点与地区</th>
                <th>角色 / 线路</th>
                <th>公网 IP / 专线 IP</th>
                <th>上报网卡 IPv4</th>
                <th>资源 / 实时速率</th>
                <th
                  title="基于节点内核 /proc 遥测检测 DDoS 洪水、SYN 半连接、丢包及 C 段 SSH 扫段"
                >
                  健康度
                </th>
                <th className="text-right">规则 / 操作</th>
              </tr>
            </thead>
            <tbody className="text-[13px]">
              {(showRoleGroups
                ? displaySections
                : ([
                    {
                      key: roleFilter as NodeRole,
                      role: roleFilter as NodeRole,
                      isOfflineGroup: false,
                      label: roleLabel(roleFilter as NodeRole),
                      hint: '',
                      items: filtered,
                      onlineCount: filtered.filter((n) => n.online).length,
                    },
                  ] as NodeDisplaySection[])
              ).map((section) => {
                const collapsed = showRoleGroups && collapsedSections.has(section.key);
                const isOfflineSec = Boolean(section.isOfflineGroup);
                return (
                  <Fragment key={section.key}>
                    {showRoleGroups && (
                      <tr
                        style={{
                          backgroundColor: isOfflineSec
                            ? 'var(--err-soft)'
                            : 'var(--bg-muted)',
                        }}
                      >
                        <td colSpan={7} className="px-4 py-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => toggleSectionCollapsed(section.key)}
                              className="flex min-w-0 items-center gap-2 text-left cursor-pointer"
                            >
                              {collapsed ? (
                                <ChevronRight className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" strokeWidth={1.75} />
                              ) : (
                                <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" strokeWidth={1.75} />
                              )}
                              {isOfflineSec ? (
                                <Badge tone="err">
                                  <StatusLed tone="err" pulse className="!h-[5px] !w-[5px]" />
                                  {section.label}
                                </Badge>
                              ) : (
                                <Badge tone={roleBadgeTone(section.role!)}>
                                  {section.label}
                                </Badge>
                              )}
                              <span
                                className="truncate text-[12px]"
                                style={{
                                  color: isOfflineSec
                                    ? 'var(--err-soft-fg)'
                                    : 'var(--text-muted)',
                                }}
                              >
                                {section.hint}
                              </span>
                            </button>
                            <div className="flex items-center gap-2.5 text-[12px]">
                              <span
                                className="font-mono tabular"
                                style={{
                                  color: isOfflineSec
                                    ? 'var(--err-soft-fg)'
                                    : 'var(--text-secondary)',
                                }}
                              >
                                {isOfflineSec
                                  ? `共 ${section.items.length} 台离线`
                                  : `在线 ${section.onlineCount} / ${section.items.length} 台`}
                              </span>
                              {isOfflineSec ? (
                                statusFilter !== 'offline' && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRoleFilter('all');
                                      setStatusFilter('offline');
                                    }}
                                    className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--err-soft-fg)] hover:bg-[var(--err-soft)] cursor-pointer"
                                  >
                                    仅看离线
                                  </button>
                                )
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setRoleFilter(section.role!)}
                                  className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                                >
                                  仅看此类
                                </button>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                    {!collapsed &&
                      section.items.map((n) => {
                const rate = nodeRateMap.get(n.id);
                const downBps = rate?.download_bps ?? 0;
                const upBps = rate?.upload_bps ?? 0;
                const termLocked = Boolean(n.disable_terminal || n.terminal_disabled);
                const runtimeTermLocked = Boolean(n.terminal_disabled);
                const wsDisconnected = isWsDisconnected(n);
                const blockedList = roleSupportsBlockedProtocols(n.role)
                  ? normalizeBlockedProtocols(n.blocked_protocols)
                  : [];
                const blockedNeedsUpgrade =
                  n.online &&
                  blockedList.length > 0 &&
                  !parseSemverSupportsBlockedProtocols(n.node_version);
                const nodeCountry = resolveNodeCountry(n);
                const tcpBadge = formatTcpStateBadge(n.tcp_state);
                const landingInstalled = (n.landing_protocols ?? []).filter((p) => p.installed);
                const showLandingAction = roleSupportsLandingProtocols(n.role) || landingInstalled.length > 0;

                return (
                  <tr key={n.id}>
                    <td className="align-top min-w-[175px]">
                      <div className="flex items-center gap-2">
                        <StatusLed tone={n.online ? 'ok' : 'idle'} />
                        <span className="font-medium text-[var(--text-primary)]">
                          {n.name}
                        </span>
                      </div>
                      <div className="mt-0.5 pl-4 text-[12px] text-[var(--text-muted)] whitespace-nowrap">
                        {nodeCountry ? (
                          <span className="inline-flex items-center gap-1">
                            <CountryLabel code={nodeCountry} />
                            {n.region ? ` · ${n.region}` : ''}
                          </span>
                        ) : (
                          n.region || '未填地区'
                        )}{' '}
                        · 端口 {n.port_range}
                      </div>
                    </td>

                    <td className="px-4 py-3 align-top whitespace-nowrap">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={roleBadgeTone(n.role)}>
                          {roleLabel(n.role)}
                        </Badge>
                        {n.ip_stack === 'ipv6' && <Badge tone="neutral">IPv6</Badge>}
                        {n.ip_stack === 'dual' && <Badge tone="ok">双栈</Badge>}
                        {n.is_po_intranet && <Badge tone="warn">PO 内网</Badge>}
                        {n.edge_enabled && (
                          <Badge
                            tone={
                              n.edge_status?.last_error
                                ? 'warn'
                                : n.edge_status?.running
                                  ? 'accent'
                                  : 'neutral'
                            }
                            title={
                              n.edge_status?.last_error
                                ? `边缘异常: ${n.edge_status.last_error}`
                                : `边缘节点已启用 · 路由 ${n.edge_status?.active_routes ?? 0} 条 · 证书 ${n.edge_status?.loaded_certs ?? 0} 张`
                            }
                          >
                            <Globe className="h-2.5 w-2.5" strokeWidth={2} />
                            Edge · {edgeRegionLabel(n.edge_region)}
                          </Badge>
                        )}
                        {wsDisconnected && (
                          <Badge
                            tone="warn"
                            title={WS_DISCONNECTED_BADGE_TOOLTIP}
                            className="cursor-help"
                          >
                            <AlertTriangle className="h-2.5 w-2.5" strokeWidth={2} />
                            WS 断开
                          </Badge>
                        )}
                        {termLocked && (
                          <Badge tone="warn">
                            <Lock className="h-2.5 w-2.5" strokeWidth={2} />
                            禁终端
                          </Badge>
                        )}
                        {blockedList.length > 0 && (
                          <Badge
                            tone={blockedNeedsUpgrade ? 'warn' : 'neutral'}
                            title={formatBlockedProtocolsTooltip(
                              blockedList,
                              blockedNeedsUpgrade,
                            )}
                            className="cursor-help"
                          >
                            <Shield className="h-2.5 w-2.5" strokeWidth={2} />
                            {formatBlockedProtocolsBadge(blockedList)}
                          </Badge>
                        )}
                        {(n.role === 'entry' || n.role === 'exit') && (
                          <button
                            type="button"
                            onClick={() => onManageIxPairs?.(n.id)}
                            title={
                              n.role === 'entry'
                                ? '点击管理该前置入口配对的 IX 出口'
                                : '点击管理配对到该 IX 出口的前置入口'
                            }
                            className="inline-flex cursor-pointer"
                          >
                            <Badge
                              tone={(n.paired_ix_node_ids?.length ?? 0) > 0 ? 'accent' : 'warn'}
                            >
                              <Link2 className="h-2.5 w-2.5" strokeWidth={2} />
                              {n.role === 'entry'
                                ? (n.paired_ix_node_ids?.length ?? 0) > 0
                                  ? `配对 ${n.paired_ix_node_ids?.length} IX`
                                  : '未配对 IX'
                                : (n.paired_ix_node_ids?.length ?? 0) > 0
                                  ? `${n.paired_ix_node_ids?.length} 入口`
                                  : '未配对入口'}
                            </Badge>
                          </button>
                        )}
                        {n.landing_deploy_job?.running && (
                          <Badge tone="accent">
                            <RefreshCw className="h-2.5 w-2.5 animate-spin" strokeWidth={2} />
                            {n.role === 'overseas_direct' ? '部署协议中' : '部署落地中'}
                          </Badge>
                        )}
                        {landingInstalled.map((lp) => (
                          <Badge
                            key={lp.protocol}
                            tone={lp.running ? 'ok' : 'warn'}
                            className="font-mono"
                            title={lp.detail || LANDING_PROTOCOL_META[lp.protocol].label}
                          >
                            {LANDING_PROTOCOL_META[lp.protocol].shortLabel}:{lp.port}
                          </Badge>
                        ))}
                        {n.line_tag && <Badge tone="neutral">{n.line_tag}</Badge>}
                        {tcpBadge && (
                          <Badge
                            tone={tcpBadge.tone}
                            className="font-mono cursor-help"
                            title={formatTcpStateTooltip(n.tcp_state, n.tcp_tuning)}
                          >
                            <Gauge className="h-2.5 w-2.5" strokeWidth={2} />
                            {tcpBadge.label}
                          </Badge>
                        )}
                      </div>
                      {(() => {
                        const cur = normalizeAgentVersion(n.node_version);
                        const outdated = isAgentVersionOutdated(n.node_version, upstreamVersion);
                        return (
                          <div
                            className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] whitespace-nowrap"
                            title={
                              outdated
                                ? `当前 Agent: ${cur ? `v${cur}` : '未知'} · 上游版本: v${upstreamVersion}`
                                : `当前 Agent: v${cur} · 上游版本: v${upstreamVersion}（已是最新）`
                            }
                          >
                            {outdated ? (
                              <span style={{ color: 'var(--warn-soft-fg)' }}>
                                当前 {cur ? `v${cur}` : '未知'} → 上游 v{upstreamVersion}
                              </span>
                            ) : (
                              <>
                                <span className="text-[var(--text-muted)]">当前 v{cur}</span>
                                <Badge tone="ok" className="!h-[17px] !px-1.5 !text-[10px]">
                                  最新
                                </Badge>
                              </>
                            )}
                          </div>
                        );
                      })()}
                    </td>

                    <td className="px-4 py-3 align-top font-mono text-[12px] whitespace-nowrap">
                      <div className="text-[var(--text-primary)]">
                        公网: {n.public_ip || '—'}
                      </div>
                      <div className="mt-0.5 text-[var(--text-secondary)]">
                        IX: {n.private_ip || '—'}
                      </div>
                    </td>

                    <td className="px-4 py-3 align-top min-w-[175px]">
                      {n.interfaces.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {n.interfaces.map((iface) => (
                            <span
                              key={`${iface.name}-${iface.ipv4}`}
                              style={{
                                backgroundColor: 'var(--bg-muted)',
                                borderColor: 'var(--border)',
                              }}
                              className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border px-1.5 py-0.5 text-[11.5px] font-mono whitespace-nowrap"
                            >
                              <span className="text-[var(--text-muted)]">
                                {iface.name}
                              </span>
                              <span className="text-[var(--text-primary)]">
                                {iface.ipv4}
                              </span>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[12px] text-[var(--text-muted)] whitespace-nowrap">
                          等待上报
                        </span>
                      )}
                    </td>

                    <td className="px-4 py-3 align-top font-mono text-[12px] tabular whitespace-nowrap">
                      {n.online ? (
                        <div className="space-y-0.5">
                          <div className="text-[var(--text-primary)]">
                            CPU {n.cpu_usage?.toFixed(0) ?? 0}% · MEM{' '}
                            {n.mem_usage?.toFixed(0) ?? 0}%
                          </div>
                          <div className="text-[var(--text-secondary)]">
                            {n.active_connections} 连接 · {formatUptime(n.uptime_secs)}
                          </div>
                          {(downBps > 0 || upBps > 0) && (
                            <div className="text-[11px]">
                              <span style={{ color: 'var(--ok)' }}>
                                ↓ {formatMbps(downBps)}
                              </span>{' '}
                              ·{' '}
                              <span style={{ color: 'var(--accent-text)' }}>
                                ↑ {formatMbps(upBps)}
                              </span>
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="text-[var(--text-muted)]">节点离线</span>
                      )}
                      {n.traffic_quota && n.traffic_quota.cycle !== 'unlimited' ? (
                        <div className="mt-1 flex items-center gap-1.5 text-[11px]">
                          <span
                            className="font-semibold"
                            style={{ color: quotaTextToneColor(n.traffic_quota.usage_pct) }}
                          >
                            {n.traffic_quota.usage_pct !== null
                              ? formatQuotaPct(n.traffic_quota.usage_pct)
                              : '—'}
                          </span>
                          <span className="text-[var(--text-muted)]">
                            {formatBytes(n.traffic_quota.used_bytes)}/
                            {formatBytes(n.traffic_quota.limit_bytes ?? 0)} (
                            {trafficCountModeShort(n.traffic_quota.count_mode)})
                          </span>
                        </div>
                      ) : n.traffic_quota &&
                        (n.traffic_quota.used_bytes > 0 || roleSupportsLandingProtocols(n.role)) ? (
                        <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                          累计 {formatBytes(n.traffic_quota.used_bytes)} (↑
                          {formatBytes(n.traffic_quota.tx_bytes)} / ↓
                          {formatBytes(n.traffic_quota.rx_bytes)})
                        </div>
                      ) : null}
                      {n.listener_errors.length > 0 && (
                        <div className="mt-1 flex items-center gap-1 text-[11.5px] text-[var(--err)]">
                          <AlertTriangle className="h-3.5 w-3.5" strokeWidth={1.75} />
                          {n.listener_errors.length} 个端口绑定异常
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-3 align-top whitespace-nowrap">
                      {!n.online ? (
                        <span className="text-[12px] text-[var(--text-muted)]">—</span>
                      ) : n.security_health ? (
                        <HealthIndicator
                          state={n.security_health.level}
                          tooltip={formatNodeHealthMetrics(n.security_health).join('\n')}
                        />
                      ) : (
                        <HealthIndicator
                          state="pending"
                          labelOverride="待更新"
                          tooltip="当前节点版本尚未上报内核安全遥测，更新节点程序后自动启用"
                        />
                      )}
                    </td>

                    <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <span className="font-mono text-[12px] tabular text-[var(--text-secondary)] mr-0.5">
                          {n.rule_count} 条
                        </span>
                        {showLandingAction && onManageLanding && (
                          <button
                            type="button"
                            onClick={() => onManageLanding(n)}
                            title={
                              n.role === 'overseas_direct'
                                ? '管理该海外直连机上的 ss-rust 多协议服务'
                                : '管理该节点上的 ss-rust 落地协议'
                            }
                            className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--bg-muted)] cursor-pointer"
                          >
                            <Layers className="h-3 w-3" strokeWidth={1.75} />
                            协议管理
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={
                            !n.online ||
                            wsDisconnected ||
                            runtimeTermLocked ||
                            upgradingIds.has(n.id)
                          }
                          onClick={() => handleUpgradeSingle(n)}
                          title={
                            runtimeTermLocked
                              ? '节点端已启用 DISABLE_TERMINAL 安全隔离，请通过 SSH 手动执行安装命令升级'
                              : !n.online
                                ? '节点离线时无法远程升级'
                                : wsDisconnected
                                  ? WS_DISCONNECTED_ACTION_TOOLTIP
                                  : `按「${roleLabel(n.role)} / ${n.ip_stack === 'ipv6' ? '仅 IPv6' : n.ip_stack === 'dual' ? '双栈' : 'IPv4'}」配置原地远程升级`
                          }
                          aria-label={`远程升级 ${n.name}`}
                          className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <RefreshCw
                            className={`h-3 w-3 text-[var(--ok)] ${
                              upgradingIds.has(n.id) ? 'animate-spin' : ''
                            }`}
                            strokeWidth={1.75}
                          />
                          {upgradingIds.has(n.id) ? '下发中' : '远程升级'}
                        </button>
                        <button
                          type="button"
                          disabled={!n.online || wsDisconnected || termLocked}
                          onClick={() => setTermNodeId(n.id)}
                          title={
                            termLocked
                              ? '该节点已启用 DISABLE_TERMINAL 安全隔离，禁用远程 Web 终端'
                              : !n.online
                                ? '节点离线时无法连接终端'
                                : wsDisconnected
                                  ? WS_DISCONNECTED_ACTION_TOOLTIP
                                  : '打开 Web 反向 PTY 终端'
                          }
                          aria-label={`打开终端 ${n.name}`}
                          className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Terminal className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.75} />
                          终端
                        </button>
                        {([
                          {
                            kind: 'install',
                            label: '安装命令',
                            title: '复制该节点专属一键安装命令（含独立 Token）',
                          },
                          {
                            kind: 'uninstall',
                            label: '卸载命令',
                            title: '复制该节点对应服务的卸载清理命令',
                          },
                        ] as const).map((item) => {
                          const copied =
                            copiedAction?.id === n.id &&
                            copiedAction.kind === item.kind;
                          return (
                            <button
                              key={item.kind}
                              type="button"
                              onClick={() => handleCopyCommand(n, item.kind)}
                              title={item.title}
                              aria-label={`复制${item.label} ${n.name}`}
                              className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              {copied ? (
                                <>
                                  <Check className="h-3 w-3 text-[var(--ok)]" strokeWidth={2} />
                                  已复制
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" strokeWidth={1.75} />
                                  {item.label}
                                </>
                              )}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          onClick={() => onEdit(n)}
                          aria-label={`配置与部署 ${n.name}`}
                          className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleting(n)}
                          aria-label={`删除 ${n.name}`}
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
        </div>
      )}

      <TerminalModal node={termNode} onClose={() => setTermNodeId(null)} />

      {bbrBatchOpen && (
        <OverlayPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="一键批量 BBR 与 TCP 调优"
          >
          <div
            className="fixed inset-0 rd-scrim"
            onClick={() => !bbrBatchRunning && setBbrBatchOpen(false)}
          />
          <div className="rd-dialog relative z-10 flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden">
            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex items-start justify-between gap-4 border-b px-5 py-4"
            >
              <div>
                <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">
                  一键批量 BBR 与 TCP 缓冲调优
                </h2>
                <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  默认推荐 <code className="font-mono">fq + bbr</code> 并按节点角色自动匹配 TCP 缓冲上限（前置/IX/通用 16MB · 落地/出口/海外直连 32MB）；写入独立{' '}
                  <code className="font-mono">/etc/sysctl.d/99-conduit-deck-tcp.conf</code> 并即时切换网卡队列
                </p>
              </div>
              <button
                type="button"
                disabled={bbrBatchRunning}
                onClick={() => setBbrBatchOpen(false)}
                aria-label="关闭弹窗"
                className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
              >
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="space-y-4 overflow-y-auto px-5 py-4">
              {/* Preset pills */}
              <div>
                <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                  拥塞控制组合预设
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {TCP_TUNING_PRESETS.map((preset) => {
                    const active =
                      bbrBatchQdisc === preset.qdisc &&
                      bbrBatchCc === preset.congestion_control;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={bbrBatchRunning}
                        onClick={() => {
                          setBbrBatchQdisc(preset.qdisc);
                          setBbrBatchCc(preset.congestion_control);
                          if (preset.id === 'keep') {
                            setBbrBatchBufferMode('keep');
                          } else if (bbrBatchBufferMode === 'keep') {
                            setBbrBatchBufferMode('auto_by_role');
                          }
                        }}
                        title={preset.hint}
                        style={{
                          backgroundColor: active
                            ? 'var(--accent-soft)'
                            : 'var(--bg-surface)',
                          borderColor: active ? 'var(--accent)' : 'var(--border)',
                          color: active
                            ? 'var(--accent-soft-fg)'
                            : 'var(--text-primary)',
                        }}
                        className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] font-mono font-medium transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <span>{preset.label}</span>
                        {preset.recommended && (
                          <span className="rounded-[var(--r-xs)] bg-[var(--accent)] px-1 py-0 text-[10px] font-sans text-white">
                            推荐
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    队列调度器 (qdisc)
                  </label>
                  <select
                    className="rd-input font-mono text-[12.5px]"
                    disabled={bbrBatchRunning}
                    value={bbrBatchQdisc}
                    onChange={(e) => setBbrBatchQdisc(e.target.value)}
                  >
                    {TCP_QDISC_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    拥塞算法 (congestion_control)
                  </label>
                  <select
                    className="rd-input font-mono text-[12.5px]"
                    disabled={bbrBatchRunning}
                    value={bbrBatchCc}
                    onChange={(e) => setBbrBatchCc(e.target.value)}
                  >
                    {TCP_COMMON_CC_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    TCP 缓冲窗口策略
                  </label>
                  <select
                    className="rd-input text-[12.5px]"
                    disabled={bbrBatchRunning}
                    value={bbrBatchBufferMode}
                    onChange={(e) =>
                      setBbrBatchBufferMode(
                        e.target.value as 'auto_by_role' | TcpBufferProfile,
                      )
                    }
                  >
                    <option value="auto_by_role">
                      按节点角色自动推荐（16MB / 32MB · 推荐）
                    </option>
                    {TCP_BUFFER_PROFILE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        统一：{opt.label}（{opt.sizeTag}）
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Filter row */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div
                  style={{
                    backgroundColor: 'var(--bg-muted)',
                    borderColor: 'var(--border)',
                  }}
                  className="inline-flex flex-wrap rounded-[var(--r-sm)] border p-0.5 text-[12px]"
                >
                  {(
                    [
                      { key: 'all', label: '全部' },
                      { key: 'entry', label: '前置入口' },
                      { key: 'exit', label: 'IX 出口' },
                      { key: 'relay', label: '通用节点' },
                      { key: 'egress', label: '出口' },
                      { key: 'landing', label: '落地' },
                      { key: 'overseas_direct', label: '海外直连机' },
                    ] as const
                  ).map((opt) => {
                    const active = bbrBatchRole === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        disabled={bbrBatchRunning}
                        onClick={() => setBbrBatchRole(opt.key)}
                        style={{
                          backgroundColor: active
                            ? 'var(--bg-surface-solid)'
                            : 'transparent',
                          color: active
                            ? 'var(--text-primary)'
                            : 'var(--text-secondary)',
                        }}
                        className="rounded-[var(--r-xs)] px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text-primary)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={bbrBatchRunning}
                    checked={bbrBatchOnlyNonOptimal}
                    onChange={(e) => setBbrBatchOnlyNonOptimal(e.target.checked)}
                    className="h-3.5 w-3.5 rounded-[var(--r-xs)] accent-[var(--accent)]"
                  />
                  <span>仅显示未处于 fq + bbr 的节点</span>
                </label>
              </div>

              {/* Node table */}
              <div
                style={{ borderColor: 'var(--border)' }}
                className="overflow-hidden rounded-[var(--r-md)] border"
              >
                {bbrBatchCandidates.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[13px] text-[var(--text-muted)]">
                    当前筛选条件下没有可调优的在线节点
                  </div>
                ) : (
                  <div className="max-h-[40vh] overflow-y-auto divide-y divide-[var(--border)]">
                    {bbrBatchCandidates.map((n) => {
                      const supported = nodeSupportsTcpTuning(n.node_version);
                      const checked = supported && !bbrBatchExcludedIds.has(n.id);
                      const liveBadge = formatTcpStateBadge(n.tcp_state);
                      const targetCfg = resolveBatchTcpTuning(n);
                      const status = bbrBatchStatuses[n.id] ?? { state: 'idle' };

                      return (
                        <div
                          key={n.id}
                          className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12.5px] ${
                            !supported ? 'opacity-65' : ''
                          }`}
                        >
                          <label className="flex min-w-0 flex-wrap items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              disabled={!supported || bbrBatchRunning}
                              checked={checked}
                              onChange={(e) => {
                                const isChecked = e.target.checked;
                                setBbrBatchExcludedIds((prev) => {
                                  const next = new Set(prev);
                                  if (isChecked) next.delete(n.id);
                                  else next.add(n.id);
                                  return next;
                                });
                              }}
                              className="h-3.5 w-3.5 rounded-[var(--r-xs)] accent-[var(--accent)]"
                            />
                            <span className="font-medium text-[var(--text-primary)]">
                              {n.name}
                            </span>
                            <Badge tone={roleBadgeTone(n.role)}>
                              {roleLabel(n.role)}
                            </Badge>
                            {!supported ? (
                              <Badge tone="warn" className="font-mono">
                                需先升级 v1.7.0+ (当前 {n.node_version ? `v${n.node_version}` : '未知'})
                              </Badge>
                            ) : liveBadge ? (
                              <Badge tone={liveBadge.tone} className="font-mono">
                                现状: {liveBadge.label}
                              </Badge>
                            ) : (
                              <Badge tone="neutral">等待上报</Badge>
                            )}
                            {supported && (
                              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                                → {targetCfg.qdisc}+{targetCfg.congestion_control} ·{' '}
                                {bufferProfileLabel(targetCfg.buffer_profile)}
                              </span>
                            )}
                          </label>

                          <div className="font-mono text-[11.5px] whitespace-nowrap">
                            {status.state === 'idle' && (
                              <span className="text-[var(--text-muted)]">
                                {supported ? (checked ? '待应用' : '已跳过') : '版本过低'}
                              </span>
                            )}
                            {status.state === 'running' && (
                              <span className="inline-flex items-center gap-1 text-[var(--accent-text)]">
                                <RefreshCw className="h-3 w-3 animate-spin" />
                                {status.text}
                              </span>
                            )}
                            {status.state === 'ok' && (
                              <span style={{ color: 'var(--ok)' }}>{status.text}</span>
                            )}
                            {status.state === 'err' && (
                              <span style={{ color: 'var(--err)' }}>{status.text}</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3.5"
            >
              <span className="text-[12px] text-[var(--text-muted)]">
                已选中 {bbrBatchSelectedTargets.length} 台支持 BBR 调优的在线节点（离线、禁终端或低于 v1.7.0 节点自动跳过）
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={bbrBatchRunning}
                  onClick={() => setBbrBatchOpen(false)}
                  className="rd-btn-secondary"
                >
                  关闭
                </button>
                <button
                  type="button"
                  disabled={bbrBatchRunning || bbrBatchSelectedTargets.length === 0}
                  onClick={handleBatchApplyBbr}
                  className="rd-btn-primary"
                >
                  <Gauge
                    className={`h-3.5 w-3.5 ${bbrBatchRunning ? 'animate-spin' : ''}`}
                    strokeWidth={2}
                  />
                  {bbrBatchRunning
                    ? '正在批量应用…'
                    : `立即批量应用 (${bbrBatchSelectedTargets.length} 台)`}
                </button>
              </div>
            </div>
          </div>
        </div>
        </OverlayPortal>
      )}

      {batchOpen && (
        <OverlayPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="一键远程升级节点"
          >
            <div
              className="fixed inset-0 rd-scrim"
              onClick={() => !batchRunning && setBatchOpen(false)}
            />
            <div className="rd-dialog relative z-10 flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden">
            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex items-start justify-between gap-4 border-b px-5 py-4"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">
                    一键远程升级节点
                  </h2>
                  <Badge tone="accent" className="font-mono">
                    上游 Agent v{upstreamVersion}
                  </Badge>
                </div>
                <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  按机器类型与 IP 协议栈筛选在线节点，通过独立 systemd 任务原地更新至{' '}
                  <code className="font-mono">v{upstreamVersion}</code>{' '}
                  并自动重启（已启用 DISABLE_TERMINAL 的节点会自动跳过）
                </p>
              </div>
              <button
                type="button"
                disabled={batchRunning}
                onClick={() => setBatchOpen(false)}
                aria-label="关闭弹窗"
                className="rounded-[var(--r-sm)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
              >
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="space-y-4 overflow-y-auto px-5 py-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                    机器类型
                  </div>
                  <div
                    style={{
                      backgroundColor: 'var(--bg-muted)',
                      borderColor: 'var(--border)',
                    }}
                    className="inline-flex flex-wrap rounded-[var(--r-sm)] border p-0.5 text-[12px]"
                  >
                    {(
                      [
                        { key: 'all', label: '全部' },
                        { key: 'entry', label: '前置入口' },
                        { key: 'exit', label: 'IX 出口' },
                        { key: 'relay', label: '通用节点' },
                        { key: 'egress', label: '出口' },
                        { key: 'landing', label: '落地' },
                        { key: 'overseas_direct', label: '海外直连机' },
                      ] as const
                    ).map((opt) => {
                      const active = batchRole === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          disabled={batchRunning}
                          onClick={() => setBatchRole(opt.key)}
                          style={{
                            backgroundColor: active
                              ? 'var(--bg-surface-solid)'
                              : 'transparent',
                            color: active
                              ? 'var(--text-primary)'
                              : 'var(--text-secondary)',
                          }}
                          className="rounded-[var(--r-xs)] px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-50"
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                    IP 协议栈
                  </div>
                  <div
                    style={{
                      backgroundColor: 'var(--bg-muted)',
                      borderColor: 'var(--border)',
                    }}
                    className="inline-flex flex-wrap rounded-[var(--r-sm)] border p-0.5 text-[12px]"
                  >
                    {(
                      [
                        { key: 'all', label: '全部' },
                        { key: 'ipv4', label: '仅 IPv4' },
                        { key: 'ipv6', label: '仅 IPv6' },
                        { key: 'dual', label: '双栈' },
                      ] as const
                    ).map((opt) => {
                      const active = batchIpStack === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          disabled={batchRunning}
                          onClick={() => setBatchIpStack(opt.key)}
                          style={{
                            backgroundColor: active
                              ? 'var(--bg-surface-solid)'
                              : 'transparent',
                            color: active
                              ? 'var(--text-primary)'
                              : 'var(--text-secondary)',
                          }}
                          className="rounded-[var(--r-xs)] px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-50"
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text-primary)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  disabled={batchRunning}
                  checked={batchPendingOnly}
                  onChange={(e) => setBatchPendingOnly(e.target.checked)}
                  className="h-3.5 w-3.5 rounded-[var(--r-xs)] accent-[var(--accent)]"
                />
                <span>
                  仅升级低于最新版本的节点（待升至 v{upstreamVersion}：{pendingUpgradeCount} 台）
                </span>
              </label>

              <div
                style={{ borderColor: 'var(--border)' }}
                className="overflow-hidden rounded-[var(--r-md)] border"
              >
                {batchTargets.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[13px] text-[var(--text-muted)]">
                    当前筛选条件下没有可远程升级的在线节点
                  </div>
                ) : (
                  <div className="max-h-[42vh] overflow-y-auto divide-y divide-[var(--border)]">
                    {batchTargets.map((n) => {
                      const status = batchStatuses[n.id] ?? { state: 'idle' };
                      const serviceName = nodeServiceName(n.role);
                      const stackLabel =
                        n.ip_stack === 'ipv6'
                          ? 'IPv6'
                          : n.ip_stack === 'dual'
                            ? '双栈'
                            : 'IPv4';
                      return (
                        <div
                          key={n.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12.5px]"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="font-medium text-[var(--text-primary)]">
                              {n.name}
                            </span>
                            <Badge tone={roleBadgeTone(n.role)}>
                              {roleLabel(n.role)}
                            </Badge>
                            <Badge
                              tone={
                                n.ip_stack === 'dual'
                                  ? 'ok'
                                  : n.ip_stack === 'ipv6'
                                    ? 'neutral'
                                    : 'neutral'
                              }
                            >
                              {stackLabel}
                            </Badge>
                            {n.is_po_intranet && <Badge tone="warn">PO 代理</Badge>}
                            {(() => {
                              const cur = normalizeAgentVersion(n.node_version);
                              const outdated = isAgentVersionOutdated(
                                n.node_version,
                                upstreamVersion,
                              );
                              return outdated ? (
                                <Badge tone="warn" className="font-mono">
                                  {cur ? `v${cur}` : '未知'} → v{upstreamVersion}
                                </Badge>
                              ) : (
                                <Badge tone="ok" className="font-mono">
                                  v{cur} · 已最新
                                </Badge>
                              );
                            })()}
                            <span className="font-mono text-[11px] text-[var(--text-muted)]">
                              {serviceName}
                            </span>
                          </div>

                          <div className="font-mono text-[11.5px] whitespace-nowrap">
                            {status.state === 'idle' && (
                              <span className="text-[var(--text-muted)]">待下发</span>
                            )}
                            {status.state === 'running' && (
                              <span className="inline-flex items-center gap-1 text-[var(--accent-text)]">
                                <RefreshCw className="h-3 w-3 animate-spin" />
                                {status.text}
                              </span>
                            )}
                            {status.state === 'ok' && (
                              <span style={{ color: 'var(--ok)' }}>{status.text}</span>
                            )}
                            {status.state === 'err' && (
                              <span style={{ color: 'var(--err)' }}>{status.text}</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3.5"
            >
              <span className="text-[12px] text-[var(--text-muted)]">
                已匹配 {batchTargets.length} 台在线节点（离线、控制通道断开或禁用终端节点自动排除）
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={batchRunning}
                  onClick={() => setBatchOpen(false)}
                  className="rd-btn-secondary"
                >
                  关闭
                </button>
                <button
                  type="button"
                  disabled={batchRunning || batchTargets.length === 0}
                  onClick={handleBatchUpgrade}
                  className="rd-btn-primary"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${batchRunning ? 'animate-spin' : ''}`}
                    strokeWidth={2}
                  />
                  {batchRunning
                    ? '正在下发升级…'
                    : `开始远程升级 (${batchTargets.length} 台)`}
                </button>
              </div>
            </div>
          </div>
        </div>
        </OverlayPortal>
      )}

      <ConfirmDialog
        open={Boolean(deleting)}
        title={`删除节点「${deleting?.name ?? ''}」？`}
        description="如果仍有规则绑定到该节点，面板会拒绝删除；请先迁移或删除对应规则。"
        busy={busy}
        onConfirm={handleDelete}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
