import React, { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import type {
  CreateRulePayload,
  ForwardRule,
  LoadBalanceStrategy,
  NodeView,
  Protocol,
  ProxyProtocolVersion,
  RuleGroup,
  RuleMode,
  RulePrefill,
  RuleTarget,
} from '../api/types';
import { RULE_GROUP_OPTIONS } from '../utils/format';
import { Drawer } from './ui';

interface RuleDrawerProps {
  open: boolean;
  editing: ForwardRule | null;
  prefill?: RulePrefill | null;
  nodes: NodeView[];
  onClose: () => void;
  onSaved: (rule: ForwardRule) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

function OutboundIpPicker({
  label,
  hint,
  node,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  node: NodeView | undefined;
  value: string;
  onChange: (val: string) => void;
}) {
  const interfaces = node?.interfaces ?? [];
  return (
    <div>
      <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
        {label}
      </label>
      <input
        className="rd-input font-mono"
        placeholder="留空则使用系统默认路由"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {interfaces.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => onChange('')}
            style={{
              backgroundColor: value === '' ? 'var(--accent-soft)' : 'var(--bg-muted)',
              color: value === '' ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
              borderColor: value === '' ? 'var(--accent)' : 'var(--border)',
            }}
            className="rounded-[2px] border px-2 py-0.5 text-[11.5px] cursor-pointer"
          >
            默认路由
          </button>
          {interfaces.map((iface) => {
            const active = value.trim() === iface.ipv4;
            return (
              <button
                key={`${iface.name}-${iface.ipv4}`}
                type="button"
                onClick={() => onChange(iface.ipv4)}
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-muted)',
                  color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  borderColor: active ? 'var(--accent)' : 'var(--border)',
                }}
                className="rounded-[2px] border px-2 py-0.5 text-[11.5px] font-mono cursor-pointer"
              >
                {iface.name}: {iface.ipv4}
              </button>
            );
          })}
        </div>
      )}
      <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">{hint}</p>
    </div>
  );
}

