import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Globe,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  AcmeSettingsView,
  EdgeOverviewResponse,
  EdgeRegion,
  EdgeSiteView,
  EdgeTlsCertView,
  EdgeWafEvent,
  NodeView,
} from '../api/types';
import { ACME_DNS_PROVIDER_LIST } from '../utils/acmeProviders';
import {
  EDGE_REGIONS,
  countActiveWafFeatures,
  detectEdgePortConflicts,
  edgeRegionLabel,
  formatDnsSyncStatus,
  formatEdgeCertStatus,
  formatWafActionBadge,
  formatWafRuleLabel,
  inferEdgeRegionFromCountry,
} from '../utils/edge';
import { formatBytes, roleLabel } from '../utils/format';
import { EdgeSiteDrawer } from '../components/EdgeSiteDrawer';
import {
  Badge,
  ConfirmDialog,
  Drawer,
  EmptyState,
  PageHeader,
  PanelHeader,
  StatusLed,
} from '../components/ui';

interface EdgePageProps {
  nodes: NodeView[];
  acmeSettings: AcmeSettingsView | null;
  onNodesChanged: () => void;
  onOpenSettings: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

type EdgeSubTab = 'sites' | 'nodes' | 'certs' | 'waf';

export function EdgePage({
  nodes,
  acmeSettings,
  onNodesChanged,
  onOpenSettings,
  onNotify,
}: EdgePageProps) {
  const [subTab, setSubTab] = useState<EdgeSubTab>('sites');
  const [overview, setOverview] = useState<EdgeOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [siteSearch, setSiteSearch] = useState('');
  const [syncingSiteId, setSyncingSiteId] = useState<number | null>(null);

  const [siteDrawerOpen, setSiteDrawerOpen] = useState(false);
  const [editingSite, setEditingSite] = useState<EdgeSiteView | null>(null);
  const [deletingSite, setDeletingSite] = useState<EdgeSiteView | null>(null);
  const [busyDelete, setBusyDelete] = useState(false);

  // Node edge quick editor
  const [editingEdgeNode, setEditingEdgeNode] = useState<NodeView | null>(null);
  const [nodeEdgeEnabled, setNodeEdgeEnabled] = useState(false);
  const [nodeEdgeRegion, setNodeEdgeRegion] = useState<EdgeRegion | null>(null);
  const [nodeEdgeHttp, setNodeEdgeHttp] = useState('80');
  const [nodeEdgeHttps, setNodeEdgeHttps] = useState('443');
  const [savingEdgeNode, setSavingEdgeNode] = useState(false);

  // Cert issue / manual upload drawers
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueDomain, setIssueDomain] = useState('');
  const [issueProvider, setIssueProvider] = useState('');
  const [issueIncludeApex, setIssueIncludeApex] = useState(true);
  const [issuing, setIssuing] = useState(false);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadDomain, setUploadDomain] = useState('');
  const [uploadCertPem, setUploadCertPem] = useState('');
  const [uploadKeyPem, setUploadKeyPem] = useState('');
  const [uploading, setUploading] = useState(false);

  const [renewingCertId, setRenewingCertId] = useState<number | null>(null);
  const [deletingCert, setDeletingCert] = useState<EdgeTlsCertView | null>(null);

  const [wafEvents, setWafEvents] = useState<EdgeWafEvent[]>([]);
  const [wafLoading, setWafLoading] = useState(false);
  const [wafSiteFilter, setWafSiteFilter] = useState<number | ''>('');
  const [confirmClearWaf, setConfirmClearWaf] = useState(false);

  const fetchEdge = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api.edgeOverview();
        setOverview(res);
      } catch (err) {
        if (!silent) {
          onNotify('err', err instanceof Error ? err.message : '加载边缘反代数据失败');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    fetchEdge();
    const timer = setInterval(() => fetchEdge(true), 8000);
    return () => clearInterval(timer);
  }, [fetchEdge]);

  const fetchWafEvents = useCallback(
    async (silent = false) => {
      if (!silent) setWafLoading(true);
      try {
        const list = await api.listEdgeWafEvents({
          site_id: wafSiteFilter === '' ? undefined : wafSiteFilter,
          limit: 150,
        });
        setWafEvents(list);
      } catch (err) {
        if (!silent) {
          onNotify('err', err instanceof Error ? err.message : '加载 WAF 日志失败');
        }
      } finally {
        if (!silent) setWafLoading(false);
      }
    },
    [wafSiteFilter, onNotify],
  );

  useEffect(() => {
    if (subTab !== 'waf') return;
    fetchWafEvents();
    const timer = setInterval(() => fetchWafEvents(true), 8000);
    return () => clearInterval(timer);
  }, [subTab, fetchWafEvents]);

  const handleClearWafEvents = async () => {
    setBusyDelete(true);
    try {
      await api.clearEdgeWafEvents(wafSiteFilter === '' ? undefined : wafSiteFilter);
      onNotify('ok', '已清空 WAF 日志');
      setConfirmClearWaf(false);
      fetchWafEvents(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '清空 WAF 日志失败');
    } finally {
      setBusyDelete(false);
    }
  };

  useEffect(() => {
    if (!issueProvider && acmeSettings?.provider) {
      setIssueProvider(acmeSettings.provider);
    }
  }, [acmeSettings, issueProvider]);

  const sites = overview?.sites ?? [];
  const certs = overview?.certs ?? [];
  const cfConfigured = Boolean(overview?.cf_dns_configured);

  const filteredSites = useMemo(() => {
    const q = siteSearch.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter((s) => {
      const hay = `${s.name} ${s.domains.join(' ')} ${s.origin_url} ${s.remark}`.toLowerCase();
      return q.split(/\s+/).every((tok) => hay.includes(tok));
    });
  }, [sites, siteSearch]);

  const eligibleUnassignedNodes = useMemo(
    () =>
      nodes
        .filter((n) => !n.edge_enabled && n.role === 'overseas_direct')
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    [nodes],
  );

  const openEdgeNodeEditor = (node: NodeView, forceEnable = false) => {
    setEditingEdgeNode(node);
    setNodeEdgeEnabled(forceEnable ? true : Boolean(node.edge_enabled));
    setNodeEdgeRegion(
      node.edge_region ?? inferEdgeRegionFromCountry(node.country) ?? 'jp',
    );
    setNodeEdgeHttp(String(node.edge_http_port || 80));
    setNodeEdgeHttps(String(node.edge_https_port || 443));
  };

  const handleSaveEdgeNode = async () => {
    if (!editingEdgeNode) return;
    const httpPort = Number(nodeEdgeHttp.trim() || '80');
    const httpsPort = Number(nodeEdgeHttps.trim() || '443');
    if (nodeEdgeEnabled) {
      if (!nodeEdgeRegion) {
        onNotify('err', '请选择所属边缘区域');
        return;
      }
      if (httpPort === httpsPort) {
        onNotify('err', 'HTTP 与 HTTPS 端口不能相同');
        return;
      }
    }
    setSavingEdgeNode(true);
    try {
      const res = await api.updateEdgeNode(editingEdgeNode.id, {
        edge_enabled: nodeEdgeEnabled,
        edge_region: nodeEdgeRegion,
        edge_http_port: httpPort,
        edge_https_port: httpsPort,
      });
      if (res.warnings && res.warnings.length > 0) {
        onNotify('err', `已保存，但存在端口冲突提示：${res.warnings.join('；')}`);
      } else {
        onNotify(
          'ok',
          nodeEdgeEnabled
            ? `已启用「${res.node.name}」为 ${edgeRegionLabel(res.node.edge_region)} 边缘节点`
            : `已关闭「${res.node.name}」的边缘角色`,
        );
      }
      setEditingEdgeNode(null);
      onNodesChanged();
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '更新边缘节点失败');
    } finally {
      setSavingEdgeNode(false);
    }
  };

  const handleToggleSite = async (site: EdgeSiteView) => {
    try {
      const updated = await api.toggleEdgeSite(site.id);
      onNotify('ok', `站点「${updated.name}」已${updated.enabled ? '启用' : '停用'}`);
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '切换站点状态失败');
    }
  };

  const handleSyncDns = async (site: EdgeSiteView) => {
    setSyncingSiteId(site.id);
    try {
      const updated = await api.syncEdgeSiteDns(site.id);
      onNotify(
        updated.dns_sync_status === 'degraded' ? 'err' : 'ok',
        updated.dns_sync_status === 'degraded'
          ? updated.dns_last_error || '暂无健康节点，已保留原记录'
          : `站点「${updated.name}」DNS 已同步 (${updated.dns_synced_ips.length} 条 IP)`,
      );
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '同步 DNS 失败');
    } finally {
      setSyncingSiteId(null);
    }
  };

  const handleDeleteSite = async () => {
    if (!deletingSite) return;
    setBusyDelete(true);
    try {
      await api.deleteEdgeSite(deletingSite.id);
      onNotify('ok', `已删除站点「${deletingSite.name}」`);
      setDeletingSite(null);
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '删除站点失败');
    } finally {
      setBusyDelete(false);
    }
  };

  const handleIssueCert = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issueDomain.trim()) {
      onNotify('err', '请输入域名');
      return;
    }
    setIssuing(true);
    try {
      const cert = await api.issueEdgeCert({
        domain: issueDomain.trim(),
        dns_provider: issueProvider || acmeSettings?.provider || 'dns_cf',
        include_apex: issueIncludeApex,
      });
      onNotify('ok', `证书 ${cert.domain} 签发成功并已推送到边缘节点`);
      setIssueOpen(false);
      setIssueDomain('');
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '签发证书失败');
      fetchEdge(true);
    } finally {
      setIssuing(false);
    }
  };

  const handleUploadCert = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadDomain.trim() || !uploadCertPem.trim() || !uploadKeyPem.trim()) {
      onNotify('err', '请填写域名、证书 PEM 与私钥 PEM');
      return;
    }
    setUploading(true);
    try {
      const cert = await api.uploadEdgeCert({
        domain: uploadDomain.trim(),
        cert_pem: uploadCertPem.trim(),
        key_pem: uploadKeyPem.trim(),
      });
      onNotify('ok', `手动证书 ${cert.domain} 已上传并推送到边缘节点`);
      setUploadOpen(false);
      setUploadDomain('');
      setUploadCertPem('');
      setUploadKeyPem('');
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '上传证书失败');
    } finally {
      setUploading(false);
    }
  };

  const handleRenewCert = async (cert: EdgeTlsCertView) => {
    setRenewingCertId(cert.id);
    try {
      await api.renewEdgeCert(cert.id);
      onNotify('ok', `证书 ${cert.domain} 续期成功`);
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '续期证书失败');
      fetchEdge(true);
    } finally {
      setRenewingCertId(null);
    }
  };

  const handleDeleteCert = async () => {
    if (!deletingCert) return;
    setBusyDelete(true);
    try {
      await api.deleteEdgeCert(deletingCert.id);
      onNotify('ok', `已删除证书 ${deletingCert.domain}`);
      setDeletingCert(null);
      fetchEdge(true);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '删除证书失败');
    } finally {
      setBusyDelete(false);
    }
  };

  const nodeConflictWarnings = editingEdgeNode && nodeEdgeEnabled
    ? detectEdgePortConflicts(
        Number(nodeEdgeHttp.trim() || '80'),
        Number(nodeEdgeHttps.trim() || '443'),
        editingEdgeNode.landing_protocols,
      )
    : [];

  return (
    <div className="space-y-5">
      <PageHeader
        title="边缘反代"
        subtitle="ConduitDeck 自研 5 区域纯 Rust L7 边缘反代（日本 / 香港 / 新加坡 / 美国 / 欧洲），TLS 证书中心化签发并热推送。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => fetchEdge()}
              disabled={loading}
              className="rd-btn-secondary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
            <button
              type="button"
              onClick={() => setIssueOpen(true)}
              className="rd-btn-secondary"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              签发证书
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingSite(null);
                setSiteDrawerOpen(true);
              }}
              className="rd-btn-primary"
            >
              <Plus className="h-3.5 w-3.5" />
              新建站点
            </button>
          </div>
        }
      />

      {/* 5 Fixed Region Cards + Global KPIs */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
        {EDGE_REGIONS.map((meta) => {
          const summary = overview?.regions.find((r) => r.region === meta.value);
          const total = summary?.total_nodes ?? 0;
          const healthy = summary?.healthy_nodes ?? 0;
          const online = summary?.online_nodes ?? 0;
          const ledTone =
            total === 0 ? 'idle' : healthy > 0 ? 'ok' : online > 0 ? 'warn' : 'err';
          return (
            <button
              key={meta.value}
              type="button"
              onClick={() => setSubTab('nodes')}
              className="rd-surface rd-sheen p-3.5 text-left transition-colors hover:border-[var(--border-strong)]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                  <StatusLed tone={ledTone} />
                  {meta.label}
                </span>
                <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
                  {meta.code}
                </span>
              </div>
              <div className="mt-2.5 flex items-baseline gap-1.5 font-mono">
                <span className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {healthy}
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">/ {total} 健康</span>
              </div>
              <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                {online} 台在线
              </div>
            </button>
          );
        })}

        <div className="rd-surface rd-sheen p-3.5">
          <div className="text-[11px] font-mono uppercase tracking-[0.12em] text-[var(--text-muted)]">
            累计请求
          </div>
          <div className="mt-2.5 font-mono text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            {(overview?.total_requests ?? 0).toLocaleString()}
          </div>
          <div className="mt-1 text-[11px] text-[var(--text-muted)]">
            WAF 拦截 {(overview?.total_waf_blocked ?? 0).toLocaleString()} · 挑战{' '}
            {(overview?.total_waf_challenged ?? 0).toLocaleString()}
          </div>
        </div>

        <div className="rd-surface rd-sheen p-3.5">
          <div className="text-[11px] font-mono uppercase tracking-[0.12em] text-[var(--text-muted)]">
            累计出站
          </div>
          <div className="mt-2.5 font-mono text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            {formatBytes(overview?.total_bytes_out ?? 0)}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px]">
            <StatusLed tone={cfConfigured ? 'ok' : 'idle'} />
            <span className="text-[var(--text-muted)]">
              {cfConfigured ? 'CF DNS 已就绪' : 'CF DNS 未配置'}
            </span>
          </div>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="rd-seg">
          <button
            type="button"
            className={subTab === 'sites' ? 'is-active' : ''}
            onClick={() => setSubTab('sites')}
          >
            <Globe className="h-3.5 w-3.5" />
            反代站点 ({sites.length})
          </button>
          <button
            type="button"
            className={subTab === 'nodes' ? 'is-active' : ''}
            onClick={() => setSubTab('nodes')}
          >
            <Server className="h-3.5 w-3.5" />
            边缘节点 ({nodes.filter((n) => n.edge_enabled).length})
          </button>
          <button
            type="button"
            className={subTab === 'certs' ? 'is-active' : ''}
            onClick={() => setSubTab('certs')}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            TLS 证书 ({certs.length})
          </button>
          <button
            type="button"
            className={subTab === 'waf' ? 'is-active' : ''}
            onClick={() => setSubTab('waf')}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            WAF 拦截日志
          </button>
        </div>

        {subTab === 'sites' && (
          <input
            value={siteSearch}
            onChange={(e) => setSiteSearch(e.target.value)}
            placeholder="搜索域名 / 名称 / 源站..."
            className="rd-input w-full sm:w-[240px]"
          />
        )}
        {subTab === 'waf' && (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={wafSiteFilter}
              onChange={(e) =>
                setWafSiteFilter(e.target.value ? Number(e.target.value) : '')
              }
              className="rd-input w-auto min-w-[160px]"
            >
              <option value="">全部站点</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => fetchWafEvents()}
              disabled={wafLoading}
              className="rd-btn-secondary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${wafLoading ? 'animate-spin' : ''}`} />
              刷新
            </button>
            <button
              type="button"
              onClick={() => setConfirmClearWaf(true)}
              disabled={wafEvents.length === 0}
              className="rd-btn-secondary"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清空日志
            </button>
          </div>
        )}
        {subTab === 'certs' && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setUploadOpen(true)}
              className="rd-btn-secondary"
            >
              <Upload className="h-3.5 w-3.5" />
              上传 PEM 证书
            </button>
            <button
              type="button"
              onClick={() => setIssueOpen(true)}
              className="rd-btn-primary"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              ACME 签发
            </button>
          </div>
        )}
      </div>

      {/* Tab 1: Sites */}
      {subTab === 'sites' && (
        <div className="rd-surface rd-sheen overflow-hidden">
          {filteredSites.length === 0 ? (
            <EmptyState
              icon={<Globe className="h-5 w-5" />}
              title={sites.length === 0 ? '尚未配置反代站点' : '没有匹配的站点'}
              description="绑定域名、选择覆盖区域并填入源站 URL，保存后将热下发至对应区域的边缘节点。"
              action={
                <button
                  type="button"
                  onClick={() => {
                    setEditingSite(null);
                    setSiteDrawerOpen(true);
                  }}
                  className="rd-btn-primary"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建首个站点
                </button>
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="rd-table w-full text-left text-[12.5px]">
                <thead>
                  <tr>
                    <th>站点 / 域名</th>
                    <th>边缘区域</th>
                    <th>源站</th>
                    <th>TLS</th>
                    <th>CF DNS</th>
                    <th>流量 / 请求</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSites.map((site) => {
                    const certSt = formatEdgeCertStatus(site.cert_status);
                    const dnsSt = formatDnsSyncStatus(site.dns_sync_status);
                    return (
                      <tr key={site.id}>
                        <td className="min-w-[200px]">
                          <div className="flex items-center gap-2">
                            <StatusLed tone={site.enabled ? 'ok' : 'idle'} />
                            <span className="font-semibold text-[var(--text-primary)]">
                              {site.name}
                            </span>
                            {site.basic_auth_enabled && (
                              <Badge tone="neutral" title="已启用 Basic Auth">
                                <Lock className="h-2.5 w-2.5" />
                                Auth
                              </Badge>
                            )}
                            {(() => {
                              const n = countActiveWafFeatures(site.waf_config);
                              if (!site.waf_config?.enabled) return null;
                              const isObs = site.waf_config.mode === 'observe';
                              return (
                                <Badge
                                  tone={isObs ? 'warn' : 'ok'}
                                  title={`WAF 拦截 ${site.waf_blocked_total ?? 0} · 挑战 ${site.waf_challenged_total ?? 0} · 观察 ${site.waf_observed_total ?? 0}`}
                                >
                                  <ShieldAlert className="h-2.5 w-2.5" />
                                  {isObs ? `观察 ${n}` : `WAF ${n}`}
                                </Badge>
                              );
                            })()}
                          </div>
                          <div className="mt-1 flex flex-wrap gap-1 pl-4 font-mono text-[11px] text-[var(--text-muted)]">
                            {site.domains.map((d) => (
                              <span key={d}>{d}</span>
                            ))}
                          </div>
                        </td>
                        <td>
                          <div className="flex flex-wrap gap-1">
                            {site.regions.map((r) => (
                              <Badge key={r} tone="accent">
                                {edgeRegionLabel(r)}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="font-mono text-[11.5px] text-[var(--text-secondary)]">
                          <div>{site.origin_url}</div>
                          {site.origin_insecure_tls && (
                            <div className="text-[10.5px] text-[var(--warn-soft-fg)]">
                              跳过源站证书校验
                            </div>
                          )}
                        </td>
                        <td>
                          <Badge
                            tone={certSt.tone === 'muted' ? 'neutral' : certSt.tone}
                            title={site.cert_not_after ? `到期: ${site.cert_not_after}` : undefined}
                          >
                            {certSt.label}
                          </Badge>
                        </td>
                        <td>
                          <div className="flex items-center gap-1.5">
                            <Badge
                              tone={dnsSt.tone === 'muted' ? 'neutral' : dnsSt.tone}
                              title={
                                site.dns_last_error ||
                                (site.dns_synced_ips.length > 0
                                  ? `已同步 IP: ${site.dns_synced_ips.join(', ')}`
                                  : undefined)
                              }
                            >
                              {dnsSt.label}
                            </Badge>
                            {site.dns_sync_enabled && (
                              <button
                                type="button"
                                onClick={() => handleSyncDns(site)}
                                disabled={syncingSiteId === site.id}
                                title="立即同步 Cloudflare DNS"
                                className="rd-btn-icon h-6 w-6"
                              >
                                <RefreshCw
                                  className={`h-3 w-3 ${syncingSiteId === site.id ? 'animate-spin' : ''}`}
                                />
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="font-mono text-[11.5px]">
                          <div className="text-[var(--text-primary)]">
                            {site.requests_total.toLocaleString()} req ·{' '}
                            {formatBytes(site.bytes_out_total)}
                          </div>
                          <div className="text-[10.5px] text-[var(--text-muted)]">
                            2xx:{site.status_2xx_total} · 4xx:{site.status_4xx_total} · 5xx:
                            {site.status_5xx_total}
                          </div>
                        </td>
                        <td className="text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleToggleSite(site)}
                              className="rd-btn-secondary px-2 py-1 text-[11.5px]"
                            >
                              {site.enabled ? '停用' : '启用'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingSite(site);
                                setSiteDrawerOpen(true);
                              }}
                              className="rd-btn-icon"
                              title="编辑站点"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeletingSite(site)}
                              className="rd-btn-icon hover:text-[var(--err)]"
                              title="删除站点"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Edge Nodes grouped by 4 regions */}
      {subTab === 'nodes' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {EDGE_REGIONS.map((meta) => {
              const summary = overview?.regions.find((r) => r.region === meta.value);
              const regionNodes = summary?.nodes ?? [];
              return (
                <div key={meta.value} className="rd-surface rd-sheen overflow-hidden">
                  <div className="px-4 py-3 border-b border-[var(--border)]">
                    <PanelHeader
                      title={`${meta.label} · ${meta.code}`}
                      kicker={`${summary?.healthy_nodes ?? 0} / ${regionNodes.length} 台边缘引擎健康`}
                    />
                  </div>
                  <div className="p-3 space-y-2">
                    {regionNodes.length === 0 ? (
                      <div className="rounded-[var(--r-sm)] border border-dashed border-[var(--border)] px-3 py-5 text-center text-[12px] text-[var(--text-muted)]">
                        该区域暂无边缘节点，可在下方海外直连机中一键启用。
                      </div>
                    ) : (
                      regionNodes.map((n) => {
                        const es = n.edge_status;
                        const healthy = Boolean(
                          n.online && es?.running && (es.http_listening || es.https_listening),
                        );
                        return (
                          <div
                            key={n.id}
                            className="flex items-start justify-between gap-3 rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] p-3"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <StatusLed
                                  tone={!n.online ? 'err' : healthy ? 'ok' : 'warn'}
                                />
                                <span className="font-semibold text-[13px] text-[var(--text-primary)]">
                                  {n.name}
                                </span>
                                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                                  {n.public_ip || '无公网IP'}
                                </span>
                                <Badge tone="neutral">{roleLabel(n.role)}</Badge>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 pl-4 font-mono text-[11px] text-[var(--text-muted)]">
                                <span>
                                  HTTP:{n.edge_http_port || 80}{' '}
                                  {es?.http_listening ? '✓' : '—'}
                                </span>
                                <span>
                                  HTTPS:{n.edge_https_port || 443}{' '}
                                  {es?.https_listening ? '✓' : '—'}
                                </span>
                                <span>路由:{es?.active_routes ?? 0}</span>
                                <span>证书:{es?.loaded_certs ?? 0}</span>
                              </div>
                              {es?.last_error && (
                                <div className="pl-4 flex items-start gap-1 text-[11px] text-[var(--warn-soft-fg)]">
                                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                                  <span>{es.last_error}</span>
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => openEdgeNodeEditor(n)}
                              className="rd-btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
                            >
                              配置
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {eligibleUnassignedNodes.length > 0 && (
            <div className="rd-surface rd-sheen p-4 space-y-3">
              <PanelHeader
                title="可一键加入边缘的海外直连机"
                kicker="海外直连机尚未开启 Edge 引擎，点击即可配置区域与 80/443 端口"
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {eligibleUnassignedNodes.map((n) => {
                  const guessed = inferEdgeRegionFromCountry(n.country);
                  return (
                    <div
                      key={n.id}
                      className="flex items-center justify-between gap-2 rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <StatusLed tone={n.online ? 'ok' : 'idle'} />
                          <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {n.name}
                          </span>
                        </div>
                        <div className="pl-4 font-mono text-[11px] text-[var(--text-muted)]">
                          {n.public_ip || '无公网IP'}
                          {guessed ? ` · 建议 ${edgeRegionLabel(guessed)}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => openEdgeNodeEditor(n, true)}
                        className="rd-btn-primary shrink-0 px-2.5 py-1 text-[11.5px]"
                      >
                        设为边缘
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 3: TLS Certs */}
      {subTab === 'certs' && (
        <div className="rd-surface rd-sheen overflow-hidden">
          {certs.length === 0 ? (
            <EmptyState
              icon={<ShieldCheck className="h-5 w-5" />}
              title="暂无 TLS 证书"
              description="通过面板集中式 ACME DNS-01 自动签发并续期 Let's Encrypt EC-384 证书，或手动上传 PEM 证书。"
              action={
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setUploadOpen(true)}
                    className="rd-btn-secondary"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    上传 PEM
                  </button>
                  <button
                    type="button"
                    onClick={() => setIssueOpen(true)}
                    className="rd-btn-primary"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    ACME 签发
                  </button>
                </div>
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="rd-table w-full text-left text-[12.5px]">
                <thead>
                  <tr>
                    <th>证书域名</th>
                    <th>来源 / DNS 托管商</th>
                    <th>状态</th>
                    <th>到期时间</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {certs.map((c) => {
                    const st = formatEdgeCertStatus(c.status);
                    return (
                      <tr key={c.id}>
                        <td className="font-mono font-medium text-[var(--text-primary)]">
                          <div>{c.domain}</div>
                          {c.last_error && (
                            <div className="mt-1 max-w-[420px] truncate text-[11px] font-sans text-[var(--err-soft-fg)]" title={c.last_error}>
                              {c.last_error}
                            </div>
                          )}
                        </td>
                        <td>
                          <Badge tone="neutral">{c.dns_provider}</Badge>
                        </td>
                        <td>
                          <Badge tone={st.tone === 'muted' ? 'neutral' : st.tone}>
                            {st.label}
                          </Badge>
                        </td>
                        <td className="font-mono text-[11.5px] text-[var(--text-secondary)]">
                          {c.not_after ? c.not_after.slice(0, 10) : '—'}
                          {typeof c.days_remaining === 'number' && (
                            <span className="ml-1.5 text-[var(--text-muted)]">
                              ({c.days_remaining} 天)
                            </span>
                          )}
                        </td>
                        <td className="text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {c.dns_provider !== 'manual' && (
                              <button
                                type="button"
                                onClick={() => handleRenewCert(c)}
                                disabled={renewingCertId === c.id}
                                className="rd-btn-secondary px-2 py-1 text-[11.5px]"
                              >
                                <RefreshCw
                                  className={`h-3 w-3 ${renewingCertId === c.id ? 'animate-spin' : ''}`}
                                />
                                续期
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setDeletingCert(c)}
                              className="rd-btn-icon hover:text-[var(--err)]"
                              title="删除证书"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 4: WAF Events */}
      {subTab === 'waf' && (
        <div className="rd-surface rd-sheen overflow-hidden">
          {wafEvents.length === 0 ? (
            <EmptyState
              icon={<ShieldAlert className="h-5 w-5" />}
              title="暂无 WAF 拦截或观察记录"
              description="在站点的编辑抽屉中按需开启 WAF 防护规则后，命中事件会随节点心跳实时汇总至此。"
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="rd-table w-full text-left text-[12px]">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>站点 / 节点</th>
                    <th>来源 IP</th>
                    <th>请求</th>
                    <th>命中规则</th>
                    <th>动作</th>
                    <th>User-Agent</th>
                  </tr>
                </thead>
                <tbody>
                  {wafEvents.map((ev) => {
                    const act = formatWafActionBadge(ev.action);
                    return (
                      <tr key={ev.id}>
                        <td className="font-mono text-[11px] text-[var(--text-muted)] whitespace-nowrap">
                          {ev.created_at.replace('T', ' ').slice(0, 19)}
                        </td>
                        <td className="whitespace-nowrap">
                          <div className="font-medium text-[var(--text-primary)]">
                            {ev.site_name || `#${ev.site_id}`}
                          </div>
                          <div className="text-[10.5px] text-[var(--text-muted)]">
                            {ev.node_name || `节点 #${ev.node_id}`}
                          </div>
                        </td>
                        <td className="font-mono text-[11.5px] text-[var(--text-primary)] whitespace-nowrap">
                          {ev.client_ip}
                        </td>
                        <td className="font-mono text-[11px] max-w-[260px] truncate" title={`${ev.method} ${ev.host}${ev.path}`}>
                          <span className="text-[var(--text-muted)]">{ev.method}</span>{' '}
                          <span className="text-[var(--text-secondary)]">{ev.path}</span>
                        </td>
                        <td>
                          <Badge tone="neutral">{formatWafRuleLabel(ev.rule)}</Badge>
                        </td>
                        <td className="whitespace-nowrap">
                          <Badge tone={act.tone}>
                            {act.label} {ev.status}
                          </Badge>
                        </td>
                        <td className="max-w-[180px] truncate font-mono text-[10.5px] text-[var(--text-muted)]" title={ev.user_agent}>
                          {ev.user_agent || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Site Drawer */}
      <EdgeSiteDrawer
        open={siteDrawerOpen}
        editing={editingSite}
        nodes={nodes}
        certs={certs}
        cfDnsConfigured={cfConfigured}
        onClose={() => setSiteDrawerOpen(false)}
        onSaved={() => fetchEdge(true)}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />

      {/* Edge Node Quick Config Drawer */}
      <Drawer
        open={editingEdgeNode !== null}
        onClose={() => setEditingEdgeNode(null)}
        title={editingEdgeNode ? `边缘节点配置 · ${editingEdgeNode.name}` : '边缘节点配置'}
        subtitle="调整区域与 HTTP/HTTPS 监听端口后将立即热推送至节点。"
        footer={
          <>
            <button
              type="button"
              onClick={() => setEditingEdgeNode(null)}
              className="rd-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              disabled={savingEdgeNode}
              onClick={handleSaveEdgeNode}
              className="rd-btn-primary"
            >
              <Check className="h-3.5 w-3.5" />
              {savingEdgeNode ? '保存中...' : '保存配置'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <label className="flex cursor-pointer items-center justify-between rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] px-3.5 py-3 select-none">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                启用边缘反代引擎 (Edge)
              </div>
              <div className="text-[11.5px] text-[var(--text-muted)]">
                开启后节点自动监听 HTTP/HTTPS 并接收所选区域站点路由。
              </div>
            </div>
            <input
              type="checkbox"
              checked={nodeEdgeEnabled}
              onChange={(e) => setNodeEdgeEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
          </label>

          {nodeEdgeEnabled && (
            <>
              <div>
                <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                  所属区域
                </div>
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                  {EDGE_REGIONS.map((r) => {
                    const active = nodeEdgeRegion === r.value;
                    return (
                      <button
                        key={r.value}
                        type="button"
                        onClick={() => setNodeEdgeRegion(r.value)}
                        className="rounded-[var(--r-md)] border px-2 py-2 text-[12.5px] font-semibold"
                        style={{
                          borderColor: active ? 'var(--accent)' : 'var(--border)',
                          backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-well)',
                          color: active ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                        }}
                      >
                        {r.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[12px] text-[var(--text-secondary)]">
                    HTTP 端口
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={nodeEdgeHttp}
                    onChange={(e) => setNodeEdgeHttp(e.target.value)}
                    className="rd-input font-mono"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] text-[var(--text-secondary)]">
                    HTTPS 端口
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={nodeEdgeHttps}
                    onChange={(e) => setNodeEdgeHttps(e.target.value)}
                    className="rd-input font-mono"
                  />
                </div>
              </div>
              {nodeConflictWarnings.length > 0 && (
                <div
                  className="flex items-start gap-2 rounded-[var(--r-md)] border px-3 py-2 text-[12px]"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--warn) 38%, transparent)',
                    backgroundColor: 'var(--warn-soft)',
                    color: 'var(--warn-soft-fg)',
                  }}
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    {nodeConflictWarnings.map((w) => (
                      <div key={w}>{w}</div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </Drawer>

      {/* ACME Issue Drawer */}
      <Drawer
        open={issueOpen}
        onClose={() => setIssueOpen(false)}
        title="ACME DNS-01 签发 TLS 证书"
        subtitle="复用「系统设置 → ACME 证书」中的 DNS 托管商凭据，在面板集中签发 EC-384 证书并自动续期。"
        footer={
          <>
            <button type="button" onClick={() => setIssueOpen(false)} className="rd-btn-secondary">
              取消
            </button>
            <button
              type="submit"
              form="edge-cert-issue-form"
              disabled={issuing}
              className="rd-btn-primary"
            >
              {issuing ? '签发中...' : '立即签发'}
            </button>
          </>
        }
      >
        <form id="edge-cert-issue-form" onSubmit={handleIssueCert} className="space-y-4">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              域名（支持泛域名如 *.example.com）
            </label>
            <input
              value={issueDomain}
              onChange={(e) => setIssueDomain(e.target.value)}
              placeholder="*.example.com"
              className="rd-input font-mono"
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              DNS 托管商
            </label>
            <select
              value={issueProvider || acmeSettings?.provider || 'dns_cf'}
              onChange={(e) => setIssueProvider(e.target.value)}
              className="rd-input"
            >
              {ACME_DNS_PROVIDER_LIST.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} ({p.id})
                </option>
              ))}
            </select>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
            <input
              type="checkbox"
              checked={issueIncludeApex}
              onChange={(e) => setIssueIncludeApex(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            泛域名同时签发根域名（Apex）
          </label>
          <div className="text-[11.5px] text-[var(--text-muted)]">
            若尚未填写对应托管商 API Token，请先前往{' '}
            <button
              type="button"
              onClick={() => {
                setIssueOpen(false);
                onOpenSettings();
              }}
              className="text-[var(--accent-soft-fg)] underline underline-offset-2"
            >
              系统设置 → ACME 证书
            </button>{' '}
            配置。
          </div>
        </form>
      </Drawer>

      {/* Manual Upload Drawer */}
      <Drawer
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="手动上传 PEM 证书"
        subtitle="上传后将通过 openssl 校验公私钥匹配与到期时间，并立即下发至边缘节点。"
        footer={
          <>
            <button type="button" onClick={() => setUploadOpen(false)} className="rd-btn-secondary">
              取消
            </button>
            <button
              type="submit"
              form="edge-cert-upload-form"
              disabled={uploading}
              className="rd-btn-primary"
            >
              {uploading ? '上传中...' : '校验并上传'}
            </button>
          </>
        }
      >
        <form id="edge-cert-upload-form" onSubmit={handleUploadCert} className="space-y-4">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              域名
            </label>
            <input
              value={uploadDomain}
              onChange={(e) => setUploadDomain(e.target.value)}
              placeholder="*.example.com 或 app.example.com"
              className="rd-input font-mono"
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              证书链 PEM (Fullchain)
            </label>
            <textarea
              rows={5}
              value={uploadCertPem}
              onChange={(e) => setUploadCertPem(e.target.value)}
              placeholder="-----BEGIN CERTIFICATE-----"
              className="rd-input font-mono text-[11.5px]"
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              私钥 PEM
            </label>
            <textarea
              rows={5}
              value={uploadKeyPem}
              onChange={(e) => setUploadKeyPem(e.target.value)}
              placeholder="-----BEGIN PRIVATE KEY-----"
              className="rd-input font-mono text-[11.5px]"
            />
          </div>
        </form>
      </Drawer>

      <ConfirmDialog
        open={deletingSite !== null}
        title="确认删除反代站点？"
        description={
          deletingSite
            ? `删除「${deletingSite.name}」后，相关边缘节点将立即移除对应域名路由。`
            : ''
        }
        busy={busyDelete}
        onConfirm={handleDeleteSite}
        onCancel={() => setDeletingSite(null)}
      />

      <ConfirmDialog
        open={deletingCert !== null}
        title="确认删除 TLS 证书？"
        description={
          deletingCert
            ? `删除证书「${deletingCert.domain}」后，绑定该证书的站点可能无法继续提供 HTTPS。`
            : ''
        }
        busy={busyDelete}
        onConfirm={handleDeleteCert}
        onCancel={() => setDeletingCert(null)}
      />

      <ConfirmDialog
        open={confirmClearWaf}
        title="确认清空 WAF 拦截日志？"
        description={
          wafSiteFilter === ''
            ? '将删除所有站点的 WAF 事件日志（不影响站点累计拦截计数）。'
            : '将删除当前筛选站点的 WAF 事件日志（不影响站点累计拦截计数）。'
        }
        busy={busyDelete}
        onConfirm={handleClearWafEvents}
        onCancel={() => setConfirmClearWaf(false)}
      />
    </div>
  );
}
