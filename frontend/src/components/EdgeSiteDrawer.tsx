import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Globe, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../api/client';
import type {
  CreateEdgeSitePayload,
  EdgeRegion,
  EdgeSiteView,
  EdgeTlsCertView,
  EdgeWafConfig,
  NodeView,
} from '../api/types';
import {
  EDGE_REGIONS,
  defaultEdgeWafConfig,
  formatEdgeCertStatus,
  parseDomainsInput,
  parseLinesInput,
} from '../utils/edge';
import { Badge, Drawer } from './ui';

interface EdgeSiteDrawerProps {
  open: boolean;
  editing: EdgeSiteView | null;
  nodes: NodeView[];
  certs: EdgeTlsCertView[];
  cfDnsConfigured: boolean;
  onClose: () => void;
  onSaved: (site: EdgeSiteView) => void;
  onOpenSettings: () => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

export function EdgeSiteDrawer({
  open,
  editing,
  nodes,
  certs,
  cfDnsConfigured,
  onClose,
  onSaved,
  onOpenSettings,
  onNotify,
}: EdgeSiteDrawerProps) {
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [domainsText, setDomainsText] = useState('');
  const [regions, setRegions] = useState<EdgeRegion[]>(['jp', 'hk']);
  const [originUrl, setOriginUrl] = useState('');
  const [originNodeId, setOriginNodeId] = useState<number | null>(null);
  const [originHostHeader, setOriginHostHeader] = useState('');
  const [preserveHost, setPreserveHost] = useState(false);
  const [originInsecureTls, setOriginInsecureTls] = useState(false);
  const [enableHttps, setEnableHttps] = useState(true);
  const [forceHttps, setForceHttps] = useState(true);
  const [enableWebsocket, setEnableWebsocket] = useState(true);
  const [basicAuthEnabled, setBasicAuthEnabled] = useState(false);
  const [basicAuthUser, setBasicAuthUser] = useState('');
  const [basicAuthPass, setBasicAuthPass] = useState('');
  const [dnsSyncEnabled, setDnsSyncEnabled] = useState(false);
  const [certId, setCertId] = useState<number | null>(null);
  const [wafConfig, setWafConfig] = useState<EdgeWafConfig>(() => defaultEdgeWafConfig());
  const [wafWhitelistText, setWafWhitelistText] = useState('');
  const [wafBlacklistText, setWafBlacklistText] = useState('');
  const [wafCustomPathsText, setWafCustomPathsText] = useState('');
  const [wafCustomUasText, setWafCustomUasText] = useState('');
  const [wafMaxBodyMb, setWafMaxBodyMb] = useState('0');
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editing) {
      setName(editing.name);
      setEnabled(editing.enabled);
      setDomainsText(editing.domains.join('\n'));
      setRegions(editing.regions.length > 0 ? [...editing.regions] : ['jp']);
      setOriginUrl(editing.origin_url);
      setOriginNodeId(editing.origin_node_id ?? null);
      setOriginHostHeader(editing.origin_host_header || '');
      setPreserveHost(editing.preserve_host);
      setOriginInsecureTls(editing.origin_insecure_tls);
      setEnableHttps(editing.enable_https);
      setForceHttps(editing.force_https);
      setEnableWebsocket(editing.enable_websocket);
      setBasicAuthEnabled(editing.basic_auth_enabled);
      setBasicAuthUser(editing.basic_auth_user || '');
      setBasicAuthPass('');
      setDnsSyncEnabled(editing.dns_sync_enabled);
      setCertId(editing.cert_id ?? null);
      const w = editing.waf_config ? { ...defaultEdgeWafConfig(), ...editing.waf_config } : defaultEdgeWafConfig();
      setWafConfig(w);
      setWafWhitelistText((w.ip_whitelist ?? []).join('\n'));
      setWafBlacklistText((w.ip_blacklist ?? []).join('\n'));
      setWafCustomPathsText((w.custom_blocked_paths ?? []).join('\n'));
      setWafCustomUasText((w.custom_blocked_uas ?? []).join('\n'));
      setWafMaxBodyMb(w.max_body_bytes > 0 ? String(Math.round((w.max_body_bytes / (1024 * 1024)) * 100) / 100) : '0');
      setRemark(editing.remark || '');
    } else {
      setName('');
      setEnabled(true);
      setDomainsText('');
      setRegions(['jp', 'hk']);
      setOriginUrl('');
      setOriginNodeId(null);
      setOriginHostHeader('');
      setPreserveHost(false);
      setOriginInsecureTls(false);
      setEnableHttps(true);
      setForceHttps(true);
      setEnableWebsocket(true);
      setBasicAuthEnabled(false);
      setBasicAuthUser('');
      setBasicAuthPass('');
      setDnsSyncEnabled(cfDnsConfigured);
      setCertId(null);
      setWafConfig(defaultEdgeWafConfig());
      setWafWhitelistText('');
      setWafBlacklistText('');
      setWafCustomPathsText('');
      setWafCustomUasText('');
      setWafMaxBodyMb('0');
      setRemark('');
    }
  }, [open, editing, cfDnsConfigured]);

  const parsedDomains = useMemo(() => parseDomainsInput(domainsText), [domainsText]);

  const nodesWithIp = useMemo(
    () =>
      nodes
        .filter((n) => n.public_ip.trim() !== '')
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    [nodes],
  );

  const toggleRegion = (r: EdgeRegion) => {
    setRegions((prev) =>
      prev.includes(r) ? prev.filter((item) => item !== r) : [...prev, r],
    );
  };

  const handleOriginNodeQuickFill = (nodeIdRaw: string) => {
    if (!nodeIdRaw) {
      setOriginNodeId(null);
      return;
    }
    const id = Number(nodeIdRaw);
    const node = nodes.find((n) => n.id === id);
    setOriginNodeId(id);
    if (node && node.public_ip.trim()) {
      const ip = node.public_ip.trim();
      const hostPart = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
      setOriginUrl(`https://${hostPart}`);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('请填写站点名称');
      return;
    }
    if (parsedDomains.invalid.length > 0) {
      setError(`存在无效域名: ${parsedDomains.invalid.join(', ')}`);
      return;
    }
    if (parsedDomains.valid.length === 0) {
      setError('请至少填写一个有效域名');
      return;
    }
    if (regions.length === 0) {
      setError('请至少选择一个边缘区域');
      return;
    }
    const cleanOrigin = originUrl.trim();
    if (!cleanOrigin.startsWith('http://') && !cleanOrigin.startsWith('https://')) {
      setError('源站地址必须以 http:// 或 https:// 开头');
      return;
    }
    if (basicAuthEnabled) {
      if (!basicAuthUser.trim()) {
        setError('启用 Basic Auth 时必须填写用户名');
        return;
      }
      if (!basicAuthPass && !editing?.basic_auth_configured) {
        setError('启用 Basic Auth 时必须设置密码');
        return;
      }
    }

    const maxBodyMbNum = Number(wafMaxBodyMb.trim() || '0');
    const maxBodyBytes =
      Number.isFinite(maxBodyMbNum) && maxBodyMbNum > 0
        ? Math.round(maxBodyMbNum * 1024 * 1024)
        : 0;
    const finalWaf: EdgeWafConfig = {
      ...wafConfig,
      rate_limit_rps: Math.max(1, Math.round(Number(wafConfig.rate_limit_rps) || 20)),
      rate_limit_burst: Math.max(1, Math.round(Number(wafConfig.rate_limit_burst) || 40)),
      rate_limit_ban_secs: Math.max(0, Math.round(Number(wafConfig.rate_limit_ban_secs) || 0)),
      max_body_bytes: maxBodyBytes,
      pow_difficulty: Math.min(6, Math.max(1, Math.round(Number(wafConfig.pow_difficulty) || 4))),
      pow_ttl_secs: Math.min(604800, Math.max(60, Math.round(Number(wafConfig.pow_ttl_secs) || 3600))),
      ip_whitelist: parseLinesInput(wafWhitelistText),
      ip_blacklist: parseLinesInput(wafBlacklistText),
      custom_blocked_paths: parseLinesInput(wafCustomPathsText),
      custom_blocked_uas: parseLinesInput(wafCustomUasText),
    };

    const payload: CreateEdgeSitePayload = {
      name: name.trim(),
      enabled,
      domains: parsedDomains.valid,
      regions,
      origin_url: cleanOrigin,
      origin_node_id: originNodeId,
      origin_host_header: originHostHeader.trim(),
      preserve_host: preserveHost,
      origin_insecure_tls: originInsecureTls,
      enable_https: enableHttps,
      force_https: enableHttps && forceHttps,
      enable_websocket: enableWebsocket,
      basic_auth_enabled: basicAuthEnabled,
      basic_auth_user: basicAuthUser.trim(),
      basic_auth_pass: basicAuthPass ? basicAuthPass : null,
      dns_sync_enabled: dnsSyncEnabled,
      cert_id: certId,
      waf_config: finalWaf,
      remark: remark.trim(),
    };

    setSaving(true);
    try {
      const saved = editing
        ? await api.updateEdgeSite(editing.id, payload)
        : await api.createEdgeSite(payload);
      onSaved(saved);
      onNotify('ok', editing ? `站点「${saved.name}」已更新并下发` : `站点「${saved.name}」已创建并下发`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存站点失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={editing ? `编辑站点 · ${editing.name}` : '新建反代站点'}
      subtitle="保存后通过控制通道热推送到所选区域的边缘节点，无需重启。"
      footer={
        <>
          <button type="button" onClick={onClose} className="rd-btn-secondary">
            取消
          </button>
          <button
            type="submit"
            form="edge-site-form"
            disabled={saving}
            className="rd-btn-primary"
          >
            {saving ? '保存中...' : editing ? '保存并下发' : '创建并下发'}
          </button>
        </>
      }
    >
      <form id="edge-site-form" onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div
            className="flex items-start gap-2 rounded-[var(--r-md)] border px-3 py-2.5 text-[12.5px]"
            style={{
              borderColor: 'color-mix(in srgb, var(--err) 35%, transparent)',
              backgroundColor: 'var(--err-soft)',
              color: 'var(--err-soft-fg)',
            }}
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="grid grid-cols-[1fr_auto] items-end gap-3">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              站点名称
            </label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：主站 / API 网关"
              className="rd-input"
            />
          </div>
          <label className="inline-flex h-[36px] cursor-pointer items-center gap-2 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-well)] px-3 select-none">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            <span className="text-[12px] font-medium text-[var(--text-primary)]">启用</span>
          </label>
        </div>

        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
            绑定域名（支持每行一个、逗号分隔或泛域名）
          </label>
          <textarea
            rows={2}
            value={domainsText}
            onChange={(e) => setDomainsText(e.target.value)}
            placeholder="app.example.com"
            className="rd-input font-mono text-[12.5px]"
          />
          {parsedDomains.invalid.length > 0 && (
            <div className="mt-1 text-[11.5px] text-[var(--err-soft-fg)]">
              无效域名：{parsedDomains.invalid.join('、')}
            </div>
          )}
        </div>

        <div>
          <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
            部署边缘区域
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {EDGE_REGIONS.map((r) => {
              const active = regions.includes(r.value);
              const count = nodes.filter(
                (n) => n.edge_enabled && n.edge_region === r.value,
              ).length;
              return (
                <button
                  key={r.value}
                  type="button"
                  onClick={() => toggleRegion(r.value)}
                  className="rounded-[var(--r-md)] border px-2.5 py-2 text-left transition-colors"
                  style={{
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-well)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span
                      className="text-[12.5px] font-semibold"
                      style={{ color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)' }}
                    >
                      {r.label}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      {r.code}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                    {count} 节点
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] p-3.5 space-y-3">
          <div className="text-[12px] font-semibold text-[var(--text-primary)]">回源配置</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                快速选择面板节点（可选）
              </label>
              <select
                value={originNodeId ?? ''}
                onChange={(e) => handleOriginNodeQuickFill(e.target.value)}
                className="rd-input"
              >
                <option value="">手动输入源站地址</option>
                {nodesWithIp.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} ({n.public_ip})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                源站地址 (Origin URL)
              </label>
              <input
                value={originUrl}
                onChange={(e) => setOriginUrl(e.target.value)}
                placeholder="https://198.51.100.10:443"
                className="rd-input font-mono text-[12.5px]"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                回源 Host 头（留空按开关决定）
              </label>
              <input
                value={originHostHeader}
                onChange={(e) => setOriginHostHeader(e.target.value)}
                placeholder="可选，如 internal.service"
                className="rd-input font-mono text-[12.5px]"
              />
            </div>
            <div className="flex flex-col justify-end gap-2 pb-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
                <input
                  type="checkbox"
                  checked={preserveHost}
                  onChange={(e) => setPreserveHost(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                透传访客 Host 头
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
                <input
                  type="checkbox"
                  checked={originInsecureTls}
                  onChange={(e) => setOriginInsecureTls(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                跳过源站 TLS 证书校验（自签源站）
              </label>
            </div>
          </div>
          <div className="text-[11px] text-[var(--text-muted)]">
            当源站为 https://IP:443（如 1Panel / Nginx / Caddy）时，开启「透传访客 Host 头」或填写「回源 Host 头」会自动将该域名作为上游 TLS SNI 发送。
          </div>
        </div>

        <div className="rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] p-3.5 space-y-3">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-soft-fg)]" />
            HTTPS 与协议
          </div>
          <div className="flex flex-wrap gap-4">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
              <input
                type="checkbox"
                checked={enableHttps}
                onChange={(e) => setEnableHttps(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              启用 HTTPS (SNI)
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
              <input
                type="checkbox"
                disabled={!enableHttps}
                checked={enableHttps && forceHttps}
                onChange={(e) => setForceHttps(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              HTTP 强制跳转 HTTPS (301)
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
              <input
                type="checkbox"
                checked={enableWebsocket}
                onChange={(e) => setEnableWebsocket(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              支持 WebSocket
            </label>
          </div>
          {enableHttps && (
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                TLS 证书匹配
              </label>
              <select
                value={certId ?? ''}
                onChange={(e) => setCertId(e.target.value ? Number(e.target.value) : null)}
                className="rd-input"
              >
                <option value="">自动匹配（优先精确域名，其次泛域名）</option>
                {certs.map((c) => {
                  const st = formatEdgeCertStatus(c.status);
                  return (
                    <option key={c.id} value={c.id}>
                      {c.domain} · {st.label} ({c.dns_provider})
                    </option>
                  );
                })}
              </select>
            </div>
          )}
        </div>

        <div className="rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
              <Lock className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              Basic Auth 访问鉴权
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] select-none">
              <input
                type="checkbox"
                checked={basicAuthEnabled}
                onChange={(e) => setBasicAuthEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              启用
            </label>
          </div>
          {basicAuthEnabled && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                  用户名
                </label>
                <input
                  value={basicAuthUser}
                  onChange={(e) => setBasicAuthUser(e.target.value)}
                  className="rd-input font-mono text-[12.5px]"
                  placeholder="admin"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                  密码 {editing?.basic_auth_configured ? '（留空保留原密码）' : ''}
                </label>
                <input
                  type="password"
                  value={basicAuthPass}
                  onChange={(e) => setBasicAuthPass(e.target.value)}
                  className="rd-input font-mono text-[12.5px]"
                  placeholder={editing?.basic_auth_configured ? '••••••' : '输入访问密码'}
                />
              </div>
            </div>
          )}
        </div>

        <div className="rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-well)] p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
              <Globe className="h-3.5 w-3.5 text-[var(--accent-soft-fg)]" />
              Cloudflare 灰云 DNS 自动同步
              <Badge tone="neutral">proxied=false</Badge>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] select-none">
              <input
                type="checkbox"
                checked={dnsSyncEnabled}
                onChange={(e) => setDnsSyncEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              开启
            </label>
          </div>
          <p className="text-[11.5px] text-[var(--text-muted)]">
            自动把所选区域内健康的边缘节点公网 IP 写入 Cloudflare A/AAAA 灰云记录，节点离线自动剔除；若健康节点归零将保留原有记录避免中断。
          </p>
          {dnsSyncEnabled && !cfDnsConfigured && (
            <div className="flex items-center justify-between gap-2 rounded-[var(--r-sm)] border px-2.5 py-2 text-[11.5px]"
              style={{
                borderColor: 'color-mix(in srgb, var(--warn) 38%, transparent)',
                backgroundColor: 'var(--warn-soft)',
                color: 'var(--warn-soft-fg)',
              }}
            >
              <span>尚未配置 Cloudflare API Token (dns_cf)。</span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
                className="shrink-0 underline underline-offset-2 font-medium"
              >
                去系统设置填写
              </button>
            </div>
          )}
        </div>

        {/* Optional L7 WAF Protection (all switches OFF by default) */}
        <div
          className="rounded-[var(--r-md)] border p-3.5 space-y-3"
          style={{
            borderColor: wafConfig.enabled
              ? 'color-mix(in srgb, var(--accent) 40%, var(--border))'
              : 'var(--border)',
            backgroundColor: wafConfig.enabled
              ? 'color-mix(in srgb, var(--accent-soft) 55%, var(--bg-well))'
              : 'var(--bg-well)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
              <ShieldAlert className="h-3.5 w-3.5 text-[var(--accent-soft-fg)]" />
              WAF 应用层防护
              <Badge tone={wafConfig.enabled ? (wafConfig.mode === 'observe' ? 'warn' : 'ok') : 'neutral'}>
                {wafConfig.enabled ? (wafConfig.mode === 'observe' ? '仅观察' : '已开启') : '默认关闭'}
              </Badge>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] select-none">
              <input
                type="checkbox"
                checked={wafConfig.enabled}
                onChange={(e) => setWafConfig((p) => ({ ...p, enabled: e.target.checked }))}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              启用 WAF
            </label>
          </div>
          <p className="text-[11.5px] text-[var(--text-muted)]">
            所有防护项均默认关闭，可按站点需要单独勾选（纯 Rust 内置执行，无需额外 Redis）。
          </p>

          {wafConfig.enabled && (
            <div className="space-y-3 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="rd-seg">
                  <button
                    type="button"
                    data-active={wafConfig.mode === 'block'}
                    onClick={() => setWafConfig((p) => ({ ...p, mode: 'block' }))}
                    className="rd-seg-btn"
                  >
                    拦截模式 (Block)
                  </button>
                  <button
                    type="button"
                    data-active={wafConfig.mode === 'observe'}
                    onClick={() => setWafConfig((p) => ({ ...p, mode: 'observe' }))}
                    className="rd-seg-btn"
                  >
                    仅观察 (Observe)
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setWafConfig((p) => ({
                      ...p,
                      rate_limit_enabled: true,
                      block_sensitive_paths: true,
                      block_sqli_xss_traversal: true,
                      block_bad_ua: true,
                    }))
                  }
                  className="rd-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  一键勾选推荐基础规则
                </button>
              </div>

              {/* Built-in rules */}
              <div className="space-y-1.5 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5">
                <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  内置规则集（ACME HTTP-01 验证路径自动豁免）
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-primary)] select-none">
                    <input
                      type="checkbox"
                      checked={wafConfig.block_sensitive_paths}
                      onChange={(e) =>
                        setWafConfig((p) => ({ ...p, block_sensitive_paths: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    敏感路径探测 (.env/.git/wp-login)
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-primary)] select-none">
                    <input
                      type="checkbox"
                      checked={wafConfig.block_sqli_xss_traversal}
                      onChange={(e) =>
                        setWafConfig((p) => ({ ...p, block_sqli_xss_traversal: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    SQLi / XSS / 路径穿越
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-primary)] select-none">
                    <input
                      type="checkbox"
                      checked={wafConfig.block_bad_ua}
                      onChange={(e) =>
                        setWafConfig((p) => ({ ...p, block_bad_ua: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    扫描器 / 空 User-Agent
                  </label>
                </div>
              </div>

              {/* Rate limit */}
              <div className="space-y-2 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                    单 IP 限流防 CC
                  </span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] select-none">
                    <input
                      type="checkbox"
                      checked={wafConfig.rate_limit_enabled}
                      onChange={(e) =>
                        setWafConfig((p) => ({ ...p, rate_limit_enabled: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    启用
                  </label>
                </div>
                {wafConfig.rate_limit_enabled && (
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="mb-0.5 block text-[11px] text-[var(--text-muted)]">
                        速率 (RPS)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={100000}
                        value={wafConfig.rate_limit_rps}
                        onChange={(e) =>
                          setWafConfig((p) => ({ ...p, rate_limit_rps: Number(e.target.value) }))
                        }
                        className="rd-input h-8 font-mono text-[12px]"
                      />
                    </div>
                    <div>
                      <label className="mb-0.5 block text-[11px] text-[var(--text-muted)]">
                        突发上限 (Burst)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={200000}
                        value={wafConfig.rate_limit_burst}
                        onChange={(e) =>
                          setWafConfig((p) => ({ ...p, rate_limit_burst: Number(e.target.value) }))
                        }
                        className="rd-input h-8 font-mono text-[12px]"
                      />
                    </div>
                    <div>
                      <label className="mb-0.5 block text-[11px] text-[var(--text-muted)]">
                        自动封禁 (秒, 0不封)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={86400}
                        value={wafConfig.rate_limit_ban_secs}
                        onChange={(e) =>
                          setWafConfig((p) => ({
                            ...p,
                            rate_limit_ban_secs: Number(e.target.value),
                          }))
                        }
                        className="rd-input h-8 font-mono text-[12px]"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Body limit + PoW */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[150px_1fr]">
                <div className="rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5">
                  <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                    最大请求体 (MB)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={2048}
                    step="0.5"
                    value={wafMaxBodyMb}
                    onChange={(e) => setWafMaxBodyMb(e.target.value)}
                    placeholder="0 不限"
                    className="rd-input h-8 font-mono text-[12px]"
                  />
                  <div className="mt-1 text-[10.5px] text-[var(--text-muted)]">0 表示不限制</div>
                </div>

                <div className="space-y-2 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                      PoW 无状态浏览器算力挑战
                    </span>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] select-none">
                      <input
                        type="checkbox"
                        checked={wafConfig.pow_enabled}
                        onChange={(e) =>
                          setWafConfig((p) => ({ ...p, pow_enabled: e.target.checked }))
                        }
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      启用
                    </label>
                  </div>
                  {wafConfig.pow_enabled && (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="mb-0.5 block text-[11px] text-[var(--text-muted)]">
                          难度 (1-6)
                        </label>
                        <select
                          value={wafConfig.pow_difficulty}
                          onChange={(e) =>
                            setWafConfig((p) => ({ ...p, pow_difficulty: Number(e.target.value) }))
                          }
                          className="rd-input h-8 font-mono text-[12px]"
                        >
                          <option value={3}>3 (极快)</option>
                          <option value={4}>4 (推荐)</option>
                          <option value={5}>5 (较强)</option>
                        </select>
                      </div>
                      <div>
                        <label className="mb-0.5 block text-[11px] text-[var(--text-muted)]">
                          Cookie 有效 (秒)
                        </label>
                        <input
                          type="number"
                          min={60}
                          max={604800}
                          value={wafConfig.pow_ttl_secs}
                          onChange={(e) =>
                            setWafConfig((p) => ({ ...p, pow_ttl_secs: Number(e.target.value) }))
                          }
                          className="rd-input h-8 font-mono text-[12px]"
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* IP whitelist / blacklist */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    IP / CIDR 白名单（每行一个，跳过所有检查）
                  </label>
                  <textarea
                    rows={2}
                    value={wafWhitelistText}
                    onChange={(e) => setWafWhitelistText(e.target.value)}
                    placeholder="10.0.0.0/8"
                    className="rd-input font-mono text-[11.5px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    IP / CIDR 黑名单（每行一个）
                  </label>
                  <textarea
                    rows={2}
                    value={wafBlacklistText}
                    onChange={(e) => setWafBlacklistText(e.target.value)}
                    placeholder="198.51.100.0/24"
                    className="rd-input font-mono text-[11.5px]"
                  />
                </div>
              </div>

              {/* Custom paths / UAs */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    自定义拦截路径前缀（可选）
                  </label>
                  <textarea
                    rows={2}
                    value={wafCustomPathsText}
                    onChange={(e) => setWafCustomPathsText(e.target.value)}
                    placeholder="/debug/"
                    className="rd-input font-mono text-[11.5px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    自定义拦截 UA 关键词（可选）
                  </label>
                  <textarea
                    rows={2}
                    value={wafCustomUasText}
                    onChange={(e) => setWafCustomUasText(e.target.value)}
                    placeholder="badbot"
                    className="rd-input font-mono text-[11.5px]"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        <div>
          <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
            备注
          </label>
          <input
            value={remark}
            onChange={(e) => setRemark(e.target.value)}
            placeholder="可选备注"
            className="rd-input"
          />
        </div>
      </form>
    </Drawer>
  );
}
