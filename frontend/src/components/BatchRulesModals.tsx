import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, FileUp, Link2, RefreshCw, Upload, X, XCircle } from 'lucide-react';
import { api } from '../api/client';
import type {
  CreateRulePayload,
  ForwardRule,
  LoadBalanceStrategy,
  NodeView,
  Protocol,
  RuleDiagResponse,
  RuleGroup,
  RuleHopEndpoint,
  RuleHopStage,
  RuleMode,
  RuleTarget,
} from '../api/types';
import { RULE_GROUP_OPTIONS, roleLabel } from '../utils/format';
import { countryTextFlag, resolveNodeCountry } from '../utils/country';
import { getPairedExitIdsForEntry } from '../utils/ixPairs';
import { MAX_EXTRA_EGRESS_STAGES } from '../utils/ruleHops';
import { Badge, Drawer, OverlayPortal } from './ui';

interface ParsedBatchLine {
  lineNo: number;
  name: string;
  listenPort: number | null;
  targets: RuleTarget[];
  error?: string;
}

function parseSingleEndpoint(raw: string): { host: string; port: number } | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close <= 1 || !s.slice(close + 1).startsWith(':')) return null;
    const host = s.slice(1, close).trim();
    const port = Number(s.slice(close + 2).trim());
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const idx = s.lastIndexOf(':');
  if (idx <= 0 || s.slice(0, idx).includes(':')) return null;
  const host = s.slice(0, idx).trim();
  const port = Number(s.slice(idx + 1).trim());
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * Supports both Nyanpass 4-column syntax and ConduitDeck multi-target syntax:
 * 1) `规则名#监听端口#落地IP或域名#落地端口` (监听端口可留空或填 0 自动分配)
 * 2) `规则名#监听端口#目标1:端口,目标2:端口` (支持 IPv6 `[2001:db8::1]:443`)
 */
export function parseBatchRuleText(rawText: string): ParsedBatchLine[] {
  const out: ParsedBatchLine[] = [];
  const lines = rawText.split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//')) return;

    const lineNo = idx + 1;
    const parts = trimmed.split('#');
    if (parts.length < 3 || parts.length > 4) {
      out.push({
        lineNo,
        name: '',
        listenPort: null,
        targets: [],
        error: '格式应为「名称#监听端口#目标地址#目标端口」或「名称#监听端口#目标地址:端口」',
      });
      return;
    }

    const name = parts[0].trim();
    if (!name) {
      out.push({
        lineNo,
        name: '',
        listenPort: null,
        targets: [],
        error: '规则名称不能为空',
      });
      return;
    }

    const portRaw = parts[1].trim();
    let listenPort: number | null = null;
    if (portRaw !== '' && portRaw !== '0') {
      const p = Number(portRaw);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        out.push({
          lineNo,
          name,
          listenPort: null,
          targets: [],
          error: `监听端口不合法: '${portRaw}'`,
        });
        return;
      }
      listenPort = p;
    }

    if (parts.length === 4) {
      let host = parts[2].trim();
      if (host.startsWith('[') && host.endsWith(']')) {
        host = host.slice(1, -1).trim();
      }
      const tPort = Number(parts[3].trim());
      if (!host || /\s/.test(host) || !Number.isInteger(tPort) || tPort < 1 || tPort > 65535) {
        out.push({
          lineNo,
          name,
          listenPort,
          targets: [],
          error: '目标地址或目标端口不合法',
        });
        return;
      }
      out.push({
        lineNo,
        name,
        listenPort,
        targets: [{ host, port: tPort, enabled: true }],
      });
      return;
    }

    // 3-part format: name#listenPort#host1:port1,host2:port2
    const rawEndpoints = parts[2]
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (rawEndpoints.length === 0) {
      out.push({
        lineNo,
        name,
        listenPort,
        targets: [],
        error: '未填写任何目标地址',
      });
      return;
    }

    const parsedTargets: RuleTarget[] = [];
    for (const ep of rawEndpoints) {
      const parsed = parseSingleEndpoint(ep);
      if (!parsed) {
        out.push({
          lineNo,
          name,
          listenPort,
          targets: [],
          error: `目标地址格式不合法: '${ep}'（需 host:port 或 [IPv6]:port）`,
        });
        return;
      }
      parsedTargets.push({ host: parsed.host, port: parsed.port, enabled: true });
    }

    out.push({
      lineNo,
      name,
      listenPort,
      targets: parsedTargets,
    });
  });

  return out;
}

