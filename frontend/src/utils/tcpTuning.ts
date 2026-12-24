import type {
  NodeRole,
  NodeTcpState,
  TcpBufferProfile,
  TcpTuningConfig,
} from '../api/types';

export interface TcpTuningPreset {
  id: string;
  label: string;
  qdisc: string;
  congestion_control: string;
  hint: string;
  recommended?: boolean;
}

export const TCP_TUNING_PRESETS: TcpTuningPreset[] = [
  {
    id: 'fq_bbr',
    label: 'fq + bbr',
    qdisc: 'fq',
    congestion_control: 'bbr',
    hint: '最佳通用组合，BBR 原生 Pacing 限速，适合中转与落地',
    recommended: true,
  },
  {
    id: 'fq_codel_bbr',
    label: 'fq_codel + bbr',
    qdisc: 'fq_codel',
    congestion_control: 'bbr',
    hint: '混合短连接/高并发低延迟队列',
  },
  {
    id: 'cake_bbr',
    label: 'cake + bbr',
    qdisc: 'cake',
    congestion_control: 'bbr',
    hint: '限速/高抖动出口抗 Bufferbloat（需 sch_cake）',
  },
  {
    id: 'fq_cubic',
    label: 'fq + cubic',
    qdisc: 'fq',
    congestion_control: 'cubic',
    hint: '内网零丢包专线或对 BBR 限速的机房',
  },
  {
    id: 'keep',
    label: '保持系统现状',
    qdisc: 'keep',
    congestion_control: 'keep',
    hint: '不修改宿主机 sysctl 与 qdisc',
  },
];

export const TCP_QDISC_OPTIONS: { value: string; label: string }[] = [
  { value: 'fq', label: 'fq（Fair Queue，BBR 最佳搭档）' },
  { value: 'fq_codel', label: 'fq_codel（CoDel 低延迟队列）' },
  { value: 'cake', label: 'cake（抗缓冲膨胀，需内核支持）' },
  { value: 'pfifo_fast', label: 'pfifo_fast（内核传统默认）' },
  { value: 'keep', label: 'keep（保持系统现状）' },
];

export const TCP_COMMON_CC_OPTIONS: { value: string; label: string }[] = [
  { value: 'bbr', label: 'bbr（Google BBR，推荐）' },
  { value: 'cubic', label: 'cubic（Linux 默认 CUBIC）' },
  { value: 'reno', label: 'reno（经典 Reno）' },
  { value: 'bbr2', label: 'bbr2（需定制内核）' },
  { value: 'bbr3', label: 'bbr3（需 XanMod / BBRv3 内核）' },
  { value: 'hybla', label: 'hybla（高延迟卫星/跨洋链路）' },
  { value: 'keep', label: 'keep（保持系统现状）' },
];

export interface TcpBufferProfileOption {
  value: TcpBufferProfile;
  label: string;
  sizeTag: string;
  hint: string;
}

export const TCP_BUFFER_PROFILE_OPTIONS: TcpBufferProfileOption[] = [
  {
    value: 'balanced',
    label: '中转均衡',
    sizeTag: '16 MB',
    hint: '适合前置入口 / IX 出口 / 通用中转机，兼顾大吞吐与内存占用',
  },
  {
    value: 'high_bdp',
    label: '跨洋高 BDP',
    sizeTag: '32 MB',
    hint: '适合落地机 / 独立出口 / 海外直连机，跑满高 RTT 跨洋单流',
  },
  {
    value: 'ultra',
    label: '超大带宽',
    sizeTag: '64 MB',
    hint: '适合 10Gbps 大内存机器或超远距高丢包线路',
  },
  {
    value: 'keep',
    label: '保持系统现状',
    sizeTag: '不修改',
    hint: '不改动系统现有 rmem/wmem 与 tcp_rmem/tcp_wmem',
  },
];

export function recommendedBufferProfileForRole(role: NodeRole): TcpBufferProfile {
  if (role === 'overseas_direct' || role === 'egress' || role === 'landing') {
    return 'high_bdp';
  }
  return 'balanced';
}

export function defaultTcpTuningForRole(role: NodeRole): TcpTuningConfig {
  return {
    qdisc: 'fq',
    congestion_control: 'bbr',
    buffer_profile: recommendedBufferProfileForRole(role),
  };
}

