import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Gauge, Globe, Layers, Link2, RefreshCw, Search, Shield, Terminal } from 'lucide-react';
import { api } from '../api/client';
import type {
  AcmeSettingsView,
  BlockedProtocol,
  CreateNodePayload,
  EdgeRegion,
  IpStack,
  LandingProtocolDeploySpec,
  LandingProtocolKind,
  NodeRole,
  NodeView,
  ProxyProtocol,
  TcpBufferProfile,
  TcpTuningConfig,
  TrafficCountMode,
  TrafficQuotaCycle,
} from '../api/types';
import {
  EDGE_REGIONS,
  detectEdgePortConflicts,
  edgeRegionLabel,
  inferEdgeRegionFromCountry,
} from '../utils/edge';
import { Badge, ConfirmDialog, CopyButton, Drawer } from './ui';
import {
  ALL_COUNTRY_PRESETS,
  PRIMARY_COUNTRY_PRESETS,
  countryTextFlag,
  defaultCountryForRole,
  normalizeCountryCode,
  resolveNodeCountry,
} from '../utils/country';
import { CountryFlag } from './CountryFlag';
import {
  ACME_DNS_PROVIDER_LIST,
  isAcmeCertMode,
} from '../utils/acmeProviders';
import {
  LANDING_PROTOCOL_META,
  LANDING_PROTOCOL_ORDER,
  SS_CIPHERS,
} from '../utils/landingShare';
import {
  buildNodeDeploySnippet,
  buildNodeUninstallSnippet,
  buildProxyUrl,
  nodeServiceName,
} from '../utils/deploy';
import {
  ALL_BLOCKED_PROTOCOLS,
  BLOCKED_PROTOCOL_OPTIONS,
  DEFAULT_BLOCKED_PROTOCOLS,
  formatBytes,
  formatQuotaPct,
  normalizeBlockedProtocols,
  roleSupportsBlockedProtocols,
  roleSupportsLandingProtocols,
} from '../utils/format';
import { parseSemverSupportsBlockedProtocols } from '../utils/ruleHops';
import {
  TCP_BUFFER_PROFILE_OPTIONS,
  TCP_QDISC_OPTIONS,
  TCP_TUNING_PRESETS,
  buildCcSelectOptions,
  defaultTcpTuningForRole,
  formatTcpBufferBytes,
  formatTcpStateBadge,
  nodeSupportsTcpTuning,
  recommendedBufferProfileForRole,
} from '../utils/tcpTuning';

interface NodeDrawerProps {
  open: boolean;
  editing: NodeView | null;
  allNodes?: NodeView[];
  acmeSettings?: AcmeSettingsView | null;
  onClose: () => void;
  onSaved: (node: NodeView) => void;
  onOpenLanding?: (node: NodeView) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

const ROLE_OPTIONS: { value: NodeRole; label: string; hint: string }[] = [
  { value: 'entry', label: '前置入口', hint: '面向公网接收客户端连接（默认中国）' },
  { value: 'exit', label: 'IX 出口', hint: '通过专线接收前置流量并出站' },
  { value: 'relay', label: '通用节点', hint: '单机直连或接出口节点' },
  { value: 'egress', label: '出口', hint: '独立出站机，可接在通用或 IX 之后' },
  { value: 'landing', label: '落地', hint: '部署多协议落地机并供专线直接选择' },
  { value: 'overseas_direct', label: '海外直连机', hint: '海外回国优化线路 VPS / 独服，支持多协议部署' },
];

const IP_STACK_OPTIONS: { value: IpStack; label: string; hint: string }[] = [
  { value: 'ipv4', label: '仅 IPv4', hint: '监听 0.0.0.0' },
  { value: 'ipv6', label: '仅 IPv6', hint: '监听 :: (V6 单栈)' },
  { value: 'dual', label: '双栈 (v4+v6)', hint: '同时监听 0.0.0.0 与 ::' },
];

const QUOTA_CYCLE_OPTIONS: { value: TrafficQuotaCycle; label: string; hint: string }[] = [
  { value: 'unlimited', label: '无限流量', hint: '仅统计累计流量，不设上限' },
  { value: 'monthly', label: '月度周期', hint: '按每月账单日自动循环重置' },
  { value: 'yearly', label: '年度周期', hint: '按每年账单月/日自动循环重置' },
];

const COUNT_MODE_OPTIONS: { value: TrafficCountMode; label: string; hint: string }[] = [
  { value: 'bidirectional', label: '双向 (出 + 入)', hint: '入站与出站流量合计' },
  { value: 'outbound', label: '单向 · 出站', hint: '常见 VPS 计费（仅 TX）' },
  { value: 'inbound', label: '单向 · 入站', hint: '仅统计入站（仅 RX）' },
];

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;

function bytesToUnitInput(bytes: number | null | undefined): {
  value: string;
  unit: 'GB' | 'TB';
} {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return { value: '', unit: 'GB' };
  }
  if (bytes >= TIB && bytes % TIB === 0) {
    return { value: String(bytes / TIB), unit: 'TB' };
  }
  const gb = bytes / GIB;
  const rounded = Number.isInteger(gb) ? String(gb) : gb.toFixed(2).replace(/\.?0+$/, '');
  return { value: rounded, unit: 'GB' };
}

function unitInputToBytes(raw: string, unit: 'GB' | 'TB'): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return Number.NaN;
  return Math.round(num * (unit === 'TB' ? TIB : GIB));
}

