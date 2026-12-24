import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckSquare,
  Compass,
  Play,
  RefreshCw,
  Server,
  Square,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  LookingGlassProbeSpec,
  LookingGlassResponse,
  LookingGlassResultItem,
  NodeRole,
  NodeView,
  Protocol,
  RulePrefill,
} from '../api/types';
import { protocolLabel, roleBadgeTone, roleLabel } from '../utils/format';
import { normalizeCountryCode, resolveNodeCountry } from '../utils/country';
import { CountryLabel } from '../components/CountryFlag';
import { getPairedEntryIdsForExit, getPairedExitIdsForEntry } from '../utils/ixPairs';
import { Badge, EmptyState } from '../components/ui';

interface LookingGlassPageProps {
  nodes: NodeView[];
  onCreateNode: () => void;
  onCreateRuleFromProbe: (prefill: RulePrefill) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

function parseHostPort(normalizedTarget: string): { host: string; port: number } {
  const trimmed = normalizedTarget.trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 1) {
      const host = trimmed.slice(1, closeIdx);
      const rest = trimmed.slice(closeIdx + 1);
      const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443;
      return { host, port: Number.isInteger(port) && port > 0 ? port : 443 };
    }
  }
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0 && !trimmed.slice(0, lastColon).includes(':')) {
    const host = trimmed.slice(0, lastColon);
    const port = Number(trimmed.slice(lastColon + 1));
    return { host, port: Number.isInteger(port) && port > 0 ? port : 443 };
  }
  return { host: trimmed, port: 443 };
}

