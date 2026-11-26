import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { IpStack, NodeRole, NodeView } from '../api/types';
import {
  formatNodeHealthMetrics,
  formatUptime,
  roleBadgeTone,
  roleLabel,
} from '../utils/format';
import {
  buildNodeUninstallSnippet,
  buildNodeViewDeploySnippet,
  nodeServiceName,
} from '../utils/deploy';
import { TerminalModal } from '../components/TerminalModal';
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  HealthIndicator,
  TableSkeleton,
} from '../components/ui';

interface NodesPageProps {
  nodes: NodeView[];
  loading: boolean;
  onCreate: () => void;
  onEdit: (node: NodeView) => void;
  onChanged: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

const TARGET_NODE_VERSION = '1.1.0';

function isNodeOutdated(n: NodeView): boolean {
  return !n.security_health || n.node_version !== TARGET_NODE_VERSION;
}

export function NodesPage({
  nodes,
  loading,
  onCreate,
  onEdit,
  onChanged,
  onNotify,
}: NodesPageProps) {
  const [roleFilter, setRoleFilter] = useState<'all' | NodeRole>('all');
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

  const termNode = useMemo(
    () => (termNodeId !== null ? nodes.find((n) => n.id === termNodeId) ?? null : null),
    [nodes, termNodeId],
  );

  const onlineNodes = useMemo(() => nodes.filter((n) => n.online), [nodes]);
  const pendingUpgradeCount = useMemo(
    () => onlineNodes.filter(isNodeOutdated).length,
    [onlineNodes],
  );
  const batchTargets = useMemo(() => {
    return onlineNodes.filter((n) => {
      if (batchRole !== 'all' && n.role !== batchRole) return false;
      const stack = n.ip_stack || 'ipv4';
      if (batchIpStack !== 'all' && stack !== batchIpStack) return false;
      if (batchPendingOnly && !isNodeOutdated(n)) return false;
      return true;
    });
  }, [onlineNodes, batchRole, batchIpStack, batchPendingOnly]);

  const openBatchUpgrade = () => {
    setBatchRole(roleFilter);
    setBatchIpStack('all');
    setBatchPendingOnly(onlineNodes.some(isNodeOutdated));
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
    if (roleFilter === 'all') return nodes;
    return nodes.filter((n) => n.role === roleFilter);
  }, [nodes, roleFilter]);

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
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            节点管理
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            管理前置入口机与 IX 出口机，查看各节点上报的网卡 IPv4 与监听异常
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="rd-btn-secondary"
            disabled={onlineNodes.length === 0}
            onClick={openBatchUpgrade}
            title={
              onlineNodes.length === 0
                ? '当前没有在线节点'
                : '按机器类型与 IPv4 / IPv6 / 双栈批量远程升级'
            }
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
            一键远程升级
          </button>
          <button type="button" className="rd-btn-primary" onClick={onCreate}>
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            添加节点
          </button>
        </div>
      </div>