export function bufferProfileLabel(profile: string | null | undefined): string {
  const found = TCP_BUFFER_PROFILE_OPTIONS.find((o) => o.value === profile);
  if (!found) return '保持系统现状';
  return found.value === 'keep' ? found.label : `${found.label} (${found.sizeTag})`;
}

export function nodeSupportsTcpTuning(version: string | null | undefined): boolean {
  if (!version) return false;
  const cleaned = version.trim().replace(/^[vV]/, '').split(/[-+]/)[0];
  const parts = cleaned.split('.');
  if (parts.length !== 3) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return false;
  const [maj, min, pat] = nums;
  return maj > 1 || (maj === 1 && (min > 7 || (min === 7 && pat >= 0)));
}

export function isOptimalFqBbr(state: NodeTcpState | null | undefined): boolean {
  if (!state) return false;
  const q = state.qdisc.trim().toLowerCase();
  const cc = state.congestion_control.trim().toLowerCase();
  return q === 'fq' && (cc === 'bbr' || cc === 'bbr2' || cc === 'bbr3' || cc === 'bbr_v3');
}

export function formatTcpBufferBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '—';
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    return Number.isInteger(mb) ? `${mb}MB` : `${mb.toFixed(1)}MB`;
  }
  return `${Math.round(bytes / 1024)}KB`;
}

export function formatTcpStateBadge(
  state: NodeTcpState | null | undefined,
): { label: string; tone: 'ok' | 'warn' | 'neutral' } | null {
  if (!state || (!state.qdisc && !state.congestion_control)) return null;
  const q = state.qdisc || '?';
  const ccRaw = state.congestion_control || '?';
  const ccLabel = state.bbr_v3 && ccRaw === 'bbr' ? 'bbr3' : ccRaw;
  const label = `${q}+${ccLabel}`;
  if (isOptimalFqBbr(state)) {
    return { label, tone: 'ok' };
  }
  if (ccRaw.toLowerCase().startsWith('bbr')) {
    return { label, tone: 'neutral' };
  }
  return { label, tone: 'warn' };
}

export function formatTcpStateTooltip(
  state: NodeTcpState | null | undefined,
  desired?: TcpTuningConfig | null,
): string {
  if (!state) return '节点尚未上报 TCP 拥塞控制状态（需升级至 v1.7.0+）';
  const lines: string[] = [
    `当前队列/算法：${state.qdisc || '未知'} + ${state.congestion_control || '未知'}${state.bbr_v3 ? ' (BBRv3)' : ''}`,
    `TCP 缓冲上限：rmem ${formatTcpBufferBytes(state.rmem_max)} / wmem ${formatTcpBufferBytes(state.wmem_max)}`,
  ];
  if (state.kernel_version) {
    lines.push(`内核版本：${state.kernel_version}`);
  }
  if (state.available_cc.length > 0) {
    lines.push(`内核可用算法：${state.available_cc.join(', ')}`);
  }
  if (desired) {
    lines.push(
      `面板目标配置：${desired.qdisc} + ${desired.congestion_control} · ${bufferProfileLabel(desired.buffer_profile)}`,
    );
  }
  return lines.join('\n');
}

export function buildCcSelectOptions(
  availableCc: string[] | null | undefined,
  currentCc: string,
): { value: string; label: string; kernelReady?: boolean }[] {
  const availSet = new Set((availableCc ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const out: { value: string; label: string; kernelReady?: boolean }[] = [];

  for (const cc of availSet) {
    if (seen.has(cc)) continue;
    seen.add(cc);
    const common = TCP_COMMON_CC_OPTIONS.find((o) => o.value === cc);
    out.push({
      value: cc,
      label: common ? `${common.label} · 内核已就绪` : `${cc}（内核已就绪）`,
      kernelReady: true,
    });
  }

  for (const opt of TCP_COMMON_CC_OPTIONS) {
    if (seen.has(opt.value)) continue;
    seen.add(opt.value);
    out.push({
      value: opt.value,
      label: opt.label,
      kernelReady: opt.value === 'keep' ? true : false,
    });
  }

  const cur = currentCc.trim().toLowerCase();
  if (cur && !seen.has(cur)) {
    out.unshift({ value: cur, label: cur, kernelReady: availSet.has(cur) });
  }

  return out;
}