export function RuleDrawer({
  open,
  editing,
  prefill = null,
  nodes,
  onClose,
  onSaved,
  onNotify,
}: RuleDrawerProps) {
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [mode, setMode] = useState<RuleMode>('ix_chain');
  const [protocol, setProtocol] = useState<Protocol>('tcp');
  const [entryNodeId, setEntryNodeId] = useState<number>(0);
  const [listenPort, setListenPort] = useState('');
  const [entryOutboundIp, setEntryOutboundIp] = useState('');
  const [exitNodeId, setExitNodeId] = useState<number>(0);
  const [ixPort, setIxPort] = useState('');
  const [exitOutboundIp, setExitOutboundIp] = useState('');
  const [ixProxyProtocol, setIxProxyProtocol] = useState(false);
  const [useEgressHop, setUseEgressHop] = useState(false);
  const [egressNodeId, setEgressNodeId] = useState<number>(0);
  const [egressPort, setEgressPort] = useState('');
  const [egressOutboundIp, setEgressOutboundIp] = useState('');
  const [egressProxyProtocol, setEgressProxyProtocol] = useState(false);
  const [targets, setTargets] = useState<RuleTarget[]>([
    { host: '', port: 443, enabled: true },
  ]);
  const [lbStrategy, setLbStrategy] = useState<LoadBalanceStrategy>('failover');
  const [ppSend, setPpSend] = useState<ProxyProtocolVersion>('off');
  const [ruleGroup, setRuleGroup] = useState<RuleGroup>('other');
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const latestNodes = nodesRef.current;
    const entryNodes = latestNodes.filter((n) => n.role === 'entry');
    const exitNodes = latestNodes.filter((n) => n.role === 'exit');
    const relayNodes = latestNodes.filter((n) => n.role === 'relay');
    const egressNodes = latestNodes.filter((n) => n.role === 'egress');
    setError(null);
    if (editing) {
      setName(editing.name);
      setEnabled(editing.enabled);
      setMode(editing.mode);
      setProtocol(editing.protocol);
      setEntryNodeId(editing.entry_node_id);
      setListenPort(String(editing.listen_port));
      setEntryOutboundIp(editing.entry_outbound_ip ?? '');
      setExitNodeId(editing.exit_node_id ?? (exitNodes[0]?.id || 0));
      setIxPort(editing.ix_port ? String(editing.ix_port) : '');
      setExitOutboundIp(editing.exit_outbound_ip ?? '');
      setIxProxyProtocol(editing.ix_proxy_protocol);
      setUseEgressHop(Boolean(editing.egress_node_id));
      setEgressNodeId(editing.egress_node_id ?? (egressNodes[0]?.id || 0));
      setEgressPort(editing.egress_port ? String(editing.egress_port) : '');
      setEgressOutboundIp(editing.egress_outbound_ip ?? '');
      setEgressProxyProtocol(Boolean(editing.egress_proxy_protocol));
      setTargets(
        editing.targets.length > 0
          ? editing.targets
          : [{ host: '', port: 443, enabled: true }],
      );
      setLbStrategy(editing.load_balance_strategy);
      setPpSend(editing.proxy_protocol_send);
      setRuleGroup(editing.rule_group || 'other');
      setRemark(editing.remark);
    } else {
      const canIx = entryNodes.length > 0 && exitNodes.length > 0;
      const defaultMode: RuleMode = prefill?.mode ?? (canIx ? 'ix_chain' : 'direct');
      const defaultEntry =
        prefill?.entry_node_id ??
        (defaultMode === 'ix_chain'
          ? (entryNodes[0]?.id ?? 0)
          : (relayNodes[0]?.id ?? 0));
      const defaultExit =
        prefill?.exit_node_id ??
        (exitNodes.find((n) => n.id !== defaultEntry)?.id ?? 0);
      const defaultEgress =
        prefill?.egress_node_id ??
        (egressNodes.find((n) => n.id !== defaultEntry && n.id !== defaultExit)?.id ?? 0);
      setName(prefill?.name ?? '');
      setEnabled(true);
      setMode(defaultMode);
      setProtocol(prefill?.protocol ?? 'tcp');
      setEntryNodeId(defaultEntry);
      setListenPort('');
      setEntryOutboundIp(prefill?.entry_outbound_ip ?? '');
      setExitNodeId(defaultExit);
      setIxPort('');
      setExitOutboundIp(prefill?.exit_outbound_ip ?? '');
      setIxProxyProtocol(false);
      setUseEgressHop(Boolean(prefill?.use_egress_hop));
      setEgressNodeId(defaultEgress);
      setEgressPort('');
      setEgressOutboundIp(prefill?.egress_outbound_ip ?? '');
      setEgressProxyProtocol(false);
      setTargets(
        prefill?.targets && prefill.targets.length > 0
          ? prefill.targets
          : [{ host: '', port: 443, enabled: true }],
      );
      setLbStrategy('failover');
      setPpSend('off');
      setRuleGroup(
        prefill?.rule_group ??
          (prefill?.use_egress_hop ? 'with_landing' : 'dedicated_only'),
      );
      setRemark('');
    }
  }, [open, editing, prefill]);

  const entryRoleForMode = mode === 'ix_chain' ? 'entry' : 'relay';
  const entryOptions = nodes.filter(
    (n) =>
      n.role === entryRoleForMode ||
      (editing !== null && editing.mode === mode && n.id === editing.entry_node_id),
  );
  const exitOptions = nodes.filter(
    (n) =>
      n.id !== entryNodeId &&
      (n.role === 'exit' ||
        (editing !== null && editing.mode === 'ix_chain' && n.id === editing.exit_node_id)),
  );
  const egressOptions = nodes.filter(
    (n) =>
      n.id !== entryNodeId &&
      (mode !== 'ix_chain' || n.id !== exitNodeId) &&
      (n.role === 'egress' ||
        (editing !== null && n.id === editing.egress_node_id)),
  );

  const handleModeChange = (nextMode: RuleMode) => {
    setMode(nextMode);
    const nextEntryRole = nextMode === 'ix_chain' ? 'entry' : 'relay';
    const nextEntryOptions = nodes.filter(
      (n) =>
        n.role === nextEntryRole ||
        (editing !== null && editing.mode === nextMode && n.id === editing.entry_node_id),
    );
    const entryStillValid = nextEntryOptions.some((n) => n.id === entryNodeId);
    const effectiveEntryId = entryStillValid
      ? entryNodeId
      : (nextEntryOptions[0]?.id ?? 0);
    if (!entryStillValid) {
      setEntryNodeId(effectiveEntryId);
      setEntryOutboundIp('');
    }

    if (nextMode === 'ix_chain') {
      const nextExitOptions = nodes.filter(
        (n) =>
          n.id !== effectiveEntryId &&
          (n.role === 'exit' ||
            (editing !== null && editing.mode === 'ix_chain' && n.id === editing.exit_node_id)),
      );
      if (!nextExitOptions.some((n) => n.id === exitNodeId)) {
        setExitNodeId(nextExitOptions[0]?.id ?? 0);
        setExitOutboundIp('');
      }
    } else {
      setExitOutboundIp('');
    }
  };

  const entryNode = nodes.find((n) => n.id === entryNodeId);
  const exitNode = nodes.find((n) => n.id === exitNodeId);
  const egressNode = nodes.find((n) => n.id === egressNodeId);

  const handleToggleEgressHop = (checked: boolean) => {
    setUseEgressHop(checked);
    if (checked) {
      if (!egressOptions.some((n) => n.id === egressNodeId)) {
        setEgressNodeId(egressOptions[0]?.id ?? 0);
      }
      if (!editing && targets.length === 1 && !targets[0].host.trim()) {
        setTargets([{ host: '127.0.0.1', port: 62525, enabled: true }]);
      }
      if (!editing && ruleGroup === 'dedicated_only') {
        setRuleGroup('with_landing');
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError('请填写规则名称');
      return;
    }
    if (!entryNodeId) {
      setError('请选择入口节点');
      return;
    }
    if (mode === 'ix_chain' && !exitNodeId) {
      setError('IX 专线模式必须选择 IX 出口节点');
      return;
    }
    if (useEgressHop && !egressNodeId) {
      setError('启用追加出口跳时必须选择一台「出口」节点');
      return;
    }

    const parsedListenPort = listenPort.trim() ? Number(listenPort.trim()) : null;
    if (
      parsedListenPort !== null &&
      (!Number.isInteger(parsedListenPort) || parsedListenPort < 1 || parsedListenPort > 65535)
    ) {
      setError('入口监听端口必须为 1–65535 的整数');
      return;
    }

    const parsedIxPort = ixPort.trim() ? Number(ixPort.trim()) : null;
    if (
      mode === 'ix_chain' &&
      parsedIxPort !== null &&
      (!Number.isInteger(parsedIxPort) || parsedIxPort < 1 || parsedIxPort > 65535)
    ) {
      setError('IX 中继端口必须为 1–65535 的整数');
      return;
    }

    const parsedEgressPort = egressPort.trim() ? Number(egressPort.trim()) : null;
    if (
      useEgressHop &&
      parsedEgressPort !== null &&
      (!Number.isInteger(parsedEgressPort) || parsedEgressPort < 1 || parsedEgressPort > 65535)
    ) {
      setError('出口节点中继端口必须为 1–65535 的整数');
      return;
    }

    const cleanTargets = targets.map((t) => ({
      host: t.host.trim(),
      port: Number(t.port),
      enabled: t.enabled,
    }));
    if (cleanTargets.some((t) => !t.host || !Number.isInteger(t.port) || t.port < 1 || t.port > 65535)) {
      setError('请检查目标主机与端口是否填写完整（端口 1–65535）');
      return;
    }
    if (!cleanTargets.some((t) => t.enabled)) {
      setError('至少需要启用一个目标');
      return;
    }

    const payload: CreateRulePayload = {
      name: name.trim(),
      enabled,
      mode,
      protocol,
      entry_node_id: entryNodeId,
      listen_port: parsedListenPort,
      entry_outbound_ip: entryOutboundIp.trim() || null,
      exit_node_id: mode === 'ix_chain' ? exitNodeId : null,
      ix_port: mode === 'ix_chain' ? parsedIxPort : null,
      exit_outbound_ip: mode === 'ix_chain' ? exitOutboundIp.trim() || null : null,
      egress_node_id: useEgressHop ? egressNodeId : null,
      egress_port: useEgressHop ? parsedEgressPort : null,
      egress_outbound_ip: useEgressHop ? egressOutboundIp.trim() || null : null,
      egress_proxy_protocol:
        useEgressHop && protocol !== 'udp' ? egressProxyProtocol : false,
      targets: cleanTargets,
      load_balance_strategy: lbStrategy,
      proxy_protocol_send: protocol === 'udp' ? 'off' : ppSend,
      ix_proxy_protocol: mode === 'ix_chain' && protocol !== 'udp' ? ixProxyProtocol : false,
      rule_group: ruleGroup,
      remark: remark.trim(),
    };

    setSaving(true);
    try {
      const saved = editing
        ? await api.updateRule(editing.id, payload)
        : await api.createRule(payload);
      onSaved(saved);
      onNotify('ok', editing ? '转发规则已更新并推送到节点' : '转发规则已创建并下发');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={editing ? `编辑规则 · ${editing.name}` : '新建转发规则'}
      subtitle="支持入口前置 → IX 出口双跳联动与按规则指定出站源 IP"
      footer={
        <>
          <button type="button" className="rd-btn-secondary" onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            form="rule-form"
            className="rd-btn-primary"
            disabled={saving}
          >
            {saving ? '下发中...' : editing ? '保存并同步节点' : '创建并下发'}
          </button>
        </>
      }
    >
      <form id="rule-form" onSubmit={handleSubmit} className="space-y-5">
        {error && (
          <div
            style={{
              backgroundColor: 'var(--err-soft)',
              color: 'var(--err-soft-fg)',
              borderColor: 'var(--err)',
            }}
            className="rounded-[3px] border px-3 py-2 text-[13px]"
          >
            {error}
          </div>
        )}

        <div>
          <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
            转发拓扑
          </label>
          <div className="grid grid-cols-2 gap-2.5">
            {(
              [
                {
                  val: 'ix_chain',
                  title: 'IX 专线双跳',
                  desc: '前置入口经内网专线到 IX 节点，由 IX 出站到目标',
                },
                {
                  val: 'direct',
                  title: '单跳直连',
                  desc: '入口节点直接转发到最终目标地址',
                },
              ] as const
            ).map((opt) => {
              const active = mode === opt.val;
              return (
                <button
                  key={opt.val}
                  type="button"
                  onClick={() => handleModeChange(opt.val)}
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
                    color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  }}
                  className="rounded-[3px] border px-3 py-2 text-left transition-colors cursor-pointer"
                >
                  <div className="text-[13px] font-medium">{opt.title}</div>
                  <div className="mt-0.5 text-[11.5px] opacity-85">{opt.desc}</div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              规则名称
            </label>
            <input
              className="rd-input"
              placeholder="例如 HKIX-SG-Landing"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              传输协议
            </label>
            <select
              className="rd-input"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value as Protocol)}
            >
              <option value="tcp">TCP</option>
              <option value="udp">UDP</option>
              <option value="tcp_udp">TCP + UDP</option>
            </select>
          </div>
        </div>

        {/* Entry Hop */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="space-y-3.5 rounded-[4px] border p-4"
        >
          <div className="text-[13px] font-semibold text-[var(--text-primary)]">
            {mode === 'ix_chain' ? '入口段（前置节点）' : '入口段（通用节点）'}
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                入口节点
              </label>
              <select
                className="rd-input"
                value={entryNodeId}
                onChange={(e) => setEntryNodeId(Number(e.target.value))}
              >
                {entryOptions.length === 0 ? (
                  <option value={0}>
                    {mode === 'ix_chain' ? '暂无「前置入口」节点' : '暂无「通用节点」'}
                  </option>
                ) : (
                  <>
                    {!entryNodeId && <option value={0}>请选择入口节点</option>}
                    {entryOptions.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name} ({n.online ? '在线' : '离线'}
                        {n.public_ip ? ` · ${n.public_ip}` : ''})
                      </option>
                    ))}
                  </>
                )}
              </select>
            </div>
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                入口端口
              </label>
              <input
                className="rd-input font-mono"
                placeholder="自动分配"
                value={listenPort}
                onChange={(e) => setListenPort(e.target.value)}
              />
            </div>
          </div>

          <OutboundIpPicker
            label="入口出站绑定 IP（可选）"
            hint={
              mode === 'ix_chain'
                ? '前置机有多网卡时，可指定拨号 IX 专线使用的源 IPv4；需在宿主机配置对应路由表。'
                : '单跳模式下从指定网卡 IP 发起目标连接。'
            }
            node={entryNode}
            value={entryOutboundIp}
            onChange={setEntryOutboundIp}
          />
        </div>

        {/* IX Exit Hop */}
        {mode === 'ix_chain' && (
          <div
            style={{ borderColor: 'var(--border)' }}
            className="space-y-3.5 rounded-[4px] border p-4"
          >
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                出口段（IX / IXP 节点）
              </span>
              {exitNode && (
                <span className="text-[12px] font-mono text-[var(--text-secondary)]">
                  内网跳地址: {exitNode.private_ip || exitNode.public_ip || '未配置'}
                </span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  IX 出口节点
                </label>
                <select
                  className="rd-input"
                  value={exitNodeId}
                  onChange={(e) => setExitNodeId(Number(e.target.value))}
                >
                  <option value={0}>
                    {exitOptions.length === 0 ? '暂无「IX 出口」节点' : '请选择出口节点'}
                  </option>
                  {exitOptions.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.private_ip || n.public_ip || '无地址'} ·{' '}
                      {n.online ? '在线' : '离线'})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  IX 中继端口
                </label>
                <input
                  className="rd-input font-mono"
                  placeholder="自动分配"
                  value={ixPort}
                  onChange={(e) => setIxPort(e.target.value)}
                />
              </div>
            </div>

            <OutboundIpPicker
              label="IX 出口绑定源 IP（每条规则独立选择）"
              hint="选择该规则在 IX 节点上走哪个网卡/公网 IPv4 出站，适合多线 BGP / IXP 分流。"
              node={exitNode}
              value={exitOutboundIp}
              onChange={setExitOutboundIp}
            />

            {protocol !== 'udp' && (
              <label className="flex items-start gap-2.5 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ixProxyProtocol}
                  onChange={(e) => setIxProxyProtocol(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                />
                <span>
                  <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                    前置 → IX 内网自动启用 PROXY protocol v2
                  </span>
                  <span className="block text-[11.5px] text-[var(--text-muted)]">
                    仅当最终落地端需要获取用户真实 IP 且入口出站 IP 固定时开启（IX 节点将校验信任源 IP；NAT 入口机请保持关闭）。
                  </span>
                </span>
              </label>
            )}
          </div>
        )}

        {/* Optional Extra Egress Hop */}
        <div
          style={{ borderColor: useEgressHop ? 'var(--ok)' : 'var(--border)' }}
          className="space-y-3.5 rounded-[4px] border p-4 transition-colors"
        >
          <label className="flex items-start justify-between gap-3 cursor-pointer">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                追加出口跳（套「出口」落地节点 · 可选）
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {mode === 'ix_chain'
                  ? '开启后组成「前置入口 → IX 出口 → 出口节点 → 最终目标」三跳链路'
                  : '开启后组成「通用节点 → 出口节点 → 最终目标」双跳链路'}
              </div>
            </div>
            <input
              type="checkbox"
              checked={useEgressHop}
              onChange={(e) => handleToggleEgressHop(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
            />
          </label>

          {useEgressHop && (
            <div className="space-y-3.5 pt-1">
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                    出口节点（节点管理中类型为「出口」的机器）
                  </label>
                  <select
                    className="rd-input"
                    value={egressNodeId}
                    onChange={(e) => setEgressNodeId(Number(e.target.value))}
                  >
                    <option value={0}>
                      {egressOptions.length === 0
                        ? '暂无「出口」角色节点（请先在节点管理添加）'
                        : '请选择出口节点'}
                    </option>
                    {egressOptions.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name} ({n.public_ip || n.private_ip || '无地址'} ·{' '}
                        {n.online ? '在线' : '离线'})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                    出口中继端口
                  </label>
                  <input
                    className="rd-input font-mono"
                    placeholder="自动分配"
                    value={egressPort}
                    onChange={(e) => setEgressPort(e.target.value)}
                  />
                </div>
              </div>

              <OutboundIpPicker
                label="出口节点绑定源 IP（可选）"
                hint="出口节点向外访问最终落地目标时使用的源 IPv4；连本机 127.0.0.1 时会自动跳过绑定。"
                node={egressNode}
                value={egressOutboundIp}
                onChange={setEgressOutboundIp}
              />

              {protocol !== 'udp' && (
                <label className="flex items-start gap-2.5 pt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={egressProxyProtocol}
                    onChange={(e) => setEgressProxyProtocol(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                  />
                  <span>
                    <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                      {mode === 'ix_chain' ? 'IX 出口 → 出口节点' : '通用节点 → 出口节点'}{' '}
                      启用 PROXY protocol v2
                    </span>
                    <span className="block text-[11.5px] text-[var(--text-muted)]">
                      开启后向出口节点透传客户端源 IP（出口节点自动校验上一跳信任源 IP）。
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}
        </div>

        {/* Final Targets */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="space-y-3 rounded-[4px] border p-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-[var(--text-primary)]">
              最终落地目标
            </span>
            <button
              type="button"
              onClick={() =>
                setTargets((prev) => [...prev, { host: '', port: 443, enabled: true }])
              }
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              添加目标
            </button>
          </div>

          <div className="space-y-2">
            {targets.map((target, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={target.enabled}
                  onChange={(e) =>
                    setTargets((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, enabled: e.target.checked } : item,
                      ),
                    )
                  }
                  title="启用此目标"
                  className="h-4 w-4 accent-[var(--accent)]"
                />
                <input
                  className="rd-input font-mono min-w-0 flex-1"
                  placeholder="目标 IP 或域名"
                  value={target.host}
                  onChange={(e) =>
                    setTargets((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, host: e.target.value } : item,
                      ),
                    )
                  }
                />
                <input
                  type="number"
                  className="rd-input font-mono w-24 shrink-0"
                  placeholder="端口"
                  value={target.port || ''}
                  onChange={(e) =>
                    setTargets((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, port: Number(e.target.value) } : item,
                      ),
                    )
                  }
                />
                {targets.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      setTargets((prev) => prev.filter((_, i) => i !== idx))
                    }
                    aria-label="移除目标"
                    className="rounded-[3px] p-2 text-[var(--text-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--err)] cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                多目标调度策略
              </label>
              <select
                className="rd-input"
                value={lbStrategy}
                onChange={(e) => setLbStrategy(e.target.value as LoadBalanceStrategy)}
              >
                <option value="first">主目标（仅第一个）</option>
                <option value="failover">故障转移（自动熔断切换）</option>
                <option value="round_robin">轮询均衡</option>
              </select>
            </div>
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                向落地端发送 PROXY protocol
              </label>
              <select
                className="rd-input"
                value={protocol === 'udp' ? 'off' : ppSend}
                disabled={protocol === 'udp'}
                onChange={(e) => setPpSend(e.target.value as ProxyProtocolVersion)}
              >
                <option value="off">关闭</option>
                <option value="v1">v1 (文本头)</option>
                <option value="v2">v2 (二进制头)</option>
              </select>
            </div>
          </div>
        </div>

        <div>
          <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
            规则分组
          </label>
          <div className="flex flex-wrap gap-1.5">
            {RULE_GROUP_OPTIONS.map((opt) => {
              const active = ruleGroup === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setRuleGroup(opt.value)}
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
                    color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  }}
                  className="rounded-[3px] border px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer"
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="flex-1">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              备注
            </label>
            <input
              className="rd-input"
              placeholder="可选：用途说明"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 pt-5 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span className="text-[13px] font-medium text-[var(--text-primary)]">
              立即启用
            </span>
          </label>
        </div>
      </form>
    </Drawer>
  );
}