export function NodeDrawer({
  open,
  editing,
  allNodes = [],
  acmeSettings = null,
  onClose,
  onSaved,
  onOpenLanding,
  onNotify,
}: NodeDrawerProps) {
  const [name, setName] = useState('');
  const [role, setRole] = useState<NodeRole>('entry');
  const [country, setCountry] = useState('CN');
  const [countryTouched, setCountryTouched] = useState(false);
  const [landingDesired, setLandingDesired] = useState<LandingProtocolDeploySpec[]>([]);
  const [expandedDesired, setExpandedDesired] = useState<Record<string, boolean>>({});
  const [ipStack, setIpStack] = useState<IpStack>('ipv4');
  const [publicIp, setPublicIp] = useState('');
  const [privateIp, setPrivateIp] = useState('');
  const [region, setRegion] = useState('');
  const [lineTag, setLineTag] = useState('');
  const [portRange, setPortRange] = useState('10000-60000');
  const [remark, setRemark] = useState('');

  const [isPoIntranet, setIsPoIntranet] = useState(false);
  const [proxyProtocol, setProxyProtocol] = useState<ProxyProtocol>('socks5');
  const [proxyHost, setProxyHost] = useState('');
  const [proxyPort, setProxyPort] = useState('1080');
  const [proxyUsername, setProxyUsername] = useState('');
  const [proxyPassword, setProxyPassword] = useState('');
  const [disableTerminal, setDisableTerminal] = useState(false);
  const [blockedProtocols, setBlockedProtocols] = useState<BlockedProtocol[]>(
    DEFAULT_BLOCKED_PROTOCOLS,
  );
  const [pairedIxNodeIds, setPairedIxNodeIds] = useState<number[]>([]);
  const [pairSearch, setPairSearch] = useState('');
  const [tcpTuning, setTcpTuning] = useState<TcpTuningConfig>(() =>
    defaultTcpTuningForRole('entry'),
  );
  const [bufferProfileTouched, setBufferProfileTouched] = useState(false);
  const [applyingTcp, setApplyingTcp] = useState(false);
  const [tcpFeedback, setTcpFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [edgeEnabled, setEdgeEnabled] = useState(false);
  const [edgeRegion, setEdgeRegion] = useState<EdgeRegion | null>(null);
  const [edgeHttpPort, setEdgeHttpPort] = useState('80');
  const [edgeHttpsPort, setEdgeHttpsPort] = useState('443');

  const [trafficQuotaCycle, setTrafficQuotaCycle] = useState<TrafficQuotaCycle>('unlimited');
  const [trafficLimitInput, setTrafficLimitInput] = useState('1000');
  const [trafficLimitUnit, setTrafficLimitUnit] = useState<'GB' | 'TB'>('GB');
  const [trafficCountMode, setTrafficCountMode] = useState<TrafficCountMode>('bidirectional');
  const [trafficResetDay, setTrafficResetDay] = useState(1);
  const [trafficResetMonth, setTrafficResetMonth] = useState(1);
  const [initialUsedInput, setInitialUsedInput] = useState('');
  const [initialUsedUnit, setInitialUsedUnit] = useState<'GB' | 'TB'>('GB');
  const [calibrateUsed, setCalibrateUsed] = useState(false);
  const [calibrateUsedInput, setCalibrateUsedInput] = useState('0');
  const [calibrateUsedUnit, setCalibrateUsedUnit] = useState<'GB' | 'TB'>('GB');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [localNode, setLocalNode] = useState<NodeView | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setLocalNode(editing);
    if (editing) {
      setName(editing.name);
      setRole(editing.role);
      setCountry(normalizeCountryCode(editing.country ?? '') || (editing.country ?? ''));
      setCountryTouched(true);
      setLandingDesired(editing.landing_desired_protocols ?? []);
      setExpandedDesired({});
      setIpStack(editing.ip_stack || 'ipv4');
      setPublicIp(editing.public_ip);
      setPrivateIp(editing.private_ip);
      setRegion(editing.region);
      setLineTag(editing.line_tag);
      setPortRange(editing.port_range || '10000-60000');
      setRemark(editing.remark);
      setIsPoIntranet(editing.is_po_intranet);
      setProxyProtocol(editing.proxy_protocol || 'socks5');
      setProxyHost(editing.proxy_host || '');
      setProxyPort(
        editing.proxy_port
          ? String(editing.proxy_port)
          : editing.proxy_protocol === 'http'
            ? '8080'
            : '1080',
      );
      setProxyUsername(editing.proxy_username || '');
      setProxyPassword(editing.proxy_password || '');
      setDisableTerminal(Boolean(editing.disable_terminal));
      setBlockedProtocols(
        roleSupportsBlockedProtocols(editing.role)
          ? editing.blocked_protocols === undefined
            ? [...DEFAULT_BLOCKED_PROTOCOLS]
            : normalizeBlockedProtocols(editing.blocked_protocols)
          : [...DEFAULT_BLOCKED_PROTOCOLS],
      );
      setPairedIxNodeIds([...(editing.paired_ix_node_ids ?? [])]);
      setPairSearch('');
      if (editing.tcp_tuning) {
        setTcpTuning({
          qdisc: editing.tcp_tuning.qdisc || 'fq',
          congestion_control: editing.tcp_tuning.congestion_control || 'bbr',
          buffer_profile: (editing.tcp_tuning.buffer_profile ||
            recommendedBufferProfileForRole(editing.role)) as TcpBufferProfile,
        });
        setBufferProfileTouched(true);
      } else {
        setTcpTuning(defaultTcpTuningForRole(editing.role));
        setBufferProfileTouched(false);
      }
      setTcpFeedback(null);
      setEdgeEnabled(Boolean(editing.edge_enabled));
      setEdgeRegion(
        editing.edge_region ?? inferEdgeRegionFromCountry(editing.country) ?? null,
      );
      setEdgeHttpPort(String(editing.edge_http_port || 80));
      setEdgeHttpsPort(String(editing.edge_https_port || 443));
      const cycle = editing.traffic_quota_cycle || 'unlimited';
      setTrafficQuotaCycle(cycle);
      const limitFmt = bytesToUnitInput(editing.traffic_limit_bytes);
      setTrafficLimitInput(limitFmt.value || '1000');
      setTrafficLimitUnit(limitFmt.unit);
      setTrafficCountMode(editing.traffic_count_mode || 'bidirectional');
      setTrafficResetDay(editing.traffic_reset_day || 1);
      setTrafficResetMonth(editing.traffic_reset_month || 1);
      setInitialUsedInput('');
      setInitialUsedUnit('GB');
      setCalibrateUsed(false);
      const usedFmt = bytesToUnitInput(editing.traffic_quota?.used_bytes ?? 0);
      setCalibrateUsedInput(usedFmt.value || '0');
      setCalibrateUsedUnit(usedFmt.unit);
    } else {
      setName('');
      setRole('entry');
      setCountry(defaultCountryForRole('entry'));
      setCountryTouched(false);
      setLandingDesired([]);
      setExpandedDesired({});
      setPairedIxNodeIds([]);
      setPairSearch('');
      setTcpTuning(defaultTcpTuningForRole('entry'));
      setBufferProfileTouched(false);
      setTcpFeedback(null);
      setEdgeEnabled(false);
      setEdgeRegion(null);
      setEdgeHttpPort('80');
      setEdgeHttpsPort('443');
      setIpStack('ipv4');
      setPublicIp('');
      setPrivateIp('');
      setRegion('');
      setLineTag('');
      setPortRange('10000-60000');
      setRemark('');
      setIsPoIntranet(false);
      setProxyProtocol('socks5');
      setProxyHost('');
      setProxyPort('1080');
      setProxyUsername('');
      setProxyPassword('');
      setDisableTerminal(false);
      setBlockedProtocols([...DEFAULT_BLOCKED_PROTOCOLS]);
      setTrafficQuotaCycle('unlimited');
      setTrafficLimitInput('1000');
      setTrafficLimitUnit('GB');
      setTrafficCountMode('bidirectional');
      setTrafficResetDay(1);
      setTrafficResetMonth(1);
      setInitialUsedInput('');
      setInitialUsedUnit('GB');
      setCalibrateUsed(false);
      setCalibrateUsedInput('0');
      setCalibrateUsedUnit('GB');
    }
  }, [open, editing]);

  const serviceName = nodeServiceName(role);

  const handleRoleChange = (nextRole: NodeRole) => {
    if (
      !roleSupportsBlockedProtocols(role) &&
      roleSupportsBlockedProtocols(nextRole) &&
      (!editing || !roleSupportsBlockedProtocols(editing.role))
    ) {
      setBlockedProtocols([...DEFAULT_BLOCKED_PROTOCOLS]);
    }
    if (!editing && !countryTouched) {
      setCountry(defaultCountryForRole(nextRole));
    } else if (nextRole === 'entry' && !country.trim()) {
      setCountry('CN');
    }
    if (nextRole !== role) {
      if (editing && nextRole === editing.role) {
        setPairedIxNodeIds([...(editing.paired_ix_node_ids ?? [])]);
      } else {
        setPairedIxNodeIds([]);
      }
      setPairSearch('');
    }
    if (!bufferProfileTouched && tcpTuning.buffer_profile !== 'keep') {
      setTcpTuning((prev) => ({
        ...prev,
        buffer_profile: recommendedBufferProfileForRole(nextRole),
      }));
    }
    setRole(nextRole);
  };

  const handleApplyTcpNow = async () => {
    const target = editing ?? localNode;
    if (!target || applyingTcp) return;
    setApplyingTcp(true);
    setTcpFeedback(null);
    try {
      const res = await api.applyNodeTcpTuning(target.id, tcpTuning);
      setTcpFeedback({
        tone: res.ok ? 'ok' : 'err',
        text: res.message || (res.ok ? '已应用成功' : '应用失败'),
      });
      const updatedNode: NodeView = {
        ...target,
        tcp_tuning: { ...tcpTuning },
        tcp_state: res.tcp_state ?? target.tcp_state,
      };
      setLocalNode(updatedNode);
      onSaved(updatedNode);
      onNotify(res.ok ? 'ok' : 'err', res.message || (res.ok ? 'TCP 调优已生效' : 'TCP 调优失败'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : '下发 TCP 调优失败';
      setTcpFeedback({ tone: 'err', text: msg });
      onNotify('err', msg);
    } finally {
      setApplyingTcp(false);
    }
  };

  const pairCandidates = useMemo(() => {
    if (role !== 'entry' && role !== 'exit') return [];
    const targetRole: NodeRole = role === 'entry' ? 'exit' : 'entry';
    const selfId = editing?.id ?? localNode?.id ?? -1;
    const q = pairSearch.trim().toLowerCase();
    return allNodes
      .filter((n) => n.role === targetRole && n.id !== selfId)
      .filter((n) => {
        if (!q) return true;
        const hay = `${n.name} ${n.public_ip} ${n.private_ip} ${n.region} ${n.line_tag}`.toLowerCase();
        return q.split(/\s+/).every((tok) => hay.includes(tok));
      })
      .sort((a, b) => a.id - b.id);
  }, [allNodes, role, editing, localNode, pairSearch]);

  const togglePairedIxNode = (targetId: number) => {
    setPairedIxNodeIds((prev) =>
      prev.includes(targetId)
        ? prev.filter((id) => id !== targetId)
        : [...prev, targetId].sort((a, b) => a - b),
    );
  };

  const toggleDesiredProtocol = (proto: LandingProtocolKind) => {
    setLandingDesired((prev) => {
      if (prev.some((s) => s.protocol === proto)) {
        return prev.filter((s) => s.protocol !== proto);
      }
      if (proto === 'anytls') {
        const defaultDns = acmeSettings?.provider || 'dns_cf';
        const defaultSni = acmeSettings?.default_sni?.trim() || '';
        const hasGlobalAcme = Boolean(
          defaultSni && acmeSettings?.configured_providers?.includes(defaultDns),
        );
        return [
          ...prev,
          {
            protocol: proto,
            ...(defaultSni ? { sni: defaultSni } : {}),
            ...(hasGlobalAcme
              ? {
                  anytls_cert_mode: defaultDns === 'dns_cf' ? 'acme-cf' : 'acme-dns',
                  anytls_acme_dns: defaultDns,
                  anytls_acme_wildcard: Boolean(acmeSettings?.default_wildcard),
                }
              : { anytls_cert_mode: 'self-signed' }),
          },
        ];
      }
      return [...prev, { protocol: proto }];
    });
  };

  const updateDesiredSpec = (
    proto: LandingProtocolKind,
    patch: Partial<LandingProtocolDeploySpec>,
  ) => {
    setLandingDesired((prev) =>
      prev.map((item) => (item.protocol === proto ? { ...item, ...patch } : item)),
    );
  };

  const activeProxyUrl = isPoIntranet
    ? buildProxyUrl(proxyProtocol, proxyHost, proxyPort, proxyUsername, proxyPassword)
    : null;

  const deploySnippet = localNode
    ? buildNodeDeploySnippet({
        token: localNode.token,
        role,
        ipStack,
        isPoIntranet,
        proxyProtocol,
        proxyHost,
        proxyPort,
        proxyUsername,
        proxyPassword,
        disableTerminal,
      })
    : '';
  const uninstallSnippet = buildNodeUninstallSnippet(role);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('请填写节点名称');
      return;
    }

    let finalPort: number | null = null;
    if (isPoIntranet) {
      if (proxyProtocol !== 'socks5' && proxyProtocol !== 'http') {
        setError('请选择代理协议（SOCKS5 或 HTTP）');
        return;
      }
      const cleanHost = proxyHost.trim();
      if (!cleanHost || /\s/.test(cleanHost)) {
        setError('请填写有效的代理服务器 IP / 域名');
        return;
      }
      const parsedPort = Number(proxyPort.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setError('代理端口必须在 1–65535 之间');
        return;
      }
      finalPort = parsedPort;
    }

    let finalLimitBytes: number | null = null;
    if (trafficQuotaCycle !== 'unlimited') {
      const parsedLimit = unitInputToBytes(trafficLimitInput, trafficLimitUnit);
      if (parsedLimit === null || Number.isNaN(parsedLimit) || parsedLimit <= 0) {
        setError('请填写大于 0 的流量额度上限');
        return;
      }
      finalLimitBytes = parsedLimit;
    }

    const targetNode = editing ?? localNode;
    let initialUsedBytes: number | undefined;
    let setUsedBytes: number | undefined;

    if (!targetNode && trafficQuotaCycle !== 'unlimited' && initialUsedInput.trim() !== '') {
      const parsedInit = unitInputToBytes(initialUsedInput, initialUsedUnit);
      if (parsedInit === null || Number.isNaN(parsedInit) || parsedInit < 0) {
        setError('初始已用流量必须为大于或等于 0 的数字');
        return;
      }
      initialUsedBytes = parsedInit;
    }

    if (targetNode && trafficQuotaCycle !== 'unlimited' && calibrateUsed) {
      const parsedCal = unitInputToBytes(calibrateUsedInput || '0', calibrateUsedUnit);
      if (parsedCal === null || Number.isNaN(parsedCal) || parsedCal < 0) {
        setError('校准已用流量必须为大于或等于 0 的数字');
        return;
      }
      setUsedBytes = parsedCal;
    }

    const parsedEdgeHttp = Number(edgeHttpPort.trim() || '80');
    const parsedEdgeHttps = Number(edgeHttpsPort.trim() || '443');
    const resolvedEdgeRegion = edgeEnabled
      ? edgeRegion ?? inferEdgeRegionFromCountry(country)
      : edgeRegion;
    if (edgeEnabled) {
      if (!resolvedEdgeRegion) {
        setError('启用边缘反代节点时请选择所属区域（日本 / 香港 / 新加坡 / 美国 / 欧洲）');
        return;
      }
      if (
        !Number.isInteger(parsedEdgeHttp) ||
        parsedEdgeHttp < 1 ||
        parsedEdgeHttp > 65535 ||
        !Number.isInteger(parsedEdgeHttps) ||
        parsedEdgeHttps < 1 ||
        parsedEdgeHttps > 65535
      ) {
        setError('边缘 HTTP/HTTPS 端口必须在 1–65535 之间');
        return;
      }
      if (parsedEdgeHttp === parsedEdgeHttps) {
        setError('边缘 HTTP 与 HTTPS 端口不能相同');
        return;
      }
    }

    const payload: CreateNodePayload = {
      name: name.trim(),
      role,
      ip_stack: ipStack,
      public_ip: publicIp.trim(),
      private_ip: privateIp.trim(),
      region: region.trim(),
      country: normalizeCountryCode(country),
      line_tag: lineTag.trim(),
      port_range: portRange.trim() || '10000-60000',
      remark: remark.trim(),
      is_po_intranet: isPoIntranet,
      proxy_protocol: isPoIntranet ? proxyProtocol : '',
      proxy_host: isPoIntranet ? proxyHost.trim() : '',
      proxy_port: isPoIntranet ? finalPort : null,
      proxy_username: isPoIntranet ? proxyUsername.trim() : '',
      proxy_password: isPoIntranet ? proxyPassword : '',
      disable_terminal: disableTerminal,
      traffic_quota_cycle: trafficQuotaCycle,
      traffic_limit_bytes: finalLimitBytes,
      traffic_count_mode: trafficCountMode,
      traffic_reset_day: Math.min(31, Math.max(1, trafficResetDay)),
      traffic_reset_month: Math.min(12, Math.max(1, trafficResetMonth)),
      blocked_protocols: roleSupportsBlockedProtocols(role)
        ? normalizeBlockedProtocols(blockedProtocols)
        : [],
      landing_desired_protocols: roleSupportsLandingProtocols(role) ? landingDesired : [],
      tcp_tuning: tcpTuning,
      edge_enabled: edgeEnabled,
      edge_region: edgeEnabled ? resolvedEdgeRegion : edgeRegion,
      edge_http_port: Number.isInteger(parsedEdgeHttp) && parsedEdgeHttp > 0 ? parsedEdgeHttp : 80,
      edge_https_port:
        Number.isInteger(parsedEdgeHttps) && parsedEdgeHttps > 0 ? parsedEdgeHttps : 443,
      ...(role === 'entry' || role === 'exit'
        ? { paired_ix_node_ids: pairedIxNodeIds }
        : {}),
      ...(initialUsedBytes !== undefined ? { initial_used_bytes: initialUsedBytes } : {}),
      ...(setUsedBytes !== undefined ? { set_used_bytes: setUsedBytes } : {}),
    };

    setSaving(true);
    try {
      const saved = targetNode
        ? await api.updateNode(targetNode.id, payload)
        : await api.createNode(payload);
      setLocalNode(saved);
      setCalibrateUsed(false);
      const nextUsed = bytesToUnitInput(saved.traffic_quota?.used_bytes ?? 0);
      setCalibrateUsedInput(nextUsed.value || '0');
      setCalibrateUsedUnit(nextUsed.unit);
      onSaved(saved);
      if (targetNode) {
        onNotify('ok', '节点已更新');
        onClose();
      } else {
        onNotify('ok', '节点已创建，请复制下方启动命令到目标服务器执行');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleRotateToken = async () => {
    if (!localNode) return;
    setRotating(true);
    try {
      const updated = await api.rotateNodeToken(localNode.id);
      setLocalNode(updated);
      onSaved(updated);
      onNotify('ok', '节点 Token 已轮换，请同步更新节点启动配置');
      setConfirmRotate(false);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '轮换失败');
    } finally {
      setRotating(false);
    }
  };

  const activeNode = editing ?? localNode;

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        title={activeNode ? `编辑节点 · ${activeNode.name}` : '添加转发节点'}
        subtitle={
          activeNode
            ? `修改节点地址、角色或管理代理配置会实时同步；更新代理后需重新执行安装命令或修改 /opt/${serviceName}/env.sh`
            : '创建后下方会生成一键安装命令；不同角色使用独立 systemd 服务名，支持同机共存'
        }
        footer={
          <>
            <button type="button" className="rd-btn-secondary" onClick={onClose}>
              {!editing && localNode ? '完成关闭' : '取消'}
            </button>
            <button
              type="submit"
              form="node-form"
              className="rd-btn-primary"
              disabled={saving}
            >
              {saving ? '保存中...' : activeNode ? '保存修改' : '创建节点'}
            </button>
          </>
        }
      >
        <form id="node-form" onSubmit={handleSubmit} className="space-y-5">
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

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
              节点角色
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {ROLE_OPTIONS.map((opt) => {
                const active = role === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => handleRoleChange(opt.value)}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                    }}
                    className="rounded-[var(--r-sm)] border px-3 py-2 text-left transition-colors cursor-pointer"
                  >
                    <div className="text-[13px] font-medium">{opt.label}</div>
                    <div className="mt-0.5 text-[11px] opacity-80">{opt.hint}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {roleSupportsBlockedProtocols(role) && (
            <div
              style={{
                borderColor:
                  blockedProtocols.length > 0 ? 'var(--accent)' : 'var(--border)',
                backgroundColor: 'var(--bg-canvas)',
              }}
              className="rounded-[var(--r-sm)] border p-3.5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Shield
                    className="h-4 w-4 shrink-0 text-[var(--accent)]"
                    strokeWidth={1.75}
                  />
                  <div>
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      禁用协议类型（blocked_protocol）
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      防止国内专线出口因明文建站/TLS 特征触发通报，默认勾选禁用 HTTP 与 TLS（fet / socks 默认放行）
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Badge tone={blockedProtocols.length > 0 ? 'accent' : 'neutral'}>
                    {blockedProtocols.length > 0
                      ? `已禁用 ${blockedProtocols.length} / ${BLOCKED_PROTOCOL_OPTIONS.length}`
                      : '全部放行'}
                  </Badge>
                  <button
                    type="button"
                    onClick={() => setBlockedProtocols([...DEFAULT_BLOCKED_PROTOCOLS])}
                    className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    恢复默认
                  </button>
                  <button
                    type="button"
                    onClick={() => setBlockedProtocols([...ALL_BLOCKED_PROTOCOLS])}
                    className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    全部禁用
                  </button>
                  <button
                    type="button"
                    onClick={() => setBlockedProtocols([])}
                    className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    全部放行
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {BLOCKED_PROTOCOL_OPTIONS.map((opt) => {
                  const checked = blockedProtocols.includes(opt.value);
                  return (
                    <label
                      key={opt.value}
                      style={{
                        backgroundColor: checked
                          ? 'var(--accent-soft)'
                          : 'var(--bg-surface)',
                        borderColor: checked ? 'var(--accent)' : 'var(--border)',
                      }}
                      className="flex items-start gap-2.5 rounded-[var(--r-sm)] border px-3 py-2 cursor-pointer transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const isChecked = e.target.checked;
                          setBlockedProtocols((prev) =>
                            normalizeBlockedProtocols(
                              isChecked
                                ? [...prev, opt.value]
                                : prev.filter((p) => p !== opt.value),
                            ),
                          );
                        }}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                      />
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                          {opt.label}
                        </span>
                        <span className="block mt-0.5 text-[11px] text-[var(--text-muted)] leading-snug">
                          {opt.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>

              <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                参考 Nyan 面板 <code className="font-mono">blocked_protocol</code> 语义：IX 出口与出口节点默认勾选 HTTP 与 TLS（fet 与 socks 默认不禁用，避免影响 SS / SOCKS 落地；可按需手动勾选）。注意协议嗅探并不能 100% 杜绝绕过或通报风险，建议同时配合规范的传输层策略使用。
              </p>

              {activeNode &&
                activeNode.online &&
                blockedProtocols.length > 0 &&
                !parseSemverSupportsBlockedProtocols(activeNode.node_version) && (
                  <div
                    style={{
                      backgroundColor: 'var(--warn-soft)',
                      borderColor: 'var(--warn)',
                      color: 'var(--warn-soft-fg)',
                    }}
                    className="flex items-start gap-2 rounded-[var(--r-sm)] border px-2.5 py-2 text-[11.5px]"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                    <span>
                      当前节点在线版本为{' '}
                      <code className="font-mono">
                        {activeNode.node_version
                          ? `v${activeNode.node_version.replace(/^[vV]/, '')}`
                          : '未知'}
                      </code>
                      （低于 <code className="font-mono">v1.4.0</code>），需在「节点管理」中一键升级节点程序后协议禁用规则才会在数据面生效。
                    </span>
                  </div>
                )}
            </div>
          )}

          {roleSupportsLandingProtocols(role) && (
            <div
              style={{
                borderColor:
                  landingDesired.length > 0 ? 'var(--accent)' : 'var(--border)',
                backgroundColor: 'var(--bg-canvas)',
              }}
              className="rounded-[var(--r-sm)] border p-3.5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers
                    className="h-4 w-4 shrink-0 text-[var(--accent)]"
                    strokeWidth={1.75}
                  />
                  <div>
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {role === 'overseas_direct'
                        ? '直连协议配置（集成 ss-rust v2.2.1）'
                        : '落地协议配置（集成 ss-rust v2.2.1）'}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      {activeNode
                        ? '节点上线后可随时远程部署、启停、导出配置或管理 WireGuard 多 Peer'
                        : '勾选需要预装的协议；节点部署面板 Agent 首次连线后将按顺序自动静默安装'}
                    </div>
                  </div>
                </div>
                {activeNode && onOpenLanding && (
                  <button
                    type="button"
                    onClick={() => onOpenLanding(activeNode)}
                    className="rd-btn-secondary !py-1 !px-2.5 !text-[12px]"
                  >
                    <Layers className="h-3.5 w-3.5" strokeWidth={1.75} />
                    打开协议管理面板
                  </button>
                )}
              </div>

              {activeNode?.landing_protocols &&
                activeNode.landing_protocols.filter((p) => p.installed).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {activeNode.landing_protocols
                      .filter((p) => p.installed)
                      .map((p) => (
                        <Badge key={p.protocol} tone={p.running ? 'ok' : 'warn'}>
                          {LANDING_PROTOCOL_META[p.protocol].shortLabel} :{p.port}
                          {p.running ? ' 运行中' : ' 已停止'}
                        </Badge>
                      ))}
                  </div>
                )}

              {(!activeNode || !editing) && (
                <div className="space-y-2">
                  {LANDING_PROTOCOL_ORDER.map((kind) => {
                    const meta = LANDING_PROTOCOL_META[kind];
                    const spec = landingDesired.find((s) => s.protocol === kind);
                    const checked = Boolean(spec);
                    const expanded = Boolean(expandedDesired[kind]);
                    return (
                      <div
                        key={kind}
                        style={{
                          backgroundColor: checked
                            ? 'var(--accent-soft)'
                            : 'var(--bg-surface)',
                          borderColor: checked ? 'var(--accent)' : 'var(--border)',
                        }}
                        className="rounded-[var(--r-sm)] border px-3 py-2 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label className="flex items-start gap-2.5 cursor-pointer flex-1">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleDesiredProtocol(kind)}
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                            />
                            <span className="min-w-0">
                              <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                                {meta.label}
                              </span>
                              <span className="block text-[11px] text-[var(--text-muted)]">
                                {meta.summary}
                              </span>
                            </span>
                          </label>
                          {checked && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedDesired((prev) => ({
                                  ...prev,
                                  [kind]: !prev[kind],
                                }))
                              }
                              className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                            >
                              {expanded ? '收起参数' : '自定义参数'}
                            </button>
                          )}
                        </div>

                        {checked && expanded && spec && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-[var(--border)]">
                            <div>
                              <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                端口（留空随机）
                              </label>
                              <input
                                className="rd-input font-mono !py-1 !text-[12px]"
                                placeholder={`建议 ${meta.defaultPort}`}
                                value={spec.port ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const num = raw ? Number(raw) : null;
                                  updateDesiredSpec(kind, {
                                    port: num && Number.isInteger(num) ? num : null,
                                  });
                                }}
                              />
                            </div>
                            {kind === 'ss' && (
                              <div>
                                <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                  加密算法
                                </label>
                                <select
                                  className="rd-input font-mono !py-1 !text-[12px]"
                                  value={spec.ss_cipher || '2022-blake3-aes-128-gcm'}
                                  onChange={(e) =>
                                    updateDesiredSpec(kind, { ss_cipher: e.target.value })
                                  }
                                >
                                  {SS_CIPHERS.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                            {kind === 'snell' && (
                              <div>
                                <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                  Snell 版本
                                </label>
                                <select
                                  className="rd-input !py-1 !text-[12px]"
                                  value={spec.snell_version ?? 6}
                                  onChange={(e) =>
                                    updateDesiredSpec(kind, {
                                      snell_version: Number(e.target.value) === 5 ? 5 : 6,
                                    })
                                  }
                                >
                                  <option value={6}>v6</option>
                                  <option value={5}>v5</option>
                                </select>
                              </div>
                            )}
                            {kind === 'anytls' && (
                              <>
                                <div>
                                  <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                    证书模式
                                  </label>
                                  <select
                                    className="rd-input !py-1 !text-[12px]"
                                    value={
                                      isAcmeCertMode(spec.anytls_cert_mode)
                                        ? 'acme'
                                        : 'self-signed'
                                    }
                                    onChange={(e) => {
                                      const useAcme = e.target.value === 'acme';
                                      const defDns = acmeSettings?.provider || 'dns_cf';
                                      updateDesiredSpec(kind, {
                                        anytls_cert_mode: useAcme
                                          ? defDns === 'dns_cf'
                                            ? 'acme-cf'
                                            : 'acme-dns'
                                          : 'self-signed',
                                        anytls_acme_dns: useAcme
                                          ? spec.anytls_acme_dns || defDns
                                          : null,
                                        anytls_acme_wildcard: useAcme
                                          ? (spec.anytls_acme_wildcard ??
                                            Boolean(acmeSettings?.default_wildcard))
                                          : null,
                                        ...(useAcme && !spec.sni && acmeSettings?.default_sni
                                          ? { sni: acmeSettings.default_sni }
                                          : {}),
                                      });
                                    }}
                                  >
                                    <option value="self-signed">自签证书</option>
                                    <option value="acme">ACME 自动证书（复用系统凭据）</option>
                                  </select>
                                </div>
                                <div>
                                  <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                    {isAcmeCertMode(spec.anytls_cert_mode)
                                      ? '证书域名 / SNI（可单机定制）'
                                      : '伪装 SNI（可选）'}
                                  </label>
                                  <input
                                    className="rd-input font-mono !py-1 !text-[12px]"
                                    placeholder={acmeSettings?.default_sni || 'www.bing.com'}
                                    value={spec.sni ?? ''}
                                    onChange={(e) =>
                                      updateDesiredSpec(kind, {
                                        sni: e.target.value.trim() || null,
                                      })
                                    }
                                  />
                                </div>
                                {isAcmeCertMode(spec.anytls_cert_mode) && (
                                  <div>
                                    <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                      DNS 托管商
                                    </label>
                                    <select
                                      className="rd-input !py-1 !text-[12px]"
                                      value={spec.anytls_acme_dns || acmeSettings?.provider || 'dns_cf'}
                                      onChange={(e) => {
                                        const prov = e.target.value;
                                        updateDesiredSpec(kind, {
                                          anytls_acme_dns: prov,
                                          anytls_cert_mode:
                                            prov === 'dns_cf' ? 'acme-cf' : 'acme-dns',
                                        });
                                      }}
                                    >
                                      {ACME_DNS_PROVIDER_LIST.map((p) => (
                                        <option key={p.id} value={p.id}>
                                          {p.shortLabel}
                                          {acmeSettings?.configured_providers?.includes(p.id)
                                            ? ' ✓'
                                            : ''}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                )}
                              </>
                            )}
                            {kind === 'socks' && (
                              <div>
                                <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                  用户名（可选）
                                </label>
                                <input
                                  className="rd-input font-mono !py-1 !text-[12px]"
                                  placeholder="默认 ssrust"
                                  value={spec.username ?? ''}
                                  onChange={(e) =>
                                    updateDesiredSpec(kind, {
                                      username: e.target.value.trim() || null,
                                    })
                                  }
                                />
                              </div>
                            )}
                            {kind === 'wg' && (
                              <div>
                                <label className="block text-[11px] text-[var(--text-secondary)] mb-0.5">
                                  首个 Peer 名称（可选）
                                </label>
                                <input
                                  className="rd-input font-mono !py-1 !text-[12px]"
                                  placeholder="client1"
                                  value={spec.wg_peer_name ?? ''}
                                  onChange={(e) =>
                                    updateDesiredSpec(kind, {
                                      wg_peer_name: e.target.value.trim() || null,
                                    })
                                  }
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
              监听协议栈（联动生成安装脚本监听参数）
            </label>
            <div className="grid grid-cols-3 gap-2">
              {IP_STACK_OPTIONS.map((opt) => {
                const active = ipStack === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setIpStack(opt.value)}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                    }}
                    className="rounded-[var(--r-sm)] border px-3 py-2 text-left transition-colors cursor-pointer"
                  >
                    <div className="text-[13px] font-medium">{opt.label}</div>
                    <div className="mt-0.5 text-[11px] opacity-80">{opt.hint}</div>
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              {ipStack === 'ipv6'
                ? '安装脚本将自动传入 --listen "" --listen6 "::"，只监听 IPv6；若填写含 : 的 IPv6 地址会自动切到此项。'
                : ipStack === 'dual'
                  ? '安装脚本将同时传入 --listen "0.0.0.0" --listen6 "::"，双栈并发监听（node 已启用 IPV6_V6ONLY，不会端口冲突）。'
                  : '安装脚本仅启用 IPv4 0.0.0.0 监听；如服务器为纯 V6 节点，请改选「仅 IPv6」或「双栈」。'}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                节点名称
              </label>
              <input
                className="rd-input"
                placeholder="例如 深圳移动前置 / HK-IX"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                端口分配范围
              </label>
              <input
                className="rd-input font-mono"
                placeholder="10000-60000"
                value={portRange}
                onChange={(e) => setPortRange(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                公网接入 IP
              </label>
              <input
                className="rd-input font-mono"
                placeholder={
                  ipStack === 'ipv6'
                    ? '例如 240e:96c:7100::5f'
                    : ipStack === 'dual'
                      ? '填写域名、IPv4 或 IPv6'
                      : '前置供外部连接，可填域名或 IP'
                }
                value={publicIp}
                onChange={(e) => {
                  const val = e.target.value;
                  setPublicIp(val);
                  if (!editing && !localNode && val.includes(':') && ipStack === 'ipv4') {
                    setIpStack('ipv6');
                  }
                }}
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                内网 / 专线互通 IP
              </label>
              <input
                className="rd-input font-mono"
                placeholder="IX 专线内网 IP (优先用于两跳互联)"
                value={privateIp}
                onChange={(e) => setPrivateIp(e.target.value)}
              />
            </div>
          </div>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
              <label className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                <Globe className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} />
                所属国家 / 地区{role === 'entry' ? '（前置入口默认中国，用于国家专线匹配）' : '（用于在专线规则中按国家快捷筛建）'}
              </label>
              <div className="flex items-center gap-2">
                {country && <CountryFlag code={country} className="text-[14px]" />}
                <select
                  className="rd-input !w-auto !py-1 !px-2 !text-[12px]"
                  value={country}
                  onChange={(e) => {
                    setCountryTouched(true);
                    setCountry(e.target.value);
                  }}
                >
                  <option value="">未设置</option>
                  {ALL_COUNTRY_PRESETS.map((c) => (
                    <option key={c.code} value={c.code}>
                      {countryTextFlag(c.code)} {c.name} ({c.code})
                    </option>
                  ))}
                  {country && !ALL_COUNTRY_PRESETS.some((c) => c.code === country) && (
                    <option value={country}>{country}</option>
                  )}
                </select>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PRIMARY_COUNTRY_PRESETS.map((preset) => {
                const active = country === preset.code;
                return (
                  <button
                    key={preset.code}
                    type="button"
                    onClick={() => {
                      setCountryTouched(true);
                      setCountry(preset.code);
                    }}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                    }}
                    className="inline-flex items-center gap-1.5 rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer"
                  >
                    <CountryFlag code={preset.code} flag={preset.flag} />
                    <span>{preset.name}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => {
                  setCountryTouched(true);
                  setCountry('');
                }}
                style={{
                  backgroundColor: country === '' ? 'var(--bg-muted)' : 'var(--bg-surface)',
                  borderColor: country === '' ? 'var(--border-strong)' : 'var(--border)',
                  color: 'var(--text-secondary)',
                }}
                className="rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] transition-colors cursor-pointer"
              >
                未设置
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                城市 / 机房标识（可选）
              </label>
              <input
                className="rd-input"
                placeholder="例如 HKG / Tokyo / Frankfurt"
                value={region}
                onChange={(e) => setRegion(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                线路标签
              </label>
              <input
                className="rd-input"
                placeholder="例如 IEPL / HKIX / BGP"
                value={lineTag}
                onChange={(e) => setLineTag(e.target.value)}
              />
            </div>
          </div>

          {/* IX Entry <-> Exit Pairing Section */}
          {(role === 'entry' || role === 'exit') && (
            <div
              style={{
                borderColor:
                  pairedIxNodeIds.length > 0 ? 'var(--accent)' : 'var(--border)',
                backgroundColor: 'var(--bg-canvas)',
              }}
              className="rounded-[var(--r-sm)] border p-3.5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Link2
                    className="h-4 w-4 shrink-0 text-[var(--accent)]"
                    strokeWidth={1.75}
                  />
                  <div>
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {role === 'entry' ? '配对联通的 IX 出口节点' : '配对允许连入的前置入口节点'}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      {role === 'entry'
                        ? '严格模式：新建 IX 专线规则选择本入口时，仅展示下方已勾选的 IX 出口'
                        : '勾选可直连到本 IX 出口的前置入口，双向同步生效'}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Badge tone={pairedIxNodeIds.length > 0 ? 'accent' : 'warn'}>
                    已配对 {pairedIxNodeIds.length} 台
                  </Badge>
                  {pairCandidates.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          setPairedIxNodeIds((prev) =>
                            Array.from(
                              new Set([...prev, ...pairCandidates.map((n) => n.id)]),
                            ).sort((a, b) => a - b),
                          )
                        }
                        className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        onClick={() => setPairedIxNodeIds([])}
                        className="rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        清空
                      </button>
                    </>
                  )}
                </div>
              </div>

              {allNodes.filter((n) => n.role === (role === 'entry' ? 'exit' : 'entry')).length ===
              0 ? (
                <p className="text-[12px] text-[var(--text-muted)]">
                  {role === 'entry'
                    ? '当前还没有「IX 出口」节点，可先保存本节点，待添加 IX 出口后再在「IX 配对管理」中关联。'
                    : '当前还没有「前置入口」节点，可先保存本节点，待添加前置入口后再在「IX 配对管理」中关联。'}
                </p>
              ) : (
                <>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <input
                      className="rd-input !h-8 !pl-8 !text-[12px]"
                      placeholder={
                        role === 'entry'
                          ? '按名称、IP 或地区搜索 IX 出口…'
                          : '按名称、IP 或地区搜索前置入口…'
                      }
                      value={pairSearch}
                      onChange={(e) => setPairSearch(e.target.value)}
                    />
                  </div>
                  <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pr-0.5">
                    {pairCandidates.length === 0 ? (
                      <div className="col-span-full py-3 text-center text-[12px] text-[var(--text-muted)]">
                        无匹配节点
                      </div>
                    ) : (
                      pairCandidates.map((cand) => {
                        const checked = pairedIxNodeIds.includes(cand.id);
                        const cCode = resolveNodeCountry(cand);
                        const addr =
                          role === 'entry'
                            ? cand.private_ip || cand.public_ip
                            : cand.public_ip || cand.private_ip;
                        return (
                          <label
                            key={cand.id}
                            style={{
                              backgroundColor: checked
                                ? 'var(--accent-soft)'
                                : 'var(--bg-surface)',
                              borderColor: checked ? 'var(--accent)' : 'var(--border)',
                            }}
                            className="flex items-start gap-2 rounded-[var(--r-sm)] border px-2.5 py-1.5 cursor-pointer transition-colors"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePairedIxNode(cand.id)}
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span
                                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                                  style={{
                                    backgroundColor: cand.online
                                      ? 'var(--ok)'
                                      : 'var(--border-strong)',
                                  }}
                                />
                                {cCode && <CountryFlag code={cCode} className="text-[11px]" />}
                                <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                                  {cand.name}
                                </span>
                              </span>
                              <span className="block truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                                {addr || `#${cand.id}`}
                              </span>
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Traffic Quota & Billing Cycle */}
          <div
            style={{
              borderColor:
                trafficQuotaCycle !== 'unlimited' ? 'var(--accent)' : 'var(--border)',
              backgroundColor: 'var(--bg-canvas)',
            }}
            className="rounded-[var(--r-sm)] border p-3.5 space-y-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                  节点流量额度控制
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)]">
                  基于宿主机网卡 RX/TX 统计并按账单周期自动循环重置（仅告警展示，不自动断流）
                </div>
              </div>
              {activeNode?.traffic_quota && activeNode.traffic_quota.cycle !== 'unlimited' && (
                <Badge tone="neutral" className="font-mono text-[11px]">
                  当前 {formatBytes(activeNode.traffic_quota.used_bytes)}
                  {activeNode.traffic_quota.usage_pct !== null
                    ? ` (${formatQuotaPct(activeNode.traffic_quota.usage_pct)})`
                    : ''}
                </Badge>
              )}
            </div>

            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1.5">
                计费周期
              </label>
              <div className="grid grid-cols-3 gap-2">
                {QUOTA_CYCLE_OPTIONS.map((opt) => {
                  const active = trafficQuotaCycle === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        setTrafficQuotaCycle(opt.value);
                        if (opt.value !== 'unlimited' && !trafficLimitInput.trim()) {
                          setTrafficLimitInput('1000');
                        }
                      }}
                      style={{
                        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                        borderColor: active ? 'var(--accent)' : 'var(--border)',
                        color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                      }}
                      className="rounded-[var(--r-sm)] border px-3 py-2 text-left transition-colors cursor-pointer"
                    >
                      <div className="text-[12.5px] font-medium">{opt.label}</div>
                      <div className="mt-0.5 text-[11px] opacity-80">{opt.hint}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {trafficQuotaCycle !== 'unlimited' && (
              <div className="space-y-3.5 pt-0.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      周期流量额度
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        step="any"
                        min="0.01"
                        className="rd-input min-w-0 flex-1 font-mono"
                        placeholder="例如 1000"
                        value={trafficLimitInput}
                        onChange={(e) => setTrafficLimitInput(e.target.value)}
                      />
                      <select
                        className="rd-input w-24 shrink-0 font-mono"
                        value={trafficLimitUnit}
                        onChange={(e) =>
                          setTrafficLimitUnit(e.target.value as 'GB' | 'TB')
                        }
                      >
                        <option value="GB">GB</option>
                        <option value="TB">TB</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      账单周期重置日（自动循环）
                    </label>
                    <div className="flex items-center gap-2">
                      {trafficQuotaCycle === 'yearly' && (
                        <select
                          className="rd-input min-w-0 flex-1 font-mono"
                          value={trafficResetMonth}
                          onChange={(e) => setTrafficResetMonth(Number(e.target.value))}
                        >
                          {Array.from({ length: 12 }, (_, idx) => idx + 1).map((m) => (
                            <option key={m} value={m}>
                              每年 {m} 月
                            </option>
                          ))}
                        </select>
                      )}
                      <select
                        className="rd-input min-w-0 flex-1 font-mono"
                        value={trafficResetDay}
                        onChange={(e) => setTrafficResetDay(Number(e.target.value))}
                      >
                        {Array.from({ length: 31 }, (_, idx) => idx + 1).map((day) => (
                          <option key={day} value={day}>
                            {trafficQuotaCycle === 'monthly' ? `每月 ${day} 日` : `${day} 日`}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1.5">
                    统计方式
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {COUNT_MODE_OPTIONS.map((opt) => {
                      const active = trafficCountMode === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setTrafficCountMode(opt.value)}
                          style={{
                            backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                            borderColor: active ? 'var(--accent)' : 'var(--border)',
                            color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                          }}
                          className="rounded-[var(--r-sm)] border px-2.5 py-2 text-left transition-colors cursor-pointer"
                        >
                          <div className="text-[12.5px] font-medium">{opt.label}</div>
                          <div className="mt-0.5 text-[11px] opacity-80">{opt.hint}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  若选择 29–31 日，遇到小月或平年 2 月会自动按月末最后一天（28/29/30 日）对齐重置；未升级的旧版节点端会自动回退使用面板转发累计估算。
                </p>

                {!activeNode ? (
                  <div
                    style={{ borderColor: 'var(--border)' }}
                    className="border-t pt-3"
                  >
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      初始已用流量（可选，用于月中接入节点对齐账单）
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        step="any"
                        min="0"
                        className="rd-input min-w-0 flex-1 font-mono"
                        placeholder="留空默认从 0 开始"
                        value={initialUsedInput}
                        onChange={(e) => setInitialUsedInput(e.target.value)}
                      />
                      <select
                        className="rd-input w-24 shrink-0 font-mono"
                        value={initialUsedUnit}
                        onChange={(e) =>
                          setInitialUsedUnit(e.target.value as 'GB' | 'TB')
                        }
                      >
                        <option value="GB">GB</option>
                        <option value="TB">TB</option>
                      </select>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{ borderColor: 'var(--border)' }}
                    className="space-y-2 border-t pt-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2 cursor-pointer text-[12px] font-medium text-[var(--text-primary)]">
                        <input
                          type="checkbox"
                          checked={calibrateUsed}
                          onChange={(e) => setCalibrateUsed(e.target.checked)}
                          className="h-3.5 w-3.5 accent-[var(--accent)]"
                        />
                        手动校准本周期已用流量
                      </label>
                      {activeNode.traffic_quota.cycle_start &&
                        activeNode.traffic_quota.cycle_end && (
                          <span className="font-mono text-[11px] text-[var(--text-muted)]">
                            周期 {activeNode.traffic_quota.cycle_start} ~{' '}
                            {activeNode.traffic_quota.cycle_end}
                          </span>
                        )}
                    </div>

                    {calibrateUsed && (
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          step="any"
                          min="0"
                          className="rd-input min-w-0 flex-1 font-mono"
                          placeholder="0"
                          value={calibrateUsedInput}
                          onChange={(e) => setCalibrateUsedInput(e.target.value)}
                        />
                        <select
                          className="rd-input w-24 shrink-0 font-mono"
                          value={calibrateUsedUnit}
                          onChange={(e) =>
                            setCalibrateUsedUnit(e.target.value as 'GB' | 'TB')
                          }
                        >
                          <option value="GB">GB</option>
                          <option value="TB">TB</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => {
                            setCalibrateUsedInput('0');
                            setCalibrateUsedUnit('GB');
                          }}
                          className="rd-btn-secondary shrink-0 px-2.5 text-[12px]"
                        >
                          清零本周期
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Native Edge Reverse Proxy Node Opt-in */}
          {(() => {
            const hp = Number(edgeHttpPort.trim() || '80');
            const sp = Number(edgeHttpsPort.trim() || '443');
            const portConflicts = edgeEnabled
              ? detectEdgePortConflicts(hp, sp, activeNode?.landing_protocols)
              : [];
            const isRecommended = role === 'overseas_direct';
            return (
              <div
                className="rounded-[var(--r-md)] border p-3.5 space-y-3"
                style={{
                  borderColor: edgeEnabled
                    ? 'color-mix(in srgb, var(--accent) 42%, var(--border))'
                    : isRecommended
                      ? 'color-mix(in srgb, var(--accent) 26%, var(--border))'
                      : 'var(--border)',
                  backgroundColor: edgeEnabled
                    ? 'var(--accent-soft)'
                    : 'var(--bg-well)',
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Globe className="h-3.5 w-3.5 text-[var(--accent-soft-fg)]" strokeWidth={1.8} />
                      <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                        边缘反代节点 (Edge)
                      </span>
                      {isRecommended && <Badge tone="accent">海外直连机推荐</Badge>}
                      {edgeEnabled && edgeRegion && (
                        <Badge tone="ok">{edgeRegionLabel(edgeRegion)}</Badge>
                      )}
                    </div>
                    <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                      内置纯 Rust L7 HTTP/HTTPS 反代引擎（TLS/SNI 热加载、WebSocket、Basic Auth），无需额外安装 OpenFlare。
                    </p>
                  </div>
                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 select-none">
                    <input
                      type="checkbox"
                      checked={edgeEnabled}
                      onChange={(ev) => {
                        const checked = ev.target.checked;
                        setEdgeEnabled(checked);
                        if (checked && !edgeRegion) {
                          setEdgeRegion(inferEdgeRegionFromCountry(country));
                        }
                      }}
                      className="h-4 w-4 accent-[var(--accent)]"
                    />
                    <span className="text-[12px] font-medium text-[var(--text-primary)]">
                      启用
                    </span>
                  </label>
                </div>

                {edgeEnabled && (
                  <div className="space-y-3 pt-1">
                    <div>
                      <div className="mb-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
                        所属边缘区域
                      </div>
                      <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
                        {EDGE_REGIONS.map((r) => {
                          const active = edgeRegion === r.value;
                          return (
                            <button
                              key={r.value}
                              type="button"
                              onClick={() => setEdgeRegion(r.value)}
                              className="rounded-[var(--r-sm)] border px-2 py-1.5 text-[12px] font-medium transition-colors"
                              style={{
                                borderColor: active
                                  ? 'var(--accent)'
                                  : 'var(--border)',
                                backgroundColor: active
                                  ? 'var(--bg-surface)'
                                  : 'transparent',
                                color: active
                                  ? 'var(--accent-soft-fg)'
                                  : 'var(--text-secondary)',
                              }}
                            >
                              {r.label}
                              <span className="ml-1 font-mono text-[10px] opacity-70">
                                {r.code}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                          HTTP 监听端口
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={edgeHttpPort}
                          onChange={(e) => setEdgeHttpPort(e.target.value)}
                          className="rd-input font-mono"
                          placeholder="80"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                          HTTPS 监听端口
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={edgeHttpsPort}
                          onChange={(e) => setEdgeHttpsPort(e.target.value)}
                          className="rd-input font-mono"
                          placeholder="443"
                        />
                      </div>
                    </div>

                    {portConflicts.length > 0 && (
                      <div
                        className="flex items-start gap-2 rounded-[var(--r-sm)] border px-2.5 py-2 text-[11.5px]"
                        style={{
                          borderColor: 'color-mix(in srgb, var(--warn) 38%, transparent)',
                          backgroundColor: 'var(--warn-soft)',
                          color: 'var(--warn-soft-fg)',
                        }}
                      >
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                        <div className="space-y-0.5">
                          {portConflicts.map((w) => (
                            <div key={w}>{w}</div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {/* TCP Congestion Control (BBR / Qdisc) & Buffer Tuning */}
          {(() => {
            const liveTcp = activeNode?.tcp_state ?? null;
            const liveBadge = formatTcpStateBadge(liveTcp);
            const recommendedProfile = recommendedBufferProfileForRole(role);
            const ccOptions = buildCcSelectOptions(
              liveTcp?.available_cc,
              tcpTuning.congestion_control,
            );
            const canApplyNow = Boolean(
              activeNode &&
                activeNode.online &&
                activeNode.ws_connected !== false &&
                !disableTerminal &&
                !activeNode.terminal_disabled &&
                nodeSupportsTcpTuning(activeNode.node_version),
            );
            const activePreset = TCP_TUNING_PRESETS.find(
              (p) =>
                p.qdisc === tcpTuning.qdisc &&
                p.congestion_control === tcpTuning.congestion_control,
            );

            return (
              <div
                style={{
                  borderColor:
                    tcpTuning.qdisc === 'fq' && tcpTuning.congestion_control === 'bbr'
                      ? 'var(--accent)'
                      : 'var(--border)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
                className="rounded-[var(--r-sm)] border p-3.5 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <Gauge
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                      strokeWidth={1.75}
                    />
                    <div>
                      <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                        TCP 拥塞控制与缓冲调优（BBR / Qdisc）
                      </div>
                      <div className="text-[11.5px] text-[var(--text-muted)]">
                        默认自动选中 <code className="font-mono">fq + bbr</code> 并按节点角色推荐缓冲窗口；写入独立{' '}
                        <code className="font-mono">/etc/sysctl.d/99-conduit-deck-tcp.conf</code> 安全持久化
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {liveBadge ? (
                      <Badge tone={liveBadge.tone} className="font-mono">
                        当前: {liveBadge.label}
                      </Badge>
                    ) : activeNode ? (
                      <Badge tone="neutral">未上报内核状态</Badge>
                    ) : null}
                    {activeNode && (
                      <button
                        type="button"
                        disabled={!canApplyNow || applyingTcp}
                        onClick={handleApplyTcpNow}
                        title={
                          !activeNode.online
                            ? '节点离线，保存后上线会自动应用'
                            : disableTerminal || activeNode.terminal_disabled
                              ? '节点已启用 DISABLE_TERMINAL 安全隔离，禁止远程调优'
                              : !nodeSupportsTcpTuning(activeNode.node_version)
                                ? '节点版本低于 v1.7.0，请先一键远程升级节点端'
                                : '保存配置并立即下发到该节点生效'
                        }
                        className="rd-btn-secondary !py-1 !px-2.5 !text-[12px]"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${applyingTcp ? 'animate-spin' : ''}`}
                          strokeWidth={1.75}
                        />
                        {applyingTcp ? '应用中...' : '立即应用到节点'}
                      </button>
                    )}
                  </div>
                </div>

                {liveTcp && (
                  <div
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border)',
                    }}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[var(--r-sm)] border px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-secondary)]"
                  >
                    <span>
                      内核: <strong className="text-[var(--text-primary)]">{liveTcp.kernel_version || '—'}</strong>
                    </span>
                    <span>
                      缓冲上限: <strong className="text-[var(--text-primary)]">rmem {formatTcpBufferBytes(liveTcp.rmem_max)} / wmem {formatTcpBufferBytes(liveTcp.wmem_max)}</strong>
                    </span>
                    {liveTcp.available_cc.length > 0 && (
                      <span>
                        可用算法: <strong className="text-[var(--text-primary)]">{liveTcp.available_cc.join(', ')}</strong>
                      </span>
                    )}
                  </div>
                )}

                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                    快捷拥塞组合预设
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {TCP_TUNING_PRESETS.map((preset) => {
                      const active = activePreset?.id === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() =>
                            setTcpTuning((prev) => ({
                              ...prev,
                              qdisc: preset.qdisc,
                              congestion_control: preset.congestion_control,
                              buffer_profile:
                                preset.id === 'keep'
                                  ? 'keep'
                                  : prev.buffer_profile === 'keep'
                                    ? recommendedProfile
                                    : prev.buffer_profile,
                            }))
                          }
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
                          className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] font-mono font-medium transition-colors cursor-pointer"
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

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      队列调度器（default_qdisc）
                    </label>
                    <select
                      className="rd-input font-mono text-[12.5px]"
                      value={tcpTuning.qdisc}
                      onChange={(e) =>
                        setTcpTuning((prev) => ({ ...prev, qdisc: e.target.value }))
                      }
                    >
                      {TCP_QDISC_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      拥塞控制算法（tcp_congestion_control）
                    </label>
                    <select
                      className="rd-input font-mono text-[12.5px]"
                      value={tcpTuning.congestion_control}
                      onChange={(e) =>
                        setTcpTuning((prev) => ({
                          ...prev,
                          congestion_control: e.target.value,
                        }))
                      }
                    >
                      {ccOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                      TCP 缓冲窗口预设（rmem / wmem / mtu_probing）
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)]">
                      当前角色推荐：{recommendedProfile === 'high_bdp' ? '跨洋高 BDP (32 MB)' : '中转均衡 (16 MB)'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {TCP_BUFFER_PROFILE_OPTIONS.map((opt) => {
                      const active = tcpTuning.buffer_profile === opt.value;
                      const isRec = opt.value === recommendedProfile;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            setBufferProfileTouched(true);
                            setTcpTuning((prev) => ({
                              ...prev,
                              buffer_profile: opt.value,
                            }));
                          }}
                          style={{
                            backgroundColor: active
                              ? 'var(--accent-soft)'
                              : 'var(--bg-surface)',
                            borderColor: active ? 'var(--accent)' : 'var(--border)',
                            color: active
                              ? 'var(--accent-soft-fg)'
                              : 'var(--text-primary)',
                          }}
                          className="rounded-[var(--r-sm)] border px-2.5 py-2 text-left transition-colors cursor-pointer"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[12.5px] font-medium">
                              {opt.label}{' '}
                              <span className="font-mono text-[11px] opacity-85">
                                {opt.sizeTag}
                              </span>
                            </span>
                            {isRec && (
                              <Badge tone="ok" className="!text-[10px] !px-1.5 !py-0">
                                推荐
                              </Badge>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] opacity-80 leading-snug">
                            {opt.hint}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {tcpFeedback && (
                  <div
                    style={{
                      backgroundColor:
                        tcpFeedback.tone === 'ok' ? 'var(--ok-soft)' : 'var(--err-soft)',
                      color:
                        tcpFeedback.tone === 'ok'
                          ? 'var(--ok-soft-fg)'
                          : 'var(--err-soft-fg)',
                      borderColor:
                        tcpFeedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
                    }}
                    className="rounded-[var(--r-sm)] border px-2.5 py-1.5 text-[12px]"
                  >
                    {tcpFeedback.text}
                  </div>
                )}

                {activeNode &&
                  activeNode.online &&
                  !nodeSupportsTcpTuning(activeNode.node_version) && (
                    <div
                      style={{
                        backgroundColor: 'var(--warn-soft)',
                        borderColor: 'var(--warn)',
                        color: 'var(--warn-soft-fg)',
                      }}
                      className="flex items-start gap-2 rounded-[var(--r-sm)] border px-2.5 py-2 text-[11.5px]"
                    >
                      <AlertTriangle
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        strokeWidth={1.75}
                      />
                      <span>
                        节点当前版本为{' '}
                        <code className="font-mono">
                          {activeNode.node_version
                            ? `v${activeNode.node_version.replace(/^[vV]/, '')}`
                            : '未知'}
                        </code>
                        （低于 <code className="font-mono">v1.7.0</code>），配置会先保存，待到「节点管理 → 一键远程升级」后即可自动生效并上报实时 BBR 状态。
                      </span>
                    </div>
                  )}
              </div>
            );
          })()}

          {/* PO Intranet Control-Plane Proxy Settings */}
          <div
            style={{
              borderColor: isPoIntranet ? 'var(--accent)' : 'var(--border)',
              backgroundColor: 'var(--bg-canvas)',
            }}
            className="rounded-[var(--r-sm)] border p-3.5 space-y-3"
          >
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={isPoIntranet}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setIsPoIntranet(checked);
                  if (checked) {
                    if (!proxyProtocol) setProxyProtocol('socks5');
                    if (!proxyPort.trim()) {
                      setProxyPort(proxyProtocol === 'http' ? '8080' : '1080');
                    }
                  }
                }}
                className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              />
              <span>
                <span className="block text-[12.5px] font-semibold text-[var(--text-primary)]">
                  是否为 PO 内网机（无外网，需经代理上报管理）
                </span>
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  适用于无法直连公网面板的内网前置机，通过正向代理与面板通信并生成 env.sh 持久化配置。
                </span>
              </span>
            </label>

            {isPoIntranet && (
              <div className="space-y-3 pt-1">
                <div>
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                    代理协议
                  </label>
                  <select
                    className="rd-input"
                    value={proxyProtocol || 'socks5'}
                    onChange={(e) => {
                      const nextProto = e.target.value as ProxyProtocol;
                      setProxyProtocol(nextProto);
                      if (!proxyPort.trim() || proxyPort === '1080' || proxyPort === '8080') {
                        setProxyPort(nextProto === 'http' ? '8080' : '1080');
                      }
                    }}
                  >
                    <option value="socks5">SOCKS5（推荐，远程 DNS 解析）</option>
                    <option value="http">HTTP 代理（CONNECT 隧道）</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                    代理服务器 IP / 端口
                  </label>
                  <div className="flex items-center gap-2.5">
                    <input
                      className="rd-input min-w-0 flex-1 font-mono"
                      placeholder="例如 43.135.88.125"
                      value={proxyHost}
                      onChange={(e) => setProxyHost(e.target.value)}
                    />
                    <input
                      type="number"
                      className="rd-input w-28 shrink-0 font-mono"
                      placeholder="1080"
                      value={proxyPort}
                      onChange={(e) => setProxyPort(e.target.value)}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      用户名（可选）
                    </label>
                    <input
                      className="rd-input font-mono"
                      placeholder="无认证可留空"
                      value={proxyUsername}
                      onChange={(e) => setProxyUsername(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      密码（可选）
                    </label>
                    <input
                      type="password"
                      className="rd-input font-mono"
                      placeholder="无认证可留空"
                      value={proxyPassword}
                      onChange={(e) => setProxyPassword(e.target.value)}
                    />
                  </div>
                </div>

                <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  <code className="font-mono">install.sh</code> 会自动写入{' '}
                  <code className="font-mono">{`/opt/${serviceName}/env.sh`}</code>；仅节点状态上报与 WebSocket 配置同步走此代理，专线转发流量不受影响。若使用 Shadowsocks (SS)，可先在本机运行{' '}
                  <code className="font-mono">sslocal</code> 暴露本地 SOCKS5 端口后，此处协议选 SOCKS5 并填写{' '}
                  <code className="font-mono">127.0.0.1</code> 与本地端口。
                </p>
              </div>
            )}
          </div>

          {/* Security Hardening: Disable Remote Terminal */}
          <div
            style={{
              borderColor: disableTerminal ? 'var(--warn)' : 'var(--border)',
              backgroundColor: 'var(--bg-canvas)',
            }}
            className="rounded-[var(--r-sm)] border p-3.5"
          >
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={disableTerminal}
                onChange={(e) => setDisableTerminal(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              />
              <span>
                <span className="block text-[12.5px] font-semibold text-[var(--text-primary)]">
                  禁用远程 Web 终端（DISABLE_TERMINAL 安全隔离）
                </span>
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  开启后安装命令将附加 <code className="font-mono">--disable-terminal</code>，节点端彻底拒绝创建 PTY Shell，仅保留零拷贝转发与 TCP/UDP 探测；后续升级需经 SSH 手动执行。
                </span>
              </span>
            </label>
          </div>

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              备注
            </label>
            <input
              className="rd-input"
              placeholder="可选：机房 / 运营商 / 路由说明"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
            />
          </div>

          {localNode && (
            <div
              style={{ borderColor: 'var(--border)' }}
              className="space-y-4 border-t pt-4"
            >
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    上报网卡 IPv4（供规则按出站 IP 精确绑定）
                  </span>
                  <Badge tone={localNode.online ? 'ok' : 'neutral'}>
                    {localNode.online ? '在线上报中' : '离线'}
                  </Badge>
                </div>
                {localNode.interfaces.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {localNode.interfaces.map((iface) => (
                      <span
                        key={`${iface.name}-${iface.ipv4}`}
                        style={{
                          backgroundColor: 'var(--bg-muted)',
                          borderColor: 'var(--border)',
                        }}
                        className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] border px-2 py-1 text-[12px] font-mono"
                      >
                        <span className="text-[var(--text-muted)]">{iface.name}</span>
                        <span className="text-[var(--text-primary)]">{iface.ipv4}</span>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-[12px] text-[var(--text-muted)]">
                    节点尚未上报网卡信息，上线后会自动列在这里。
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                    <Terminal className="h-3.5 w-3.5" strokeWidth={1.75} />
                    节点启动命令{activeProxyUrl ? '（含 PO 内网管理代理）' : ''}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setConfirmRotate(true)}
                      className="inline-flex items-center gap-1 rounded-[var(--r-sm)] px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" strokeWidth={1.75} />
                      轮换 Token
                    </button>
                    <CopyButton value={deploySnippet} label="复制命令" />
                  </div>
                </div>
                <pre
                  style={{
                    backgroundColor: 'var(--bg-muted)',
                    borderColor: 'var(--border)',
                  }}
                  className="overflow-x-auto rounded-[var(--r-sm)] border p-3 text-[12px] leading-relaxed font-mono text-[var(--text-primary)]"
                >
                  {deploySnippet}
                </pre>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    节点卸载命令（{serviceName}）
                  </span>
                  <CopyButton value={uninstallSnippet} label="复制卸载命令" />
                </div>
                <pre
                  style={{
                    backgroundColor: 'var(--bg-muted)',
                    borderColor: 'var(--border)',
                  }}
                  className="overflow-x-auto rounded-[var(--r-sm)] border p-3 text-[12px] leading-relaxed font-mono text-[var(--text-primary)]"
                >
                  {uninstallSnippet}
                </pre>
                <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                  纯本地清理，适用于无外网 PO 内网节点；仅移除 <code>{serviceName}</code>（<code>/opt/{serviceName}</code>），不影响同机其他角色。
                </p>
              </div>
            </div>
          )}
        </form>
      </Drawer>

      <ConfirmDialog
        open={confirmRotate}
        title="轮换节点 Token？"
        description="轮换后旧 Token 将立刻失效，原运行中的节点需要更新 NODE_TOKEN 并重启才能继续拉取新配置。"
        confirmLabel="确认轮换"
        danger={false}
        busy={rotating}
        onConfirm={handleRotateToken}
        onCancel={() => setConfirmRotate(false)}
      />
    </>
  );
}