export function LookingGlassPage({
  nodes,
  onCreateNode,
  onCreateRuleFromProbe,
  onNotify,
}: LookingGlassPageProps) {
  const [target, setTarget] = useState('');
  const [defaultPort, setDefaultPort] = useState('443');
  const [protocol, setProtocol] = useState<Protocol>('tcp');
  const [roleFilter, setRoleFilter] = useState<'all' | NodeRole>('all');
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<number>>(new Set());
  const [expandMultiNic, setExpandMultiNic] = useState(true);

  const [probing, setProbing] = useState(false);
  const [response, setResponse] = useState<LookingGlassResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onlineNodes = useMemo(() => nodes.filter((n) => n.online), [nodes]);

  const visibleNodes = useMemo(() => {
    if (roleFilter === 'all') return onlineNodes;
    return onlineNodes.filter((n) => n.role === roleFilter);
  }, [onlineNodes, roleFilter]);

  const plannedProbes = useMemo<LookingGlassProbeSpec[]>(() => {
    const specs: LookingGlassProbeSpec[] = [];
    for (const node of onlineNodes) {
      if (!selectedNodeIds.has(node.id)) continue;
      specs.push({ node_id: node.id, outbound_bind_ipv4: null });
      if (expandMultiNic && node.interfaces.length > 0) {
        for (const iface of node.interfaces) {
          if (iface.ipv4.trim()) {
            specs.push({ node_id: node.id, outbound_bind_ipv4: iface.ipv4.trim() });
          }
        }
      }
    }
    return specs.slice(0, 64);
  }, [onlineNodes, selectedNodeIds, expandMultiNic]);

  const toggleNode = (id: number) => {
    setSelectedNodeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelectedNodeIds((prev) => {
      const next = new Set(prev);
      for (const n of visibleNodes) next.add(n.id);
      return next;
    });
  };

  const clearVisible = () => {
    setSelectedNodeIds((prev) => {
      const next = new Set(prev);
      for (const n of visibleNodes) next.delete(n.id);
      return next;
    });
  };

  const handleRunProbe = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanTarget = target.trim();
    if (!cleanTarget) {
      setError('请输入目标落地 IP、域名或 host:port（如 1.1.1.1:443）');
      return;
    }
    if (plannedProbes.length === 0) {
      setError('请至少勾选一台在线节点');
      return;
    }

    const parsedDefaultPort = defaultPort.trim() ? Number(defaultPort.trim()) : 443;
    if (
      !Number.isInteger(parsedDefaultPort) ||
      parsedDefaultPort < 1 ||
      parsedDefaultPort > 65535
    ) {
      setError('默认端口必须在 1–65535 之间');
      return;
    }

    setProbing(true);
    try {
      const res = await api.lookingGlassProbe({
        target: cleanTarget,
        default_port: parsedDefaultPort,
        protocol,
        probes: plannedProbes,
      });
      setResponse(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '探测请求失败';
      setError(msg);
      onNotify('err', msg);
    } finally {
      setProbing(false);
    }
  };

  const handleBuildRule = (item: LookingGlassResultItem, normalizedTarget: string) => {
    const parsed = parseHostPort(normalizedTarget);
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const entryNodes = nodes.filter((n) => n.role === 'entry');
    const exitNodes = nodes.filter((n) => n.role === 'exit');
    const relayNodes = nodes.filter(
      (n) => n.role === 'relay' || n.role === 'overseas_direct',
    );
    const firstPairedEntry = entryNodes.find(
      (n) => getPairedExitIdsForEntry(nodeMap, n.id).size > 0,
    );
    const hasIxPair = entryNodes.length > 0 && exitNodes.length > 0;

    const shortHost = parsed.host.replace(/[^a-zA-Z0-9.-]/g, '').slice(0, 20) || 'target';
    const suggestedName = `${item.node_name}-${shortHost}-${parsed.port}`;
    const bindIp = item.outbound_bind_ipv4 ?? '';

    const prefill: RulePrefill = {
      name: suggestedName,
      protocol: response?.protocol ?? protocol,
      targets: [{ host: parsed.host, port: parsed.port, enabled: true }],
    };

    if (item.node_role === 'exit') {
      const pairedEntries = getPairedEntryIdsForExit(nodeMap, item.node_id);
      prefill.mode = 'ix_chain';
      prefill.entry_node_id =
        entryNodes.find((n) => n.id !== item.node_id && pairedEntries.has(n.id))?.id ??
        entryNodes.find((n) => n.id !== item.node_id)?.id ??
        0;
      prefill.exit_node_id = item.node_id;
      prefill.exit_outbound_ip = bindIp;
      prefill.rule_group = 'dedicated_only';
    } else if (item.node_role === 'egress' || item.node_role === 'landing') {
      prefill.use_egress_hop = true;
      prefill.egress_node_id = item.node_id;
      prefill.egress_outbound_ip = bindIp;
      prefill.mode = hasIxPair ? 'ix_chain' : 'direct';
      const chosenEntryId = hasIxPair
        ? (firstPairedEntry?.id ?? entryNodes[0]?.id ?? 0)
        : (relayNodes.find((n) => n.id !== item.node_id)?.id ?? 0);
      prefill.entry_node_id = chosenEntryId;
      if (hasIxPair) {
        const pairedExits = getPairedExitIdsForEntry(nodeMap, chosenEntryId);
        prefill.exit_node_id =
          exitNodes.find(
            (n) => n.id !== item.node_id && n.id !== chosenEntryId && pairedExits.has(n.id),
          )?.id ?? 0;
      }
      prefill.rule_group = 'with_landing';
      const itemCountry = normalizeCountryCode(item.node_country || item.node_region);
      if (itemCountry) prefill.target_country = itemCountry;
    } else if (item.node_role === 'relay' || item.node_role === 'overseas_direct') {
      prefill.mode = 'direct';
      prefill.entry_node_id = item.node_id;
      prefill.entry_outbound_ip = bindIp;
      prefill.rule_group = 'dedicated_only';
    } else {
      prefill.mode = exitNodes.length > 0 ? 'ix_chain' : 'direct';
      prefill.entry_node_id = item.node_id;
      prefill.entry_outbound_ip = bindIp;
      if (exitNodes.length > 0) {
        const pairedExits = getPairedExitIdsForEntry(nodeMap, item.node_id);
        prefill.exit_node_id =
          exitNodes.find((n) => n.id !== item.node_id && pairedExits.has(n.id))?.id ?? 0;
      }
      prefill.rule_group = 'dedicated_only';
    }

    onCreateRuleFromProbe(prefill);
  };

  const maxLatencyMs = useMemo(() => {
    if (!response) return 100;
    const vals = response.results
      .filter((r) => r.ok && r.latency_ms !== null)
      .map((r) => r.latency_ms as number);
    return vals.length > 0 ? Math.max(...vals, 10) : 100;
  }, [response]);

  const bestIndex = useMemo(() => {
    if (!response) return -1;
    return response.results.findIndex((r) => r.ok && r.latency_ms !== null);
  }, [response]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            Looking Glass 选路比测
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            建规则前跨多台在线节点与多网卡源 IPv4 并发实测 TCP 握手延迟及 UDP DF Path MTU，一键择优生成转发规则
          </p>
        </div>
      </div>

      {nodes.length === 0 ? (
        <EmptyState
          icon={<Server className="h-5 w-5" strokeWidth={1.75} />}
          title="尚未添加任何节点"
          description="请先前往节点管理接入至少一台在线转发节点，即可使用 Looking Glass 实时选路比测。"
          action={
            <button type="button" className="rd-btn-primary" onClick={onCreateNode}>
              前往添加节点
            </button>
          }
        />
      ) : (
        <>
          <form onSubmit={handleRunProbe} className="rd-surface p-4 sm:p-5 space-y-4">
            {error && (
              <div
                style={{
                  backgroundColor: 'var(--err-soft)',
                  color: 'var(--err-soft-fg)',
                  borderColor: 'var(--err)',
                }}
                className="rounded-[var(--r-sm)] border px-3.5 py-2 text-[13px]"
              >
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
              <div className="md:col-span-6">
                <label
                  htmlFor="lg-target-input"
                  className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1"
                >
                  目标落地地址（IP / 域名 / host:port / [IPv6]:port）
                </label>
                <input
                  id="lg-target-input"
                  className="rd-input font-mono"
                  placeholder="例如 1.1.1.1:443、hk.landing.example.com 或 [2606:4700:4700::1111]:443"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                />
              </div>

              <div className="md:col-span-2">
                <label
                  htmlFor="lg-default-port"
                  className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1"
                >
                  未带端口时默认端口
                </label>
                <input
                  id="lg-default-port"
                  type="number"
                  min={1}
                  max={65535}
                  className="rd-input font-mono"
                  placeholder="443"
                  value={defaultPort}
                  onChange={(e) => setDefaultPort(e.target.value)}
                />
              </div>

              <div className="md:col-span-2">
                <label
                  htmlFor="lg-protocol-select"
                  className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1"
                >
                  探测协议
                </label>
                <select
                  id="lg-protocol-select"
                  className="rd-input"
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value as Protocol)}
                >
                  <option value="tcp">TCP 握手测速</option>
                  <option value="udp">UDP DF + MTU</option>
                  <option value="tcp_udp">TCP + UDP 双测</option>
                </select>
              </div>

              <div className="md:col-span-2 flex items-end">
                <button
                  type="submit"
                  disabled={probing || onlineNodes.length === 0 || plannedProbes.length === 0}
                  className="rd-btn-primary w-full h-[36px]"
                >
                  {probing ? (
                    <>
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                      探测中…
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" strokeWidth={2} />
                      开始比测 ({plannedProbes.length})
                    </>
                  )}
                </button>
              </div>
            </div>

            <div
              style={{ borderColor: 'var(--border)' }}
              className="border-t pt-3.5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { key: 'all', label: `全部在线 (${onlineNodes.length})` },
                      {
                        key: 'exit',
                        label: `IX 出口 (${onlineNodes.filter((n) => n.role === 'exit').length})`,
                      },
                      {
                        key: 'egress',
                        label: `出口 (${onlineNodes.filter((n) => n.role === 'egress').length})`,
                      },
                      {
                        key: 'landing',
                        label: `落地 (${onlineNodes.filter((n) => n.role === 'landing').length})`,
                      },
                      {
                        key: 'relay',
                        label: `通用 (${onlineNodes.filter((n) => n.role === 'relay').length})`,
                      },
                      {
                        key: 'overseas_direct',
                        label: `海外直连机 (${onlineNodes.filter((n) => n.role === 'overseas_direct').length})`,
                      },
                      {
                        key: 'entry',
                        label: `前置入口 (${onlineNodes.filter((n) => n.role === 'entry').length})`,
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
                          backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface-solid)',
                          borderColor: active ? 'var(--accent)' : 'var(--border)',
                          color: active ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                        }}
                        className="rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer"
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[12px]">
                  <label className="inline-flex items-center gap-1.5 text-[var(--text-primary)] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={expandMultiNic}
                      onChange={(e) => setExpandMultiNic(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    <span>同时展开多网卡源 IPv4 比测</span>
                  </label>
                  <button
                    type="button"
                    onClick={selectAllVisible}
                    className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <CheckSquare className="h-3.5 w-3.5" strokeWidth={1.75} />
                    全选当前
                  </button>
                  <button
                    type="button"
                    onClick={clearVisible}
                    className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Square className="h-3.5 w-3.5" strokeWidth={1.75} />
                    清空当前
                  </button>
                </div>
              </div>

              {onlineNodes.length === 0 ? (
                <div className="rounded-[var(--r-sm)] bg-[var(--bg-muted)] px-3.5 py-3 text-[12.5px] text-[var(--text-muted)]">
                  当前没有在线节点，请确认节点服务已启动并与面板保持连接。
                </div>
              ) : visibleNodes.length === 0 ? (
                <div className="rounded-[var(--r-sm)] bg-[var(--bg-muted)] px-3.5 py-3 text-[12.5px] text-[var(--text-muted)]">
                  当前角色筛选下暂无在线节点。
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {visibleNodes.map((n) => {
                    const checked = selectedNodeIds.has(n.id);
                    return (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => toggleNode(n.id)}
                        style={{
                          backgroundColor: checked
                            ? 'var(--accent-soft)'
                            : 'var(--bg-surface-solid)',
                          borderColor: checked ? 'var(--accent)' : 'var(--border)',
                        }}
                        className="flex items-center justify-between gap-2 rounded-[var(--r-sm)] border px-3 py-2 text-left transition-colors cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              readOnly
                              checked={checked}
                              className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)] pointer-events-none"
                            />
                            <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                              {n.name}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1 pl-5">
                            <Badge tone={roleBadgeTone(n.role)}>{roleLabel(n.role)}</Badge>
                            {resolveNodeCountry(n) && (
                              <Badge tone="neutral">
                                <CountryLabel code={resolveNodeCountry(n)} />
                              </Badge>
                            )}
                            {n.region && <Badge tone="neutral">{n.region}</Badge>}
                            {n.line_tag && <Badge tone="neutral">{n.line_tag}</Badge>}
                            {n.interfaces.length > 0 && (
                              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                {n.interfaces.length} IP
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </form>

          {response ? (
            <div className="rd-surface overflow-x-auto">
              <div
                style={{ borderColor: 'var(--border)' }}
                className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                    探测结果
                  </span>
                  <Badge tone="accent" className="font-mono">
                    {response.target}
                  </Badge>
                  <Badge tone="neutral">{protocolLabel(response.protocol)}</Badge>
                </div>
                <div className="font-mono text-[12px] tabular text-[var(--text-secondary)]">
                  可达 {response.results.filter((r) => r.ok).length} / {response.results.length} 项
                </div>
              </div>

              <table className="w-full border-collapse text-left">
                <thead>
                  <tr
                    style={{ borderColor: 'var(--border)' }}
                    className="border-b text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    <th className="px-4 py-2.5 whitespace-nowrap">排序</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">发起节点</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">出站源 IP / 网卡</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">状态</th>
                    <th className="px-4 py-2.5 whitespace-nowrap min-w-[180px]">往返耗时 (RTT)</th>
                    <th className="px-4 py-2.5">探测反馈详情</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">快速编排</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)] text-[13px]">
                  {response.results.map((item, idx) => {
                    const isBest = idx === bestIndex;
                    const lat = item.latency_ms;
                    const latColor =
                      lat === null
                        ? 'var(--text-secondary)'
                        : lat <= 50
                          ? 'var(--ok)'
                          : lat <= 150
                            ? 'var(--warn)'
                            : 'var(--err)';
                    const latTextColor =
                      lat === null
                        ? 'var(--text-secondary)'
                        : lat <= 50
                          ? 'var(--ok)'
                          : lat <= 150
                            ? 'var(--warn-soft-fg)'
                            : 'var(--err)';
                    const barPct =
                      lat !== null
                        ? Math.max(6, Math.min(100, Math.round((lat / maxLatencyMs) * 100)))
                        : 0;

                    return (
                      <tr
                        key={`${item.node_id}-${item.outbound_bind_ipv4 ?? 'default'}-${idx}`}
                        className="hover:bg-[var(--bg-muted)]/60"
                      >
                        <td className="px-4 py-3 align-middle whitespace-nowrap font-mono text-[12px]">
                          {isBest ? (
                            <Badge tone="ok">#1 最优路由</Badge>
                          ) : (
                            <span className="text-[var(--text-muted)]">#{idx + 1}</span>
                          )}
                        </td>

                        <td className="px-4 py-3 align-middle whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-[var(--text-primary)]">
                              {item.node_name}
                            </span>
                            <Badge tone={roleBadgeTone(item.node_role)}>
                              {roleLabel(item.node_role)}
                            </Badge>
                            {item.node_country && (
                              <Badge tone="neutral">
                                <CountryLabel code={item.node_country} />
                              </Badge>
                            )}
                            {item.node_region && (
                              <span className="text-[11.5px] text-[var(--text-muted)]">
                                {item.node_region}
                                {item.node_line_tag ? ` · ${item.node_line_tag}` : ''}
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3 align-middle whitespace-nowrap font-mono text-[12px]">
                          {item.outbound_bind_ipv4 ? (
                            <span
                              style={{
                                backgroundColor: 'var(--bg-muted)',
                                borderColor: 'var(--border)',
                              }}
                              className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] border px-2 py-0.5"
                            >
                              {item.interface_name && (
                                <span className="text-[var(--text-muted)]">
                                  {item.interface_name}
                                </span>
                              )}
                              <span className="text-[var(--text-primary)]">
                                {item.outbound_bind_ipv4}
                              </span>
                            </span>
                          ) : (
                            <span className="text-[var(--text-secondary)]">系统默认路由</span>
                          )}
                        </td>

                        <td className="px-4 py-3 align-middle whitespace-nowrap">
                          {item.ok ? (
                            <Badge tone="ok">可达</Badge>
                          ) : (
                            <Badge tone="err">失败</Badge>
                          )}
                        </td>

                        <td className="px-4 py-3 align-middle whitespace-nowrap font-mono text-[12px] tabular">
                          {item.ok && lat !== null ? (
                            <div className="space-y-1">
                              <div style={{ color: latTextColor }} className="font-semibold">
                                {lat} ms
                              </div>
                              <div className="h-1.5 w-32 overflow-hidden rounded-[var(--r-xs)] bg-[var(--bg-muted)]">
                                <div
                                  className="h-full rounded-[var(--r-xs)] transition-all"
                                  style={{
                                    width: `${barPct}%`,
                                    backgroundColor: latColor,
                                  }}
                                />
                              </div>
                            </div>
                          ) : item.ok ? (
                            <span style={{ color: 'var(--ok)' }}>投递正常 (免握回包)</span>
                          ) : (
                            <span className="text-[var(--text-muted)]">—</span>
                          )}
                        </td>

                        <td className="px-4 py-3 align-middle font-mono text-[12px]">
                          {item.ok ? (
                            <span className="text-[var(--text-secondary)]">
                              {item.detail || '探测通过'}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--err)' }}>
                              {item.error || '连接超时或不可达'}
                            </span>
                          )}
                        </td>

                        <td className="px-4 py-3 align-middle text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => handleBuildRule(item, response.target)}
                            className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent-text)] transition-colors cursor-pointer"
                          >
                            <span>以此建规则</span>
                            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              icon={<Compass className="h-5 w-5" strokeWidth={1.75} />}
              title="准备就绪，输入目标地址开始全节点比测"
              description="支持一键测试所有 IX 出口、独立出口及多网卡源 IPv4 到目标落地机的真实延迟与 UDP Path MTU，测完直接带参数新建规则。"
            />
          )}
        </>
      )}
    </div>
  );
}
