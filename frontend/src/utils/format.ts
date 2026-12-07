import type {
  HealthLevel,
  LoadBalanceStrategy,
  NodeRole,
  NodeSecurityHealth,
  NodeTrafficQuotaUsage,
  Protocol,
  RuleGroup,
  TrafficCountMode,
  TrafficQuotaCycle,
} from '../api/types';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatMbps(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0.00 Mbps';
  const mbps = (bytesPerSec * 8) / 1_000_000;
  return `${mbps >= 100 ? mbps.toFixed(1) : mbps.toFixed(2)} Mbps`;
}

export function formatUptime(secs: number | null): string {
  if (secs === null || secs === undefined) return '—';
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export function roleLabel(role: NodeRole): string {
  switch (role) {
    case 'entry':
      return '前置入口';
    case 'exit':
      return 'IX 出口';
    case 'relay':
      return '通用节点';
    case 'egress':
      return '出口';
  }
}

export function roleBadgeTone(role: NodeRole): 'neutral' | 'accent' | 'warn' | 'ok' {
  switch (role) {
    case 'entry':
      return 'neutral';
    case 'exit':
      return 'accent';
    case 'relay':
      return 'warn';
    case 'egress':
      return 'ok';
  }
}

export function protocolLabel(p: Protocol): string {
  switch (p) {
    case 'tcp':
      return 'TCP';
    case 'udp':
      return 'UDP';
    case 'tcp_udp':
      return 'TCP+UDP';
  }
}

export function lbLabel(lb: LoadBalanceStrategy): string {
  switch (lb) {
    case 'first':
      return '主目标';
    case 'failover':
      return '故障转移';
    case 'round_robin':
      return '轮询';
    case 'smart':
      return '智能选路 (Smart)';
  }
}

export const RULE_GROUP_OPTIONS: { value: RuleGroup; label: string }[] = [
  { value: 'dedicated_only', label: '⚡ 仅专线' },
  { value: 'with_landing', label: '🌐 套落地' },
  { value: 'dns_relay', label: '🧭 DNS中转' },
  { value: 'telegram_relay', label: '✈️ Telegram转发' },
  { value: 'other', label: '📦 其他' },
];

export function ruleGroupLabel(group?: RuleGroup): string {
  return RULE_GROUP_OPTIONS.find((o) => o.value === group)?.label ?? '📦 其他';
}

const HEALTH_RANK: Record<HealthLevel, number> = {
  ok: 0,
  warn: 1,
  crit: 2,
};

export function worstHealthLevel(...levels: (HealthLevel | undefined | null)[]): HealthLevel {
  let worst: HealthLevel = 'ok';
  for (const lvl of levels) {
    if (lvl && HEALTH_RANK[lvl] > HEALTH_RANK[worst]) {
      worst = lvl;
    }
  }
  return worst;
}

export function formatNodeHealthMetrics(h: NodeSecurityHealth, nodeLabel?: string): string[] {
  const prefix = nodeLabel ? `[${nodeLabel}] ` : '';
  const summary =
    h.reasons.length > 0 ? h.reasons.join('；') : '未发现异常攻击或扫段信号';
  return [
    `${prefix}${summary}`,
    `${prefix}RX PPS: ${h.rx_pps}/s · 网卡丢包: ${h.rx_drop_per_sec}/s`,
    `${prefix}SYN_RECV: ${h.syn_recv} · SYN Cookie: ${h.syncookies_per_sec}/s`,
    `${prefix}UDP 异常: ${h.udp_no_ports_per_sec}/s · TCP 失败: ${h.tcp_attempt_fails_per_sec}/s · SSH 扫段: ${h.ssh_scan_per_min}次/分`,
  ];
}

export function trafficCycleLabel(cycle: TrafficQuotaCycle): string {
  switch (cycle) {
    case 'monthly':
      return '月度';
    case 'yearly':
      return '年度';
    case 'unlimited':
    default:
      return '无限';
  }
}

export function trafficCountModeLabel(mode: TrafficCountMode): string {
  switch (mode) {
    case 'outbound':
      return '单向 · 出站';
    case 'inbound':
      return '单向 · 入站';
    case 'bidirectional':
    default:
      return '双向 (出+入)';
  }
}

export function trafficCountModeShort(mode: TrafficCountMode): string {
  switch (mode) {
    case 'outbound':
      return '出站';
    case 'inbound':
      return '入站';
    case 'bidirectional':
    default:
      return '双向';
  }
}

export function quotaToneColor(pct: number | null): string {
  if (pct === null) return 'var(--border-strong)';
  if (pct >= 90) return 'var(--err)';
  if (pct >= 75) return 'var(--warn)';
  return 'var(--ok)';
}

export function quotaTextToneColor(pct: number | null): string {
  if (pct === null) return 'var(--border-strong)';
  if (pct >= 90) return 'var(--err)';
  if (pct >= 75) return 'var(--warn-soft-fg)';
  return 'var(--ok)';
}

export function formatQuotaPct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0.0%';
  if (pct >= 100) return `${pct.toFixed(0)}%`;
  return `${pct.toFixed(1)}%`;
}

export function formatQuotaSchedule(q: NodeTrafficQuotaUsage): string {
  if (q.cycle === 'unlimited') return '不限额 · 持续累计';
  if (q.cycle === 'yearly') {
    return `每年 ${q.reset_month}月${q.reset_day}日重置`;
  }
  return `每月 ${q.reset_day}日重置`;
}
