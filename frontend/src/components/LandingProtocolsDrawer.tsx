import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Layers,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Square,
  Trash2,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  LandingNodeStateResponse,
  LandingProtocolDeploySpec,
  LandingProtocolDetail,
  LandingProtocolKind,
  LandingServiceOp,
  NodeView,
} from '../api/types';
import { formatCountryBadge, resolveNodeCountry } from '../utils/country';
import { CountryLabel } from './CountryFlag';
import {
  LANDING_PROTOCOL_META,
  LANDING_PROTOCOL_ORDER,
  SS_CIPHERS,
  buildLandingClientConfigs,
} from '../utils/landingShare';
import { Badge, ConfirmDialog, CopyButton, Drawer } from './ui';

interface LandingProtocolsDrawerProps {
  open: boolean;
  node: NodeView | null;
  onClose: () => void;
  onChanged: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

interface DeployDraft {
  port: string;
  ssCipher: string;
  password: string;
  username: string;
  psk: string;
  snellVersion: '6' | '5';
  sni: string;
  wgPeerName: string;
  wgMtu: string;
}

function emptyDraft(detail?: LandingProtocolDetail): DeployDraft {
  return {
    port: detail?.port ? String(detail.port) : '',
    ssCipher: detail?.ss_cipher || '2022-blake3-aes-128-gcm',
    password: detail?.password || '',
    username: detail?.username || '',
    psk: detail?.psk || '',
    snellVersion: detail?.snell_version === 5 ? '5' : '6',
    sni: detail?.sni || '',
    wgPeerName: '',
    wgMtu: detail?.wg_mtu ? String(detail.wg_mtu) : '',
  };
}

export function LandingProtocolsDrawer({
  open,
  node,
  onClose,
  onChanged,
  onNotify,
}: LandingProtocolsDrawerProps) {
  const [state, setState] = useState<LandingNodeStateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedDeploy, setExpandedDeploy] = useState<Record<string, boolean>>({});
  const [expandedShare, setExpandedShare] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, DeployDraft>>({});
  const [newWgPeer, setNewWgPeer] = useState('');
  const [lastOutput, setLastOutput] = useState<string>('');
  const [showLog, setShowLog] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState<{
    protocol: LandingProtocolKind | null;
    label: string;
  } | null>(null);