export function BatchImportDrawer({
  open,
  nodes,
  onClose,
  onCreated,
  onOpenIxPairs,
  onNotify,
}: {
  open: boolean;
  nodes: NodeView[];
  onClose: () => void;
  onCreated: () => void;
  onOpenIxPairs?: (focusNodeId?: number | null) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}) {
  const [tab, setTab] = useState<'text' | 'json'>('text');

  // Shared topology for text batch create
  const [mode, setMode] = useState<RuleMode>('ix_chain');
  const [skipIxExit, setSkipIxExit] = useState(false);
  const [protocol, setProtocol] = useState<Protocol>('tcp');
  const [entryNodeId, setEntryNodeId] = useState<number>(0);
  const [entryOutboundIp, setEntryOutboundIp] = useState('');
  const [exitNodeId, setExitNodeId] = useState<number>(0);
  const [exitOutboundIp, setExitOutboundIp] = useState('');
  const [useEgress, setUseEgress] = useState(false);
  const [egressNodeId, setEgressNodeId] = useState<number>(0);
  const [egressOutboundIp, setEgressOutboundIp] = useState('');
  const [lbStrategy, setLbStrategy] = useState<LoadBalanceStrategy>('failover');
  const [ruleGroup, setRuleGroup] = useState<RuleGroup>('dedicated_only');
  const [linesText, setLinesText] = useState('');

  // JSON import state
  const [jsonText, setJsonText] = useState('');
  const [reassignPortsOnImport, setReassignPortsOnImport] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const map = new Map(nodes.map((n) => [n.id, n]));
    const entryNodes = nodes.filter((n) => n.role === 'entry');
    const exitNodes = nodes.filter((n) => n.role === 'exit');
    const relayNodes = nodes.filter(
      (n) => n.role === 'relay' || n.role === 'overseas_direct',
    );
    const egressNodes = nodes.filter((n) => n.role === 'egress');
    const canIx = entryNodes.length > 0 && exitNodes.length > 0;
    const defMode: RuleMode = canIx ? 'ix_chain' : 'direct';
    const pairedFirstEntry = entryNodes.find(
      (n) => getPairedExitIdsForEntry(map, n.id).size > 0,
    );
    const defEntry = canIx
      ? (pairedFirstEntry?.id ?? entryNodes[0]?.id ?? 0)
      : (relayNodes[0]?.id ?? 0);
    const defPairedExits = getPairedExitIdsForEntry(map, defEntry);
    const defExit =
      exitNodes.find((n) => n.id !== defEntry && defPairedExits.has(n.id))?.id ?? 0;
    const defEgress =
      egressNodes.find((n) => n.id !== defEntry && n.id !== defExit)?.id ?? 0;
    setMode(defMode);
    setSkipIxExit(false);
    setEntryNodeId(defEntry);
    setExitNodeId(defExit);
    setEgressNodeId(defEgress);
    setEntryOutboundIp('');
    setExitOutboundIp('');
    setEgressOutboundIp('');
    setUseEgress(false);
  }, [open, nodes]);

  const entryOptions = useMemo(
    () =>
      nodes.filter((n) =>
        mode === 'ix_chain'
          ? n.role === 'entry'
          : n.role === 'relay' || n.role === 'overseas_direct',
      ),
    [nodes, mode],
  );
  const pairedExitIds = useMemo(
    () => getPairedExitIdsForEntry(nodeMap, entryNodeId),
    [nodeMap, entryNodeId],
  );
  const exitOptions = useMemo(
    () =>
      nodes.filter(
        (n) => n.role === 'exit' && n.id !== entryNodeId && pairedExitIds.has(n.id),
      ),
    [nodes, entryNodeId, pairedExitIds],
  );
  useEffect(() => {
    if (!open || mode !== 'ix_chain' || skipIxExit) return;
    if (exitNodeId > 0 && pairedExitIds.has(exitNodeId)) return;
    setExitNodeId(exitOptions[0]?.id ?? 0);
  }, [open, mode, skipIxExit, exitNodeId, pairedExitIds, exitOptions]);
  const egressOptions = useMemo(
    () =>
      nodes.filter(
        (n) =>
          n.role === 'egress' &&
          n.id !== entryNodeId &&
          (mode !== 'ix_chain' || n.id !== exitNodeId),
      ),
    [nodes, entryNodeId, exitNodeId, mode],
  );

  const parsedTextLines = useMemo(() => parseBatchRuleText(linesText), [linesText]);
  const textErrors = useMemo(
    () => parsedTextLines.filter((l) => Boolean(l.error)),
    [parsedTextLines],
  );

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setJsonText(content);
      setError(null);
    } catch {
      setError('读取 JSON 文件失败');
    } finally {
      e.target.value = '';
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (tab === 'text') {
      if (!entryNodeId) {
        setError('请选择入口节点');
        return;
      }
      const usesManagedIx = mode === 'ix_chain' && !skipIxExit;
      if (usesManagedIx && !exitNodeId) {
        setError('IX 专线模式必须选择已配对的 IX 出口节点（若对方直给 IP:端口请勾选「跳过 IX 出口」）');
        return;
      }
      if (usesManagedIx && !pairedExitIds.has(exitNodeId)) {
        setError('所选 IX 出口尚未与当前前置入口配对，请先在「节点管理 → IX 配对管理」中配置配对');
        return;
      }
      if (useEgress && !egressNodeId) {
        setError('启用追加出口跳时必须选择出口节点');
        return;
      }
      if (parsedTextLines.length === 0) {
        setError('请至少输入一行规则');
        return;
      }
      if (textErrors.length > 0) {
        setError(`第 ${textErrors[0].lineNo} 行格式有误：${textErrors[0].error}`);
        return;
      }

      const payloads: CreateRulePayload[] = parsedTextLines.map((item) => ({
        name: item.name,
        enabled: true,
        mode: usesManagedIx ? 'ix_chain' : 'direct',
        protocol,
        entry_node_id: entryNodeId,
        listen_port: item.listenPort,
        entry_outbound_ip: entryOutboundIp.trim() || null,
        exit_node_id: usesManagedIx ? exitNodeId : null,
        ix_port: null,
        exit_outbound_ip: usesManagedIx ? exitOutboundIp.trim() || null : null,
        egress_node_id: useEgress ? egressNodeId : null,
        egress_port: null,
        egress_outbound_ip: useEgress ? egressOutboundIp.trim() || null : null,
        egress_proxy_protocol: false,
        targets: item.targets,
        load_balance_strategy: lbStrategy,
        proxy_protocol_send: 'off',
        ix_proxy_protocol: false,
        rule_group: ruleGroup,
        remark: '',
      }));

      setBusy(true);
      try {
        const res = await api.batchCreateRules(payloads);
        onNotify('ok', `已成功批量创建 ${res.created_count} 条规则并同步至节点`);
        setLinesText('');
        onCreated();
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : '批量创建失败');
      } finally {
        setBusy(false);
      }
      return;
    }

    // JSON Import tab
    const raw = jsonText.trim();
    if (!raw) {
      setError('请粘贴 JSON 内容或上传导出的 .json 文件');
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      setError('JSON 语法解析失败，请检查括号与引号格式');
      return;
    }

    const items: unknown[] = Array.isArray(parsedJson)
      ? parsedJson
      : parsedJson &&
          typeof parsedJson === 'object' &&
          'rules' in parsedJson &&
          Array.isArray((parsedJson as { rules: unknown }).rules)
        ? (parsedJson as { rules: unknown[] }).rules
        : [];

    if (items.length === 0) {
      setError('JSON 中未找到可导入的规则数组');
      return;
    }

    const payloads: CreateRulePayload[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const r = items[i] as Record<string, unknown>;
      if (!r || typeof r !== 'object') {
        setError(`第 ${i + 1} 项不是有效的规则对象`);
        return;
      }
      const rMode: RuleMode = r.mode === 'ix_chain' ? 'ix_chain' : 'direct';
      const normalizeLb = (val: unknown): LoadBalanceStrategy =>
        val === 'failover' || val === 'round_robin' || val === 'smart' ? val : 'first';
      const normalizeHops = (arr: unknown): RuleHopEndpoint[] =>
        Array.isArray(arr)
          ? arr
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
              .map((h) => {
                const rawPort = typeof h.port === 'number' ? h.port : 0;
                return {
                  node_id: Number(h.node_id ?? 0),
                  port: reassignPortsOnImport || rawPort <= 0 ? 0 : rawPort,
                  outbound_ip:
                    typeof h.outbound_ip === 'string' && h.outbound_ip.trim()
                      ? h.outbound_ip.trim()
                      : null,
                  enabled: h.enabled !== false,
                };
              })
              .filter((h) => h.node_id > 0)
          : [];
      const importedEntryHops = normalizeHops(r.entry_hops);
      const importedExitHops = rMode === 'ix_chain' ? normalizeHops(r.exit_hops) : [];
      const importedEgressStages: RuleHopStage[] = Array.isArray(r.egress_stages)
        ? r.egress_stages
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
            .slice(0, MAX_EXTRA_EGRESS_STAGES)
            .map((st) => ({
              nodes: normalizeHops(st.nodes),
              load_balance_strategy: normalizeLb(st.load_balance_strategy),
              proxy_protocol: Boolean(st.proxy_protocol),
            }))
            .filter((st) => st.nodes.length > 0)
        : [];

      const rawListen = typeof r.listen_port === 'number' ? r.listen_port : null;
      const rawIx = typeof r.ix_port === 'number' ? r.ix_port : null;
      const rawEg = typeof r.egress_port === 'number' ? r.egress_port : null;
      const fallbackEntryId = importedEntryHops[0]?.node_id ?? 0;
      const fallbackExitId = importedExitHops[0]?.node_id ?? null;
      const fallbackEgressId = importedEgressStages[0]?.nodes[0]?.node_id ?? null;

      payloads.push({
        name: String(r.name ?? '').trim(),
        enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
        mode: rMode,
        protocol:
          r.protocol === 'udp' || r.protocol === 'tcp_udp' ? r.protocol : 'tcp',
        entry_node_id: Number(r.entry_node_id ?? fallbackEntryId),
        listen_port:
          reassignPortsOnImport || !rawListen || rawListen <= 0 ? null : rawListen,
        entry_outbound_ip:
          typeof r.entry_outbound_ip === 'string' && r.entry_outbound_ip.trim()
            ? r.entry_outbound_ip.trim()
            : null,
        exit_node_id:
          rMode === 'ix_chain' && (r.exit_node_id || fallbackExitId)
            ? Number(r.exit_node_id ?? fallbackExitId)
            : null,
        ix_port:
          rMode === 'ix_chain' && !reassignPortsOnImport && rawIx && rawIx > 0
            ? rawIx
            : null,
        exit_outbound_ip:
          rMode === 'ix_chain' &&
          typeof r.exit_outbound_ip === 'string' &&
          r.exit_outbound_ip.trim()
            ? r.exit_outbound_ip.trim()
            : null,
        egress_node_id:
          r.egress_node_id || fallbackEgressId
            ? Number(r.egress_node_id ?? fallbackEgressId)
            : null,
        egress_port:
          r.egress_node_id && !reassignPortsOnImport && rawEg && rawEg > 0
            ? rawEg
            : null,
        egress_outbound_ip:
          typeof r.egress_outbound_ip === 'string' && r.egress_outbound_ip.trim()
            ? r.egress_outbound_ip.trim()
            : null,
        egress_proxy_protocol: Boolean(r.egress_proxy_protocol),
        ...(importedEntryHops.length > 0 ? { entry_hops: importedEntryHops } : {}),
        ...(importedExitHops.length > 0 ? { exit_hops: importedExitHops } : {}),
        ...(rMode === 'ix_chain' && r.ix_load_balance_strategy
          ? { ix_load_balance_strategy: normalizeLb(r.ix_load_balance_strategy) }
          : {}),
        ...(importedEgressStages.length > 0
          ? { egress_stages: importedEgressStages }
          : {}),
        targets: Array.isArray(r.targets)
          ? (r.targets as RuleTarget[]).map((t) => ({
              host: String(t.host ?? '').trim(),
              port: Number(t.port ?? 0),
              enabled: t.enabled !== false,
            }))
          : [],
        load_balance_strategy: normalizeLb(r.load_balance_strategy),
        proxy_protocol_send:
          r.proxy_protocol_send === 'v1' || r.proxy_protocol_send === 'v2'
            ? r.proxy_protocol_send
            : 'off',
        ix_proxy_protocol: Boolean(r.ix_proxy_protocol),
        rule_group:
          r.rule_group === 'dedicated_only' ||
          r.rule_group === 'with_landing' ||
          r.rule_group === 'dns_relay' ||
          r.rule_group === 'telegram_relay'
            ? r.rule_group
            : 'other',
        remark: typeof r.remark === 'string' ? r.remark.trim() : '',
      });
    }

    setBusy(true);
    try {
      const res = await api.batchCreateRules(payloads);
      onNotify('ok', `已从 JSON 成功导入 ${res.created_count} 条规则`);
      setJsonText('');
      onCreated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'JSON 导入失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="批量创建与导入转发规则"
      subtitle="自动结合宿主机上报占用端口避让冲突，单次事务写入并统一推送节点配置"
      footer={
        <>
          <button type="button" className="rd-btn-secondary" onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            form="batch-import-form"
            disabled={busy}
            className="rd-btn-primary"
          >
            {busy
              ? '正在提交…'
              : tab === 'text'
                ? `批量创建 (${parsedTextLines.length} 条)`
                : '导入 JSON 规则'}
          </button>
        </>
      }
    >
      <form id="batch-import-form" onSubmit={handleSubmit} className="space-y-4">
        <div
          style={{
            backgroundColor: 'var(--bg-muted)',
            borderColor: 'var(--border)',
          }}
          className="grid grid-cols-2 rounded-[var(--r-md)] border p-0.5 text-[12.5px]"
        >
          <button
            type="button"
            onClick={() => {
              setTab('text');
              setError(null);
            }}
            style={{
              backgroundColor: tab === 'text' ? 'var(--bg-surface-solid)' : 'transparent',
              color: tab === 'text' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
            className="rounded-[var(--r-xs)] py-1.5 font-medium transition-colors cursor-pointer"
          >
            文本行快速录入
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('json');
              setError(null);
            }}
            style={{
              backgroundColor: tab === 'json' ? 'var(--bg-surface-solid)' : 'transparent',
              color: tab === 'json' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
            className="rounded-[var(--r-xs)] py-1.5 font-medium transition-colors cursor-pointer"
          >
            JSON 备份导入
          </button>
        </div>

        {error && (
          <div
            style={{
              backgroundColor: 'var(--err-soft)',
              color: 'var(--err-soft-fg)',
              borderColor: 'var(--err)',
            }}
            className="rounded-[var(--r-sm)] border px-3 py-2 text-[13px]"
          >
            {error}
          </div>
        )}

        {tab === 'text' ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  转发拓扑
                </label>
                <select
                  className="rd-input"
                  value={mode}
                  onChange={(e) => {
                    const nextMode = e.target.value as RuleMode;
                    setMode(nextMode);
                    const nextEntries = nodes.filter((n) =>
                      nextMode === 'ix_chain'
                        ? n.role === 'entry'
                        : n.role === 'relay' || n.role === 'overseas_direct',
                    );
                    setEntryNodeId(nextEntries[0]?.id ?? 0);
                  }}
                >
                  <option value="ix_chain">IX 专线双跳</option>
                  <option value="direct">单跳直连</option>
                </select>
              </div>

              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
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

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  {mode === 'ix_chain' ? '前置入口节点' : '通用 / 海外直连入口节点'}
                </label>
                <select
                  className="rd-input"
                  value={entryNodeId}
                  onChange={(e) => setEntryNodeId(Number(e.target.value))}
                >
                  <option value={0}>请选择入口节点</option>
                  {entryOptions.map((n) => {
                    const cFlag = countryTextFlag(resolveNodeCountry(n));
                    return (
                      <option key={n.id} value={n.id}>
                        {cFlag ? `${cFlag} ` : ''}
                        {mode === 'direct' ? `[${roleLabel(n.role)}] ` : ''}
                        {n.name} ({n.online ? '在线' : '离线'})
                      </option>
                    );
                  })}
                </select>
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  入口出站源 IPv4（可选）
                </label>
                <input
                  className="rd-input font-mono"
                  placeholder="默认路由"
                  value={entryOutboundIp}
                  onChange={(e) => setEntryOutboundIp(e.target.value)}
                />
              </div>
            </div>

            {mode === 'ix_chain' && (
              <div className="space-y-2">
                <label className="inline-flex items-center gap-2 text-[12px] font-medium text-[var(--text-primary)] cursor-pointer">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                    checked={skipIxExit}
                    onChange={(e) => setSkipIxExit(e.target.checked)}
                  />
                  <span>跳过自管 IX 出口（对方直给 IX IP:端口，直接在下方规则文本填目标）</span>
                </label>
                {!skipIxExit && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <label className="block text-[12px] font-medium text-[var(--text-secondary)]">
                          IX 出口节点（仅显示已配对）
                        </label>
                        {onOpenIxPairs && (
                          <button
                            type="button"
                            onClick={() => onOpenIxPairs(entryNodeId || null)}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                          >
                            <Link2 className="h-3 w-3" />
                            配置配对
                          </button>
                        )}
                      </div>
                      <select
                        className="rd-input"
                        value={exitNodeId}
                        disabled={exitOptions.length === 0}
                        onChange={(e) => setExitNodeId(Number(e.target.value))}
                      >
                        <option value={0}>
                          {exitOptions.length === 0
                            ? '当前前置入口尚未配对任何 IX 出口'
                            : '请选择 IX 出口节点'}
                        </option>
                        {exitOptions.map((n) => (
                          <option key={n.id} value={n.id}>
                            {n.name} ({n.private_ip || n.public_ip || '无地址'})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                        IX 出站源 IPv4（可选）
                      </label>
                      <input
                        className="rd-input font-mono"
                        placeholder="默认路由"
                        value={exitOutboundIp}
                        onChange={(e) => setExitOutboundIp(e.target.value)}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <div
              style={{ borderColor: 'var(--border)' }}
              className="rounded-[var(--r-sm)] border p-3 space-y-2.5"
            >
              <label className="inline-flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={useEgress}
                  onChange={(e) => setUseEgress(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                <span>追加独立「出口」落地跳</span>
              </label>

              {useEgress && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-1">
                  <div>
                    <select
                      className="rd-input"
                      value={egressNodeId}
                      onChange={(e) => setEgressNodeId(Number(e.target.value))}
                    >
                      <option value={0}>请选择出口节点</option>
                      {egressOptions.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name} ({n.public_ip || n.private_ip || '无地址'})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <input
                      className="rd-input font-mono"
                      placeholder="出口源 IPv4（可选）"
                      value={egressOutboundIp}
                      onChange={(e) => setEgressOutboundIp(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  规则分组
                </label>
                <select
                  className="rd-input"
                  value={ruleGroup}
                  onChange={(e) => setRuleGroup(e.target.value as RuleGroup)}
                >
                  {RULE_GROUP_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  多目标调度策略
                </label>
                <select
                  className="rd-input"
                  value={lbStrategy}
                  onChange={(e) => setLbStrategy(e.target.value as LoadBalanceStrategy)}
                >
                  <option value="failover">故障转移</option>
                  <option value="round_robin">轮询均衡</option>
                  <option value="smart">智能选路 (Smart)</option>
                  <option value="first">主目标</option>
                </select>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  批量规则明细（每行一条）
                </label>
                <span className="font-mono text-[11.5px] text-[var(--text-muted)]">
                  已解析 {parsedTextLines.length} 条
                  {textErrors.length > 0 ? ` · ${textErrors.length} 条有误` : ''}
                </span>
              </div>
              <textarea
                rows={8}
                className="w-full rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                placeholder={[
                  '// 监听端口留空或填 0 将自动避开已占用端口随机分配：',
                  'HK-SG-01##45.11.22.33#443',
                  'HK-SG-02#20500#45.11.22.34#8443',
                  'HK-Multi##198.51.100.10:443,198.51.100.11:443',
                ].join('\n')}
                value={linesText}
                onChange={(e) => setLinesText(e.target.value)}
              />
              <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                兼容 <code className="font-mono">名称#监听端口#目标地址#目标端口</code> 与多目标{' '}
                <code className="font-mono">名称#监听端口#IP1:端口,IP2:端口</code> 两种写法。
              </p>
            </div>
          </>
        ) : (
          <div className="space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                上传或粘贴规则 JSON
              </span>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rd-btn-secondary h-8 text-[12px]"
              >
                <FileUp className="h-3.5 w-3.5" strokeWidth={1.75} />
                选择 .json 文件
              </button>
            </div>

            <textarea
              rows={12}
              className="w-full rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5 font-mono text-[12px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              placeholder='粘贴导出的 JSON 数组（例如 [{"name": "HK-01", "mode": "ix_chain", "listen_port": 0, ...}]）'
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
            />

            <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text-primary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={reassignPortsOnImport}
                onChange={(e) => setReassignPortsOnImport(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span>忽略原端口号，全部自动分配新空闲端口（适合克隆规则副本）</span>
            </label>
          </div>
        )}
      </form>
    </Drawer>
  );
}

export function BatchSwitchNodesModal({
  open,
  selectedRules,
  nodes,
  onClose,
  onSuccess,
  onNotify,
}: {
  open: boolean;
  selectedRules: ForwardRule[];
  nodes: NodeView[];
  onClose: () => void;
  onSuccess: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}) {
  const [entryChoice, setEntryChoice] = useState<string>('keep');
  const [entryOutboundIp, setEntryOutboundIp] = useState<string>('');
  const [exitChoice, setExitChoice] = useState<string>('keep');
  const [exitOutboundIp, setExitOutboundIp] = useState<string>('');
  const [egressChoice, setEgressChoice] = useState<string>('keep');
  const [egressOutboundIp, setEgressOutboundIp] = useState<string>('');
  const [reassignListenConflict, setReassignListenConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setEntryChoice('keep');
    setEntryOutboundIp('');
    setExitChoice('keep');
    setExitOutboundIp('');
    setEgressChoice('keep');
    setEgressOutboundIp('');
    setReassignListenConflict(false);
    setError(null);
  }, [open]);

  if (!open) return null;

  const entryCandidates = nodes.filter(
    (n) => n.role === 'entry' || n.role === 'relay' || n.role === 'overseas_direct',
  );
  const pickedEntryNode =
    entryChoice !== 'keep' ? nodes.find((n) => n.id === Number(entryChoice)) : undefined;
  const switchNodeMap = new Map(nodes.map((n) => [n.id, n]));
  const exitCandidates =
    pickedEntryNode && pickedEntryNode.role === 'entry'
      ? nodes.filter(
          (n) =>
            n.role === 'exit' &&
            getPairedExitIdsForEntry(switchNodeMap, pickedEntryNode.id).has(n.id),
        )
      : nodes.filter((n) => n.role === 'exit');
  const egressCandidates = nodes.filter((n) => n.role === 'egress' || n.role === 'landing');

  const pickedExitNode =
    exitChoice !== 'keep' ? nodes.find((n) => n.id === Number(exitChoice)) : undefined;
  const pickedEgressNode =
    egressChoice !== 'keep' && egressChoice !== 'clear'
      ? nodes.find((n) => n.id === Number(egressChoice))
      : undefined;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (entryChoice === 'keep' && exitChoice === 'keep' && egressChoice === 'keep') {
      setError('请至少选择一项要切换的节点角色');
      return;
    }

    const action: {
      op: 'switch_nodes';
      entry_node_id?: number;
      entry_outbound_ip?: string | null;
      exit_node_id?: number | null;
      exit_outbound_ip?: string | null;
      egress_node_id?: number | null;
      egress_outbound_ip?: string | null;
      reassign_listen_port_on_conflict?: boolean;
    } = {
      op: 'switch_nodes',
      reassign_listen_port_on_conflict: reassignListenConflict,
    };

    if (entryChoice !== 'keep') {
      action.entry_node_id = Number(entryChoice);
      action.entry_outbound_ip = entryOutboundIp.trim() || null;
    }
    if (exitChoice !== 'keep') {
      action.exit_node_id = Number(exitChoice);
      action.exit_outbound_ip = exitOutboundIp.trim() || null;
    }
    if (egressChoice === 'clear') {
      action.egress_node_id = null;
      action.egress_outbound_ip = null;
    } else if (egressChoice !== 'keep') {
      action.egress_node_id = Number(egressChoice);
      action.egress_outbound_ip = egressOutboundIp.trim() || null;
    }

    setBusy(true);
    try {
      const res = await api.batchRules({
        rule_ids: selectedRules.map((r) => r.id),
        action,
      });
      onNotify('ok', `已完成 ${res.affected_count} 条规则的节点批量割接并实时下发`);
      onSuccess();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量切线失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <OverlayPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-label="批量切线换节点"
      >
      <div className="fixed inset-0 rd-scrim" onClick={() => !busy && onClose()} />
      <div
        style={{
          backgroundColor: 'var(--bg-surface-solid)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-dialog)',
        }}
        className="relative z-10 w-full max-w-lg rounded-[var(--r-md)] border"
      >
        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex items-center justify-between border-b px-5 py-3.5"
        >
          <div>
            <h2 className="text-[15.5px] font-semibold text-[var(--text-primary)]">
              批量切线 / 替换节点 ({selectedRules.length} 条规则)
            </h2>
            <p className="text-[12px] text-[var(--text-secondary)]">
              单事务原子切换并自动清理旧服务器网卡绑定 IP；中继跳端口遇占用自动重分配
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-[var(--r-sm)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {error && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-[var(--r-sm)] border px-3 py-2 text-[12.5px]"
            >
              {error}
            </div>
          )}

          <div className="space-y-2">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)]">
              替换入口节点（前置入口 / 通用节点 / 海外直连机）
            </label>
            <select
              className="rd-input"
              value={entryChoice}
              onChange={(e) => {
                setEntryChoice(e.target.value);
                setEntryOutboundIp('');
              }}
            >
              <option value="keep">— 保持原入口节点不变 —</option>
              {entryCandidates.map((n) => {
                const cFlag = countryTextFlag(resolveNodeCountry(n));
                return (
                  <option key={n.id} value={String(n.id)}>
                    {cFlag ? `${cFlag} ` : ''}[{roleLabel(n.role)}] {n.name} (
                    {n.public_ip || n.private_ip || '无地址'})
                  </option>
                );
              })}
            </select>
            {pickedEntryNode && (
              <div className="space-y-1.5">
                <input
                  className="rd-input font-mono text-[12.5px]"
                  placeholder="新入口出站绑定 IPv4（留空走系统默认路由）"
                  value={entryOutboundIp}
                  onChange={(e) => setEntryOutboundIp(e.target.value)}
                />
                {pickedEntryNode.interfaces.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {pickedEntryNode.interfaces.map((iface) => (
                      <button
                        key={`${iface.name}-${iface.ipv4}`}
                        type="button"
                        onClick={() => setEntryOutboundIp(iface.ipv4)}
                        className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] cursor-pointer"
                      >
                        {iface.name}: {iface.ipv4}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)]">
              替换 IX 出口节点（仅作用于 IX 专线规则）
            </label>
            <select
              className="rd-input"
              value={exitChoice}
              onChange={(e) => {
                setExitChoice(e.target.value);
                setExitOutboundIp('');
              }}
            >
              <option value="keep">— 保持原 IX 出口不变 —</option>
              {exitCandidates.map((n) => {
                const cFlag = countryTextFlag(resolveNodeCountry(n));
                return (
                  <option key={n.id} value={String(n.id)}>
                    {cFlag ? `${cFlag} ` : ''}[IX 出口] {n.name} (
                    {n.private_ip || n.public_ip || '无地址'})
                  </option>
                );
              })}
            </select>
            {pickedExitNode && (
              <div className="space-y-1.5">
                <input
                  className="rd-input font-mono text-[12.5px]"
                  placeholder="新 IX 出口绑定源 IPv4（留空走系统默认路由）"
                  value={exitOutboundIp}
                  onChange={(e) => setExitOutboundIp(e.target.value)}
                />
                {pickedExitNode.interfaces.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {pickedExitNode.interfaces.map((iface) => (
                      <button
                        key={`${iface.name}-${iface.ipv4}`}
                        type="button"
                        onClick={() => setExitOutboundIp(iface.ipv4)}
                        className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] cursor-pointer"
                      >
                        {iface.name}: {iface.ipv4}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)]">
              替换或调整独立「出口」跳
            </label>
            <select
              className="rd-input"
              value={egressChoice}
              onChange={(e) => {
                setEgressChoice(e.target.value);
                setEgressOutboundIp('');
              }}
            >
              <option value="keep">— 保持原出口跳设置不变 —</option>
              <option value="clear">✕ 移除独立出口跳（改由上一跳直连最终目标）</option>
              {egressCandidates.map((n) => {
                const cFlag = countryTextFlag(resolveNodeCountry(n));
                return (
                  <option key={n.id} value={String(n.id)}>
                    {cFlag ? `${cFlag} ` : ''}[{roleLabel(n.role)}] {n.name} (
                    {n.public_ip || n.private_ip || '无地址'})
                  </option>
                );
              })}
            </select>
            {pickedEgressNode && (
              <input
                className="rd-input font-mono text-[12.5px]"
                placeholder="新出口节点绑定源 IPv4（留空走系统默认路由）"
                value={egressOutboundIp}
                onChange={(e) => setEgressOutboundIp(e.target.value)}
              />
            )}
          </div>

          {entryChoice !== 'keep' && (
            <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text-primary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={reassignListenConflict}
                onChange={(e) => setReassignListenConflict(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span>若新入口机上原客户端监听端口已被占用，允许自动重分配新端口</span>
            </label>
          )}

          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex justify-end gap-2 border-t pt-3.5"
          >
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="rd-btn-secondary"
            >
              取消
            </button>
            <button type="submit" disabled={busy} className="rd-btn-primary">
              {busy ? '割接同步中…' : '确认批量切线'}
            </button>
          </div>
        </form>
      </div>
    </div>
    </OverlayPortal>
  );
}

export function BatchReplaceTargetsModal({
  open,
  selectedRules,
  onClose,
  onSuccess,
  onNotify,
}: {
  open: boolean;
  selectedRules: ForwardRule[];
  onClose: () => void;
  onSuccess: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}) {
  const [searchHost, setSearchHost] = useState('');
  const [replaceHost, setReplaceHost] = useState('');
  const [replacePort, setReplacePort] = useState('');
  const [appendHost, setAppendHost] = useState('');
  const [appendPort, setAppendPort] = useState('');
  const [strategyChoice, setStrategyChoice] = useState<string>('keep');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSearchHost('');
    setReplaceHost('');
    setReplacePort('');
    setAppendHost('');
    setAppendPort('');
    setStrategyChoice('keep');
    setError(null);
  }, [open]);

  if (!open) return null;

  const distinctHosts = Array.from(
    new Set(selectedRules.flatMap((r) => r.targets.map((t) => t.host))),
  ).slice(0, 8);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsedReplacePort = replacePort.trim() ? Number(replacePort.trim()) : null;
    if (
      parsedReplacePort !== null &&
      (!Number.isInteger(parsedReplacePort) ||
        parsedReplacePort < 1 ||
        parsedReplacePort > 65535)
    ) {
      setError('替换目标端口必须在 1–65535 之间');
      return;
    }

    let appendTarget: RuleTarget | null = null;
    if (appendHost.trim() || appendPort.trim()) {
      const p = Number(appendPort.trim());
      if (!appendHost.trim() || !Number.isInteger(p) || p < 1 || p > 65535) {
        setError('追加备用目标时请同时填写有效的目标地址和端口 (1–65535)');
        return;
      }
      appendTarget = { host: appendHost.trim(), port: p, enabled: true };
    }

    setBusy(true);
    try {
      const res = await api.batchRules({
        rule_ids: selectedRules.map((r) => r.id),
        action: {
          op: 'replace_targets',
          search_host: searchHost.trim(),
          replace_host: replaceHost.trim(),
          replace_port: parsedReplacePort,
          append_target: appendTarget,
          set_strategy:
            strategyChoice === 'keep'
              ? null
              : (strategyChoice as LoadBalanceStrategy),
        },
      });
      onNotify('ok', `已批量更新 ${res.affected_count} 条规则的目标地址配置`);
      onSuccess();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量修改目标失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <OverlayPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-label="批量修改目标落地地址"
      >
      <div className="fixed inset-0 rd-scrim" onClick={() => !busy && onClose()} />
      <div
        style={{
          backgroundColor: 'var(--bg-surface-solid)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-dialog)',
        }}
        className="relative z-10 w-full max-w-lg rounded-[var(--r-md)] border"
      >
        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex items-center justify-between border-b px-5 py-3.5"
        >
          <div>
            <h2 className="text-[15.5px] font-semibold text-[var(--text-primary)]">
              批量替换落地 IP / 追加灾备目标 ({selectedRules.length} 条)
            </h2>
            <p className="text-[12px] text-[var(--text-secondary)]">
              支持落地换 IP 时保留各自端口批量替换，或统一追加备用落地开启故障转移
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-[var(--r-sm)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {error && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-[var(--r-sm)] border px-3 py-2 text-[12.5px]"
            >
              {error}
            </div>
          )}

          <div className="space-y-2">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)]">
              查找并替换目标主机（可选）
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                className="rd-input font-mono text-[12.5px]"
                placeholder="查找旧 IP / 域名"
                value={searchHost}
                onChange={(e) => setSearchHost(e.target.value)}
              />
              <input
                className="rd-input font-mono text-[12.5px]"
                placeholder="替换为新 IP / 域名"
                value={replaceHost}
                onChange={(e) => setReplaceHost(e.target.value)}
              />
            </div>
            {distinctHosts.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <span className="text-[11px] text-[var(--text-muted)]">点选已选规则中的主机：</span>
                {distinctHosts.map((h) => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setSearchHost(h)}
                    className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] cursor-pointer"
                  >
                    {h}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
              同时覆盖目标端口（留空则保留每条规则原有的目标端口）
            </label>
            <input
              type="number"
              min={1}
              max={65535}
              className="rd-input font-mono text-[12.5px]"
              placeholder="留空保持各自原端口"
              value={replacePort}
              onChange={(e) => setReplacePort(e.target.value)}
            />
          </div>

          <div
            style={{ borderColor: 'var(--border)' }}
            className="border-t pt-3.5 space-y-2.5"
          >
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)]">
              追加备用落地目标 & 调度策略（可选）
            </label>
            <div className="flex items-center gap-2">
              <input
                className="rd-input font-mono text-[12.5px] flex-1"
                placeholder="追加备用目标 IP / 域名"
                value={appendHost}
                onChange={(e) => {
                  setAppendHost(e.target.value);
                  if (e.target.value.trim() && strategyChoice === 'keep') {
                    setStrategyChoice('failover');
                  }
                }}
              />
              <input
                type="number"
                min={1}
                max={65535}
                className="rd-input font-mono text-[12.5px] w-28 shrink-0"
                placeholder="端口"
                value={appendPort}
                onChange={(e) => setAppendPort(e.target.value)}
              />
            </div>

            <div>
              <select
                className="rd-input text-[12.5px]"
                value={strategyChoice}
                onChange={(e) => setStrategyChoice(e.target.value)}
              >
                <option value="keep">— 保持原多目标调度策略不变 —</option>
                <option value="failover">统一改为：故障转移（自动熔断切换）</option>
                <option value="round_robin">统一改为：轮询均衡</option>
                <option value="smart">统一改为：智能选路（最低延迟）</option>
                <option value="first">统一改为：仅主目标</option>
              </select>
            </div>
          </div>

          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex justify-end gap-2 border-t pt-3.5"
          >
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="rd-btn-secondary"
            >
              取消
            </button>
            <button type="submit" disabled={busy} className="rd-btn-primary">
              <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
              {busy ? '保存同步中…' : '应用批量修改'}
            </button>
          </div>
        </form>
      </div>
    </div>
    </OverlayPortal>
  );
}

export function BatchDiagnoseModal({
  open,
  busy,
  results,
  error,
  onClose,
  onRerun,
}: {
  open: boolean;
  busy: boolean;
  results: RuleDiagResponse[];
  error: string | null;
  onClose: () => void;
  onRerun: () => void;
}) {
  if (!open) return null;

  const isRuleAllOk = (r: RuleDiagResponse) =>
    r.inbound.ok && r.outbounds.every((o) => o.ok);
  const okTotal = results.filter(isRuleAllOk).length;

  return (
    <OverlayPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-label="批量逐跳诊断汇总"
      >
      <div className="fixed inset-0 rd-scrim" onClick={() => !busy && onClose()} />
      <div
        style={{
          backgroundColor: 'var(--bg-surface-solid)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-dialog)',
        }}
        className="relative z-10 flex max-h-[86vh] w-full max-w-3xl flex-col rounded-[var(--r-md)] border"
      >
        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
        >
          <div className="flex items-center gap-2.5">
            <h2 className="text-[15.5px] font-semibold text-[var(--text-primary)]">
              批量逐跳链路诊断
            </h2>
            {!busy && results.length > 0 && (
              <Badge tone={okTotal === results.length ? 'ok' : 'warn'}>
                全链路通过 {okTotal} / {results.length}
              </Badge>
            )}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-[var(--r-sm)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="overflow-y-auto p-5 space-y-2.5">
          {busy ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-[13px] text-[var(--text-secondary)]">
              <RefreshCw
                className="h-5 w-5 animate-spin text-[var(--accent)]"
                strokeWidth={1.75}
              />
              <span>正在并发向所选规则的各跳节点下发实时探测指令…</span>
            </div>
          ) : error ? (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
              }}
              className="rounded-[var(--r-sm)] px-4 py-3 text-[13px]"
            >
              {error}
            </div>
          ) : (
            results.map((item) => {
              const allOk = isRuleAllOk(item);
              const hops = [item.inbound, ...item.outbounds];
              return (
                <div
                  key={item.rule_id}
                  style={{
                    borderColor: allOk ? 'var(--border)' : 'var(--err)',
                    backgroundColor: 'var(--bg-surface)',
                  }}
                  className="rounded-[var(--r-md)] border px-4 py-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {allOk ? (
                        <CheckCircle2
                          className="h-4 w-4 shrink-0 text-[var(--ok)]"
                          strokeWidth={2}
                        />
                      ) : (
                        <XCircle
                          className="h-4 w-4 shrink-0 text-[var(--err)]"
                          strokeWidth={2}
                        />
                      )}
                      <span className="font-semibold text-[13.5px] text-[var(--text-primary)]">
                        {item.rule_name}
                      </span>
                      <span className="font-mono text-[11.5px] text-[var(--text-muted)]">
                        #{item.rule_id}
                      </span>
                    </div>
                    <Badge tone={allOk ? 'ok' : 'err'}>
                      {allOk ? '全跳正常' : '存在异常跳'}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-1 gap-1.5 font-mono text-[12px]">
                    {hops.map((hop) => {
                      const firstRes = hop.results[0];
                      return (
                        <div
                          key={`${item.rule_id}-${hop.hop_index}-${hop.node_id}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-xs)] bg-[var(--bg-muted)] px-2.5 py-1.5"
                        >
                          <span className="text-[var(--text-primary)]">
                            [hop={hop.hop_index}] {hop.node_name}
                          </span>
                          {hop.ok ? (
                            <span style={{ color: 'var(--ok)' }}>
                              {firstRes?.latency_ms !== null &&
                              firstRes?.latency_ms !== undefined
                                ? `${firstRes.latency_ms} ms`
                                : '投递正常'}{' '}
                              · {firstRes?.target ?? ''}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--err)' }}>
                              {hop.error ||
                                hop.results.find((r) => !r.ok)?.error ||
                                '连接失败'}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex items-center justify-end gap-2 border-t px-5 py-3"
        >
          <button
            type="button"
            disabled={busy}
            onClick={onRerun}
            className="rd-btn-secondary"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
            />
            重新检测
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rd-btn-primary"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
    </OverlayPortal>
  );
}
