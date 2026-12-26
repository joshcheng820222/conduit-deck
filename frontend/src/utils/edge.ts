import type { EdgeRegion, LandingProtocolSummary } from '../api/types';

export interface EdgeRegionMeta {
  value: EdgeRegion;
  label: string;
  code: string;
  countries: string[];
}

export const EDGE_REGIONS: EdgeRegionMeta[] = [
  { value: 'jp', label: '日本', code: 'JP', countries: ['JP'] },
  { value: 'hk', label: '香港', code: 'HK', countries: ['HK'] },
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