  const fetchLandingState = useCallback(async (quiet = false) => {
    if (!node) return;
    if (!quiet) setLoading(true);
    try {
      const res = await api.getNodeLanding(node.id);
      setState(res);
      setDrafts((prev) => {
        const next = { ...prev };
        for (const p of res.protocols) {
          if (!next[p.protocol]) {
            next[p.protocol] = emptyDraft(p);
          }
        }
        return next;
      });
      if (res.deploy_job?.last_output && !lastOutput) {
        setLastOutput(res.deploy_job.last_output);
      }
    } catch (err) {
      if (!quiet) {
        onNotify(
          'err',
          err instanceof Error
            ? err.message
            : node.role === 'overseas_direct'
              ? '加载节点协议状态失败'
              : '加载落地协议状态失败',
        );
      }
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [node, lastOutput, onNotify]);

  useEffect(() => {
    if (!open || !node) return;
    setState(null);
    setDrafts({});
    setExpandedDeploy({});
    setExpandedShare({});
    setLastOutput('');
    setShowLog(false);
    void fetchLandingState(false);
  }, [open, node?.id]);

  // Poll while background initial deploy job is still running
  useEffect(() => {
    if (!open || !node || !state?.deploy_job?.running) return;
    const timer = window.setInterval(() => {
      void fetchLandingState(true);
      onChanged();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [open, node, state?.deploy_job?.running, fetchLandingState, onChanged]);

  if (!node) return null;

  const nodeCountry = resolveNodeCountry(node);
  const countryBadge = formatCountryBadge(nodeCountry);
  const detailMap = new Map<LandingProtocolKind, LandingProtocolDetail>();
  for (const item of state?.protocols ?? []) {
    detailMap.set(item.protocol, item);
  }
  const canOperate = Boolean(
    state?.ws_connected && state?.supports_landing && !state?.terminal_disabled,
  );
  const directServerHost = node.public_ip.trim() || node.private_ip.trim() || '127.0.0.1';

  const applyActionResult = (
    res: {
      ok: boolean;
      message: string;
      output: string;
      protocols: LandingProtocolDetail[];
    },
    successText: string,
  ) => {
    if (res.output) {
      setLastOutput(res.output);
    }
    if (res.protocols && res.protocols.length > 0) {
      setState((prev) => (prev ? { ...prev, protocols: res.protocols, error: null } : prev));
    }
    onChanged();
    if (res.ok) {
      onNotify('ok', res.message || successText);
    } else {
      setShowLog(true);
      onNotify('err', res.message || '操作未完全成功，请查看执行日志');
    }
  };

  const handleDeploy = async (kind: LandingProtocolKind) => {
    const draft = drafts[kind] ?? emptyDraft(detailMap.get(kind));
    let port: number | null = null;
    if (draft.port.trim()) {
      const parsed = Number(draft.port.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        onNotify('err', '端口必须为 1–65535 之间的整数，或留空自动分配');
        return;
      }
      port = parsed;
    }

    const spec: LandingProtocolDeploySpec = {
      protocol: kind,
      port,
    };
    if (kind === 'ss') {
      spec.ss_cipher = draft.ssCipher;
      if (draft.password.trim()) spec.password = draft.password.trim();
    } else if (kind === 'socks') {
      if (draft.username.trim()) spec.username = draft.username.trim();
      if (draft.password.trim()) spec.password = draft.password.trim();
    } else if (kind === 'snell') {
      spec.snell_version = Number(draft.snellVersion);
      if (draft.psk.trim()) spec.psk = draft.psk.trim();
    } else if (kind === 'anytls') {
      if (draft.password.trim()) spec.password = draft.password.trim();
      if (draft.sni.trim()) spec.sni = draft.sni.trim();
    } else if (kind === 'wg') {
      if (draft.wgPeerName.trim()) spec.wg_peer_name = draft.wgPeerName.trim();
      if (draft.wgMtu.trim()) {
        const mtu = Number(draft.wgMtu.trim());
        if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 1500) {
          onNotify('err', 'WireGuard MTU 需在 1280–1500 之间');
          return;
        }
        spec.wg_mtu = mtu;
      }
    }

    setBusyKey(`deploy:${kind}`);
    try {
      const res = await api.deployNodeLanding(node.id, spec);
      applyActionResult(res, `${LANDING_PROTOCOL_META[kind].label} 部署完成`);
      setExpandedDeploy((prev) => ({ ...prev, [kind]: false }));
      setDrafts((prev) => {
        const updated = res.protocols.find((p) => p.protocol === kind);
        return updated ? { ...prev, [kind]: emptyDraft(updated) } : prev;
      });
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '部署失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleServiceOp = async (kind: LandingProtocolKind, op: LandingServiceOp) => {
    setBusyKey(`svc:${kind}:${op}`);
    try {
      const res = await api.controlNodeLandingService(node.id, { protocol: kind, op });
      applyActionResult(res, `${LANDING_PROTOCOL_META[kind].shortLabel} 已执行 ${op}`);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '服务控制失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdate = async (kind: LandingProtocolKind | null) => {
    setBusyKey(`update:${kind ?? 'all'}`);
    try {
      const res = await api.updateNodeLanding(node.id, { protocol: kind, force: false });
      applyActionResult(
        res,
        kind
          ? `${LANDING_PROTOCOL_META[kind].shortLabel} 更新完成`
          : node.role === 'overseas_direct'
            ? '全部节点协议已检查更新'
            : '全部落地协议已检查更新',
      );
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '更新失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUninstallConfirm = async () => {
    if (!confirmUninstall) return;
    setBusyKey(`uninstall:${confirmUninstall.protocol ?? 'all'}`);
    try {
      const res = await api.uninstallNodeLanding(node.id, {
        protocol: confirmUninstall.protocol,
      });
      applyActionResult(res, `已卸载 ${confirmUninstall.label}`);
      setConfirmUninstall(null);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '卸载失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddWgPeer = async () => {
    setBusyKey('wg:add-peer');
    try {
      const res = await api.addNodeLandingWgPeer(node.id, {
        peer_name: newWgPeer.trim() || undefined,
      });
      applyActionResult(res, '已添加 WireGuard Peer');
      setNewWgPeer('');
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '添加 Peer 失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelWgPeer = async (peerName: string) => {
    setBusyKey(`wg:del:${peerName}`);
    try {
      const res = await api.delNodeLandingWgPeer(node.id, peerName);
      applyActionResult(res, `已删除 Peer ${peerName}`);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '删除 Peer 失败');
    } finally {
      setBusyKey(null);
    }
  };

  const anyInstalled = Array.from(detailMap.values()).some((d) => d.installed);

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        title={
          node.role === 'overseas_direct'
            ? `直连协议管理 · ${node.name}`
            : `落地协议管理 · ${node.name}`
        }
        subtitle={`集成 joshcheng820222/ss-rust（v2.2.1）多协议隔离管理 ${countryBadge ? `· ${countryBadge}` : ''}`}
        footer={
          <>
            {anyInstalled && (
              <button
                type="button"
                disabled={!canOperate || busyKey !== null}
                onClick={() => handleUpdate(null)}
                className="rd-btn-secondary"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${busyKey === 'update:all' ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                />
                检查全部更新
              </button>
            )}
            <button
              type="button"
              disabled={loading || busyKey !== null}
              onClick={() => fetchLandingState(false)}
              className="rd-btn-secondary"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                strokeWidth={1.75}
              />
              刷新状态
            </button>
            <button type="button" onClick={onClose} className="rd-btn-primary">
              完成关闭
            </button>
          </>
        }
      >
        <div className="space-y-4">
          {/* Status Header */}
          <div
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border)',
            }}
            className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border px-3 py-2.5 text-[12px]"
          >
            <div className="flex flex-wrap items-center gap-2">
              {nodeCountry && (
                <Badge tone="neutral">
                  <CountryLabel code={nodeCountry} />
                </Badge>
              )}
              <span className="font-mono text-[var(--text-primary)]">
                {node.public_ip || node.private_ip || '未填 IP'}
              </span>
              {node.node_version && (
                <Badge tone={state?.supports_landing === false ? 'warn' : 'ok'}>
                  Agent v{node.node_version.replace(/^[vV]/, '')}
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Badge tone={node.online && state?.ws_connected ? 'ok' : 'warn'}>
                {node.online && state?.ws_connected ? '控制通道在线' : '控制通道离线'}
              </Badge>
            </div>
          </div>

          {/* Warnings / Errors */}
          {state?.error && (
            <div
              style={{
                backgroundColor: 'var(--warn-soft)',
                borderColor: 'var(--warn)',
                color: 'var(--warn-soft-fg)',
              }}
              className="flex items-start gap-2 rounded-[3px] border px-3 py-2 text-[12.5px]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span>{state.error}</span>
            </div>
          )}

          {/* Auto-deploy background progress banner */}
          {state?.deploy_job && (state.deploy_job.running || state.deploy_job.failed.length > 0) && (
            <div
              style={{
                backgroundColor: state.deploy_job.running
                  ? 'var(--accent-soft)'
                  : 'var(--warn-soft)',
                borderColor: state.deploy_job.running ? 'var(--accent)' : 'var(--warn)',
                color: state.deploy_job.running
                  ? 'var(--accent-soft-fg)'
                  : 'var(--warn-soft-fg)',
              }}
              className="rounded-[3px] border px-3 py-2.5 text-[12.5px] space-y-1"
            >
              <div className="flex items-center justify-between gap-2 font-medium">
                <span>
                  {state.deploy_job.running
                    ? `正在自动部署：${
                        state.deploy_job.current_protocol
                          ? LANDING_PROTOCOL_META[state.deploy_job.current_protocol].label
                          : '准备中'
                      }`
                    : '首次上线自动部署已完成（存在异常项）'}
                </span>
                {state.deploy_job.completed.length > 0 && (
                  <span className="font-mono text-[11px]">
                    已完成 {state.deploy_job.completed.length} 项
                  </span>
                )}
              </div>
              {state.deploy_job.failed.length > 0 && (
                <div className="text-[11.5px]">{state.deploy_job.failed.join('；')}</div>
              )}
            </div>
          )}

          {/* Pending desired protocols queued before node connects */}
          {!state?.deploy_job?.running && (state?.desired_protocols?.length ?? 0) > 0 && (
            <div
              style={{
                backgroundColor: 'var(--bg-muted)',
                borderColor: 'var(--border)',
              }}
              className="rounded-[3px] border px-3 py-2 text-[12px] text-[var(--text-secondary)]"
            >
              已排队等待节点首次上线自动安装：
              {state!.desired_protocols
                .map((s) => LANDING_PROTOCOL_META[s.protocol].shortLabel)
                .join(' / ')}
            </div>
          )}

          {loading && !state ? (
            <div className="py-12 text-center text-[13px] text-[var(--text-muted)]">
              正在检测节点上的 ss-rust 协议状态…
            </div>
          ) : (
            <div className="space-y-3">
              {LANDING_PROTOCOL_ORDER.map((kind) => {
                const meta = LANDING_PROTOCOL_META[kind];
                const detail = detailMap.get(kind);
                const installed = Boolean(detail?.installed);
                const running = Boolean(detail?.running);
                const draft = drafts[kind] ?? emptyDraft(detail);
                const deployOpen = Boolean(expandedDeploy[kind]);
                const shareOpen = Boolean(expandedShare[kind]);
                const configs =
                  installed && detail
                    ? buildLandingClientConfigs(detail, {
                        serverHost: directServerHost,
                        serverPort: detail.port,
                        tag: `${node.name}-${meta.shortLabel}`,
                      })
                    : null;

                return (
                  <div
                    key={kind}
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: installed
                        ? running
                          ? 'var(--ok)'
                          : 'var(--warn)'
                        : 'var(--border)',
                    }}
                    className="rounded-[3px] border p-3.5 space-y-3"
                  >
                    {/* Header row */}
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            {meta.label}
                          </span>
                          {installed ? (
                            <Badge tone={running ? 'ok' : 'warn'}>
                              {running ? '运行中' : '已停止'}
                            </Badge>
                          ) : (
                            <Badge tone="neutral">未安装</Badge>
                          )}
                          {installed && detail?.port ? (
                            <Badge tone="neutral" className="font-mono">
                              :{detail.port}
                            </Badge>
                          ) : null}
                          {detail?.detail && (
                            <span className="text-[11.5px] text-[var(--text-muted)]">
                              {detail.detail}
                            </span>
                          )}
                        </div>
                        <p className="text-[11.5px] text-[var(--text-muted)]">{meta.summary}</p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {installed && (
                          <>
                            {running ? (
                              <>
                                <button
                                  type="button"
                                  disabled={!canOperate || busyKey !== null}
                                  onClick={() => handleServiceOp(kind, 'restart')}
                                  className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40"
                                >
                                  <RotateCw className="h-3 w-3" strokeWidth={1.75} />
                                  重启
                                </button>
                                <button
                                  type="button"
                                  disabled={!canOperate || busyKey !== null}
                                  onClick={() => handleServiceOp(kind, 'stop')}
                                  className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40"
                                >
                                  <Square className="h-3 w-3" strokeWidth={1.75} />
                                  停止
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={!canOperate || busyKey !== null}
                                onClick={() => handleServiceOp(kind, 'start')}
                                className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] text-[var(--ok)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40"
                              >
                                <Play className="h-3 w-3" strokeWidth={1.75} />
                                启动
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={!canOperate || busyKey !== null}
                              onClick={() => handleUpdate(kind)}
                              className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40"
                            >
                              更新
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedShare((prev) => ({
                                  ...prev,
                                  [kind]: !prev[kind],
                                }))
                              }
                              className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] text-[var(--accent)] hover:bg-[var(--bg-muted)] cursor-pointer"
                            >
                              配置导出
                            </button>
                            <button
                              type="button"
                              disabled={!canOperate || busyKey !== null}
                              onClick={() =>
                                setConfirmUninstall({ protocol: kind, label: meta.label })
                              }
                              className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] px-2 py-1 text-[11.5px] text-[var(--err)] hover:bg-[var(--err-soft)] cursor-pointer disabled:opacity-40"
                            >
                              卸载
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={!canOperate && !deployOpen}
                          onClick={() => {
                            if (!drafts[kind]) {
                              setDrafts((prev) => ({ ...prev, [kind]: emptyDraft(detail) }));
                            }
                            setExpandedDeploy((prev) => ({ ...prev, [kind]: !prev[kind] }));
                          }}
                          className={
                            installed
                              ? 'inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 py-1 text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer'
                              : 'rd-btn-primary !py-1 !px-2.5 !text-[12px]'
                          }
                        >
                          <Layers className="h-3 w-3" strokeWidth={1.75} />
                          {installed ? '重配' : '部署安装'}
                        </button>
                      </div>
                    </div>

                    {/* Deploy / Reconfigure Form */}
                    {deployOpen && (
                      <div
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                        }}
                        className="rounded-[3px] border p-3 space-y-3"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                              监听端口（留空自动随机分配）
                            </label>
                            <input
                              className="rd-input font-mono !text-[12.5px]"
                              placeholder={`默认/建议 ${meta.defaultPort}`}
                              value={draft.port}
                              onChange={(e) =>
                                setDrafts((prev) => ({
                                  ...prev,
                                  [kind]: { ...draft, port: e.target.value },
                                }))
                              }
                            />
                          </div>

                          {kind === 'ss' && (
                            <>
                              <div>
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  加密算法
                                </label>
                                <select
                                  className="rd-input !text-[12.5px] font-mono"
                                  value={draft.ssCipher}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, ssCipher: e.target.value },
                                    }))
                                  }
                                >
                                  {SS_CIPHERS.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="sm:col-span-2">
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  密码（留空由节点端按算法规范自动生成）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="留空自动生成随机密钥"
                                  value={draft.password}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, password: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                            </>
                          )}

                          {kind === 'socks' && (
                            <>
                              <div>
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  认证用户名（留空自动生成）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="ssrust"
                                  value={draft.username}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, username: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                              <div className="sm:col-span-2">
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  认证密码（留空自动生成高强度随机密码）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="留空自动生成"
                                  value={draft.password}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, password: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                            </>
                          )}

                          {kind === 'snell' && (
                            <>
                              <div>
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  Snell 版本
                                </label>
                                <select
                                  className="rd-input !text-[12.5px]"
                                  value={draft.snellVersion}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: {
                                        ...draft,
                                        snellVersion: e.target.value === '5' ? '5' : '6',
                                      },
                                    }))
                                  }
                                >
                                  <option value="6">Snell v6（推荐）</option>
                                  <option value="5">Snell v5</option>
                                </select>
                              </div>
                              <div className="sm:col-span-2">
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  PSK 密钥（12–255 位，留空自动生成）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="留空自动生成"
                                  value={draft.psk}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, psk: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                            </>
                          )}

                          {kind === 'anytls' && (
                            <>
                              <div>
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  伪装 SNI（可选）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="默认 www.bing.com"
                                  value={draft.sni}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, sni: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                              <div className="sm:col-span-2">
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  连接密码（留空自动生成）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="留空自动生成"
                                  value={draft.password}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, password: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                            </>
                          )}

                          {kind === 'wg' && (
                            <>
                              <div>
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  MTU（1280–1500）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="默认自动"
                                  value={draft.wgMtu}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, wgMtu: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                              <div className="sm:col-span-2">
                                <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                                  首个 Peer 名称（可选）
                                </label>
                                <input
                                  className="rd-input font-mono !text-[12.5px]"
                                  placeholder="默认 client1"
                                  value={draft.wgPeerName}
                                  onChange={(e) =>
                                    setDrafts((prev) => ({
                                      ...prev,
                                      [kind]: { ...draft, wgPeerName: e.target.value },
                                    }))
                                  }
                                />
                              </div>
                            </>
                          )}
                        </div>

                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedDeploy((prev) => ({ ...prev, [kind]: false }))
                            }
                            className="rd-btn-secondary !py-1 !px-2.5 !text-[12px]"
                          >
                            收起
                          </button>
                          <button
                            type="button"
                            disabled={!canOperate || busyKey !== null}
                            onClick={() => handleDeploy(kind)}
                            className="rd-btn-primary !py-1 !px-3 !text-[12px]"
                          >
                            {busyKey === `deploy:${kind}`
                              ? '下发执行中（可能需要 15-60 秒）…'
                              : installed
                                ? '应用并重配'
                                : '确认部署'}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* WireGuard Multi-Peer Manager */}
                    {installed && kind === 'wg' && detail && (
                      <div
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                        }}
                        className="rounded-[3px] border p-3 space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[12px] font-medium text-[var(--text-primary)]">
                            WireGuard Peers ({detail.wg_peers?.length ?? 0})
                            {detail.wg_backend ? ` · ${detail.wg_backend}` : ''}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <input
                              className="rd-input !w-32 font-mono !py-1 !text-[12px]"
                              placeholder="peer 名称（可选）"
                              value={newWgPeer}
                              onChange={(e) => setNewWgPeer(e.target.value)}
                            />
                            <button
                              type="button"
                              disabled={!canOperate || busyKey !== null}
                              onClick={handleAddWgPeer}
                              className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer disabled:opacity-40"
                            >
                              <Plus className="h-3 w-3" strokeWidth={2} />
                              新增 Peer
                            </button>
                          </div>
                        </div>

                        {(detail.wg_peers?.length ?? 0) === 0 ? (
                          <div className="text-[11.5px] text-[var(--text-muted)]">
                            暂无 Peer 配置
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {detail.wg_peers!.map((peer) => (
                              <div
                                key={peer.name}
                                style={{ borderColor: 'var(--border)' }}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px]"
                              >
                                <div className="font-mono">
                                  <span className="font-semibold text-[var(--text-primary)]">
                                    {peer.name}
                                  </span>
                                  <span className="ml-2 text-[11.5px] text-[var(--text-muted)]">
                                    {peer.ipv4}
                                    {peer.ipv6 ? ` / ${peer.ipv6}` : ''}
                                  </span>
                                </div>
                                <div className="flex items-center gap-1">
                                  {peer.client_conf && (
                                    <CopyButton value={peer.client_conf} label="复制 .conf" />
                                  )}
                                  <button
                                    type="button"
                                    disabled={!canOperate || busyKey !== null}
                                    onClick={() => handleDelWgPeer(peer.name)}
                                    title={`删除 Peer ${peer.name}`}
                                    className="rounded-[2px] p-1 text-[var(--text-secondary)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer disabled:opacity-40"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Direct Landing Client Config Preview */}
                    {shareOpen && configs && (
                      <div
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                        }}
                        className="rounded-[3px] border p-3 space-y-2.5"
                      >
                        <div className="text-[11.5px] text-[var(--text-muted)]">
                          {node.role === 'overseas_direct'
                            ? `以下为直连此海外直连机的客户端配置（${directServerHost}:${detail?.port}）。如需经专线中转，也可在规则列表选中此节点协议并导出中转配置。`
                            : `以下为直连此落地节点的客户端配置（${directServerHost}:${detail?.port}）。配置专线中转后，可在规则列表点击「客户端配置」自动替换为专线入口地址。`}
                        </div>
                        {configs.uri && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                                通用 URI
                              </span>
                              <CopyButton value={configs.uri} label="复制 URI" />
                            </div>
                            <pre className="overflow-x-auto rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] text-[var(--text-primary)]">
                              {configs.uri}
                            </pre>
                          </div>
                        )}
                        {configs.surge && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                                Surge 节点行
                              </span>
                              <CopyButton value={configs.surge} label="复制 Surge" />
                            </div>
                            <pre className="overflow-x-auto rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] text-[var(--text-primary)]">
                              {configs.surge}
                            </pre>
                          </div>
                        )}
                        {configs.clash && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                                Clash / Mihomo YAML
                              </span>
                              <CopyButton value={configs.clash} label="复制 Clash" />
                            </div>
                            <pre className="overflow-x-auto rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] text-[var(--text-primary)]">
                              {configs.clash}
                            </pre>
                          </div>
                        )}
                        {configs.singbox && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                                sing-box Outbound JSON
                              </span>
                              <CopyButton value={configs.singbox} label="复制 JSON" />
                            </div>
                            <pre className="overflow-x-auto rounded-[2px] border border-[var(--border)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] text-[var(--text-primary)]">
                              {configs.singbox}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Execution log */}
          {lastOutput && (
            <div
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-canvas)' }}
              className="rounded-[3px] border"
            >
              <button
                type="button"
                onClick={() => setShowLog((prev) => !prev)}
                className="flex w-full items-center justify-between px-3 py-2 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span>最近一次执行输出日志</span>
                {showLog ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
              {showLog && (
                <pre className="max-h-56 overflow-auto border-t border-[var(--border)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap">
                  {lastOutput}
                </pre>
              )}
            </div>
          )}
        </div>
      </Drawer>

      <ConfirmDialog
        open={confirmUninstall !== null}
        title={`卸载 ${confirmUninstall?.label ?? ''}？`}
        description="将停止并移除该协议的 systemd 服务与配置，不影响同机其他协议与 ConduitDeck Agent 服务。"
        confirmLabel="确认卸载"
        danger
        busy={busyKey !== null}
        onConfirm={handleUninstallConfirm}
        onCancel={() => setConfirmUninstall(null)}
      />
    </>
  );
}
