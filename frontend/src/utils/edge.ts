import type { EdgeRegion, EdgeWafConfig, LandingProtocolSummary } from '../api/types';

export interface EdgeRegionMeta {
  value: EdgeRegion;
  label: string;
  code: string;
  countries: string[];
}

export const EDGE_REGIONS: EdgeRegionMeta[] = [
  { value: 'jp', label: '日本', code: 'JP', countries: ['JP'] },
  { value: 'hk', label: '香港', code: 'HK', countries: ['HK'] },
  { value: 'sg', label: '新加坡', code: 'SG', countries: ['SG'] },
  { value: 'us', label: '美国', code: 'US', countries: ['US', 'CA'] },
  {
    value: 'eu',
    label: '欧洲',
    code: 'EU',
    countries: ['DE', 'GB', 'NL', 'FR', 'IT', 'CH', 'SE', 'PL', 'AT'],
  },
];

export function edgeRegionLabel(region?: EdgeRegion | null): string {
  if (!region) return '未分配区域';
  return EDGE_REGIONS.find((r) => r.value === region)?.label ?? region.toUpperCase();
}

export function inferEdgeRegionFromCountry(country?: string | null): EdgeRegion | null {
  const code = (country ?? '').trim().toUpperCase();
  if (!code) return null;
  for (const r of EDGE_REGIONS) {
    if (r.countries.includes(code)) return r.value;
  }
  return null;
}

export function normalizeEdgeDomainClient(raw: string): string | null {
  const trimmed = raw.trim().replace(/\.+$/, '').toLowerCase();
  if (!trimmed || trimmed.length > 253) return null;
  const isWildcard = trimmed.startsWith('*.');
  const rest = isWildcard ? trimmed.slice(2) : trimmed;
  if (!rest || !rest.includes('.') || rest.includes('*')) return null;
  const labels = rest.split('.');
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (label.startsWith('-') || label.endsWith('-')) return null;
    if (!/^[a-z0-9-]+$/.test(label)) return null;
  }
  return isWildcard ? `*.${rest}` : rest;
}

export function parseDomainsInput(raw: string): { valid: string[]; invalid: string[] } {
  const parts = raw
    .split(/[\s,;，；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    const norm = normalizeEdgeDomainClient(part);
    if (!norm) {
      invalid.push(part);
    } else if (!valid.includes(norm)) {
      valid.push(norm);
    }
  }
  return { valid, invalid };
}

export function detectEdgePortConflicts(
  httpPort: number,
  httpsPort: number,
  landingProtocols?: LandingProtocolSummary[] | null,
): string[] {
  const warnings: string[] = [];
  if (httpPort === httpsPort) {
    warnings.push(`HTTP 端口与 HTTPS 端口不能相同（均为 ${httpPort}）`);
  }
  const check = httpPort === httpsPort ? [httpPort] : [httpPort, httpsPort];
  for (const port of check) {
    for (const lp of landingProtocols ?? []) {
      if (lp.installed && lp.port === port) {
        warnings.push(`端口 ${port} 已被本机协议 ${lp.protocol.toUpperCase()} 占用`);
      }
    }
  }
  return warnings;
}

export function formatEdgeCertStatus(status: string): {
  label: string;
  tone: 'ok' | 'warn' | 'err' | 'muted';
} {
  switch (status) {
    case 'active':
      return { label: '有效', tone: 'ok' };
    case 'expiring':
      return { label: '临期', tone: 'warn' };
    case 'expired':
      return { label: '已过期', tone: 'err' };
    case 'error':
      return { label: '失败', tone: 'err' };
    case 'pending':
      return { label: '待签发', tone: 'warn' };
    case 'missing':
      return { label: '缺少证书', tone: 'warn' };
    case 'off':
      return { label: '未启用', tone: 'muted' };
    default:
      return { label: status || '未知', tone: 'muted' };
  }
}

export function formatDnsSyncStatus(status: string): {
  label: string;
  tone: 'ok' | 'warn' | 'err' | 'muted';
} {
  switch (status) {
    case 'synced':
      return { label: '已同步', tone: 'ok' };
    case 'pending':
      return { label: '待同步', tone: 'warn' };
    case 'degraded':
      return { label: '降级保活', tone: 'warn' };
    case 'error':
      return { label: '同步失败', tone: 'err' };
    case 'off':
    default:
      return { label: '未开启', tone: 'muted' };
  }
}

export function defaultEdgeWafConfig(): EdgeWafConfig {
  return {
    enabled: false,
    mode: 'block',
    rate_limit_enabled: false,
    rate_limit_rps: 20,
    rate_limit_burst: 40,
    rate_limit_ban_secs: 60,
    ip_whitelist: [],
    ip_blacklist: [],
    max_body_bytes: 0,
    block_sensitive_paths: false,
    block_sqli_xss_traversal: false,
    block_bad_ua: false,
    custom_blocked_paths: [],
    custom_blocked_uas: [],
    pow_enabled: false,
    pow_difficulty: 4,
    pow_ttl_secs: 3600,
  };
}

export function parseLinesInput(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[\n,;，；]+/)) {
    const t = part.trim();
    if (t && !out.includes(t)) {
      out.push(t);
    }
  }
  return out;
}

export function countActiveWafFeatures(waf?: EdgeWafConfig | null): number {
  if (!waf || !waf.enabled) return 0;
  let count = 0;
  if (waf.rate_limit_enabled) count += 1;
  if (waf.ip_whitelist.length > 0 || waf.ip_blacklist.length > 0) count += 1;
  if (waf.max_body_bytes > 0) count += 1;
  if (waf.block_sensitive_paths || waf.custom_blocked_paths.length > 0) count += 1;
  if (waf.block_sqli_xss_traversal) count += 1;
  if (waf.block_bad_ua || waf.custom_blocked_uas.length > 0) count += 1;
  if (waf.pow_enabled) count += 1;
  return count;
}

export function formatWafRuleLabel(rule: string): string {
  switch (rule) {
    case 'ip_blacklist':
      return 'IP 黑名单';
    case 'body_too_large':
      return '请求体超限';
    case 'rate_limit':
      return '触发限流';
    case 'rate_limit_ban':
      return '限流封禁';
    case 'sensitive_path':
      return '敏感路径探测';
    case 'custom_path':
      return '自定义路径';
    case 'attack_pattern':
      return 'SQLi/XSS/穿越';
    case 'bad_ua':
      return '扫描器 UA';
    case 'custom_ua':
      return '自定义 UA';
    case 'pow_challenge':
      return 'PoW 挑战';
    default:
      return rule || '未知规则';
  }
}

export function formatWafActionBadge(action: string): {
  label: string;
  tone: 'err' | 'warn' | 'accent' | 'neutral';
} {
  switch (action) {
    case 'block':
      return { label: '拦截', tone: 'err' };
    case 'challenge':
      return { label: '挑战', tone: 'accent' };
    case 'observe':
      return { label: '观察', tone: 'warn' };
    default:
      return { label: action || '未知', tone: 'neutral' };
  }
}