      <div
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-surface)' }}
        className="inline-flex rounded-md border p-0.5"
      >
        {(
          [
            { key: 'all', label: `全部 (${nodes.length})` },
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
          ] as const
        ).map((tab) => {
          const active = roleFilter === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setRoleFilter(tab.key)}
              style={{
                backgroundColor: active ? 'var(--bg-muted)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="rounded px-3 py-1 text-[12.5px] font-medium transition-colors cursor-pointer"
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {loading && nodes.length === 0 ? (
        <TableSkeleton rows={4} cols={7} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Server className="h-5 w-5" strokeWidth={1.75} />}
          title={nodes.length === 0 ? '还没有节点' : '该分类下没有节点'}
          description="添加前置入口节点或 IX 出口节点后，复制部署环境变量即可秒级接入。"
          action={
            <button type="button" className="rd-btn-primary" onClick={onCreate}>
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              添加节点
            </button>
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
                <th className="px-4 py-2.5 whitespace-nowrap">节点与地区</th>
                <th className="px-4 py-2.5 whitespace-nowrap">角色 / 线路</th>
                <th className="px-4 py-2.5 whitespace-nowrap">公网 IP / 专线 IP</th>
                <th className="px-4 py-2.5 whitespace-nowrap">上报网卡 IPv4</th>
                <th className="px-4 py-2.5 whitespace-nowrap">资源 / 状态</th>
                <th
                  className="px-4 py-2.5 whitespace-nowrap"
                  title="基于节点内核 /proc 遥测检测 DDoS 洪水、SYN 半连接、丢包及 C 段 SSH 扫段"
                >
                  健康度
                </th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">规则 / 操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)] text-[13px]">
              {filtered.map((n) => (
                <tr key={n.id} className="hover:bg-[var(--bg-muted)]/60">
                  <td className="px-4 py-3 align-top min-w-[175px]">
                    <div className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: n.online
                            ? 'var(--ok)'
                            : 'var(--border-strong)',
                        }}
                      />
                      <span className="font-medium text-[var(--text-primary)]">
                        {n.name}
                      </span>
                    </div>
                    <div className="mt-0.5 pl-4 text-[12px] text-[var(--text-muted)] whitespace-nowrap">
                      {n.region || '未填地区'} · 端口 {n.port_range}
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
                      {n.line_tag && <Badge tone="neutral">{n.line_tag}</Badge>}
                    </div>
                    {n.node_version && (
                      <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
                        v{n.node_version}
                      </div>
                    )}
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
                            className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11.5px] font-mono whitespace-nowrap"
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
                      </div>
                    ) : (
                      <span className="text-[var(--text-muted)]">节点离线</span>
                    )}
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
                      <button
                        type="button"
                        disabled={!n.online || upgradingIds.has(n.id)}
                        onClick={() => handleUpgradeSingle(n)}
                        title={
                          n.online
                            ? `按「${roleLabel(n.role)} / ${n.ip_stack === 'ipv6' ? '仅 IPv6' : n.ip_stack === 'dual' ? '双栈' : 'IPv4'}」配置原地远程升级`
                            : '节点离线时无法远程升级'
                        }
                        aria-label={`远程升级 ${n.name}`}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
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
                        disabled={!n.online}
                        onClick={() => setTermNodeId(n.id)}
                        title={
                          n.online
                            ? '打开 Web 反向 PTY 终端'
                            : '节点离线时无法连接终端'
                        }
                        aria-label={`打开终端 ${n.name}`}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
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
                            className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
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
                        className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleting(n)}
                        aria-label={`删除 ${n.name}`}
                        className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <TerminalModal node={termNode} onClose={() => setTermNodeId(null)} />

      {batchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="一键远程升级节点"
        >
          <div
            className="fixed inset-0 bg-black/45"
            onClick={() => !batchRunning && setBatchOpen(false)}
          />
          <div
            style={{
              backgroundColor: 'var(--bg-surface-solid)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-drawer)',
            }}
            className="relative z-10 flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border"
          >
            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex items-start justify-between gap-4 border-b px-5 py-4"
            >
              <div>
                <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">
                  一键远程升级节点
                </h2>
                <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                  按机器类型与 IP 协议栈筛选在线节点，通过独立 systemd 任务原地更新并自动重启
                </p>
              </div>
              <button
                type="button"
                disabled={batchRunning}
                onClick={() => setBatchOpen(false)}
                aria-label="关闭弹窗"
                className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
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
                    className="inline-flex flex-wrap rounded-md border p-0.5 text-[12px]"
                  >
                    {(
                      [
                        { key: 'all', label: '全部' },
                        { key: 'entry', label: '前置入口' },
                        { key: 'exit', label: 'IX 出口' },
                        { key: 'relay', label: '通用节点' },
                        { key: 'egress', label: '出口' },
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
                          className="rounded px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-50"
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
                    className="inline-flex flex-wrap rounded-md border p-0.5 text-[12px]"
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
                          className="rounded px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-50"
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
                  className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                />
                <span>
                  仅升级低于最新版本的节点（待升至 v{TARGET_NODE_VERSION}：{pendingUpgradeCount} 台）
                </span>
              </label>

              <div
                style={{ borderColor: 'var(--border)' }}
                className="overflow-hidden rounded-lg border"
              >
                {batchTargets.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[13px] text-[var(--text-muted)]">
                    当前筛选条件下没有可升级的在线节点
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
                            <span className="font-mono text-[11px] text-[var(--text-muted)]">
                              {serviceName}
                            </span>
                          </div>

                          <div className="font-mono text-[11.5px] whitespace-nowrap">
                            {status.state === 'idle' && (
                              <span className="text-[var(--text-muted)]">待下发</span>
                            )}
                            {status.state === 'running' && (
                              <span className="inline-flex items-center gap-1 text-[var(--accent)]">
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
                已匹配 {batchTargets.length} 台在线节点（离线节点无法远程下发）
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
