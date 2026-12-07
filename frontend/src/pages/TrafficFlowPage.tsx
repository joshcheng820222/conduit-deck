import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Gauge,
  Maximize2,
  Minimize2,
  Plus,
  Radio,
  Server,
} from 'lucide-react';
import type {
  ForwardRule,
  HopLatencyReport,
  LiveTrafficResponse,
  NodeView,
  RuleLiveRate,
  TrafficHistoryPoint,
} from '../api/types';
import {
  formatBytes,
  formatQuotaPct,
  formatQuotaSchedule,
  formatRate,
  lbLabel,
  protocolLabel,
  quotaTextToneColor,
  roleBadgeTone,
  roleLabel,
  trafficCountModeShort,
  trafficCycleLabel,
} from '../utils/format';
import {
  buildHopLatencyIndex,
  formatHopPillText,
  formatLatencyMs,
  formatLatencyNum,
  latencyStatusColor,
  latencyStatusTextColor,
  resolveHopLatency,
  worstLatencyStatus,
  type ResolvedHopLatency,
} from '../utils/latency';
import { TrafficQuotaRing } from '../components/TrafficQuotaRing';
import { Badge, EmptyState } from '../components/ui';

type FlowFilter = 'all' | 'active' | 'ix';

interface TrafficFlowPageProps {
  nodes: NodeView[];
  rules: ForwardRule[];
  hopLatencies?: HopLatencyReport[];
  live: LiveTrafficResponse | null;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onEditNode: (node: NodeView) => void;
  onEditRule: (rule: ForwardRule) => void;
  onCreateRule: () => void;
}

interface TargetBox {
  key: string;
  host: string;
  port: number;
  subLabel: string;
  ruleIds: number[];
  lbText: string;
  x: number;
  y: number;
  totalBps: number;
  totalBytes: number;
}

interface PlacedNode {
  node: NodeView;
  x: number;
  y: number;
  column: 'left' | 'mid' | 'egress';
  uploadBps: number;
  downloadBps: number;
}

interface PathSegment {
  key: string;
  rule: ForwardRule;
  fromNodeId: number;
  toNodeId?: number;
  toTargetKey?: string;
  x1: number;
  y1: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  x2: number;
  y2: number;
  midX: number;
  midY: number;
  d: string;
  portLabel: string;
  rate: RuleLiveRate;
  latency: ResolvedHopLatency;
  tone: 'accent' | 'ok';
}

function estimateMonoPillWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    width += text.charCodeAt(i) > 255 ? 11.2 : 6.7;
  }
  return Math.max(92, Math.min(244, Math.ceil(width + 20)));
}

function cubicMidpoint(
  x1: number,
  y1: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x2: number,
  y2: number,
): { x: number; y: number } {
  return {
    x: 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2,
    y: 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2,
  };
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function niceCeilBps(maxVal: number): number {
  if (maxVal <= 0) return 1024;
  const bases = [1, 2, 5, 10, 20, 50, 100, 200, 500];
  let scale = 1;
  while (scale < 1024 * 1024 * 1024 * 1024) {
    for (const b of bases) {
      const candidate = b * scale;
      if (candidate >= maxVal * 1.12) {
        return candidate;
      }
    }
    scale *= 1024;
  }
  return maxVal * 1.2;
}

function formatClock(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function buildCurvePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  spreadOffset: number,
  clearYBelow?: number,
) {
  const dx = Math.max(60, x2 - x1);
  let cy1 = y1 + spreadOffset;
  let cy2 = y2 + spreadOffset;
  if (clearYBelow !== undefined && Math.min(cy1, cy2) < clearYBelow) {
    cy1 = Math.max(cy1, clearYBelow);
    cy2 = Math.max(cy2, clearYBelow);
  }
  const cx1 = x1 + dx * 0.44;
  const cx2 = x2 - dx * 0.44;
  const mid = cubicMidpoint(x1, y1, cx1, cy1, cx2, cy2, x2, y2);
  const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)} ${cx2.toFixed(1)} ${cy2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  return { cx1, cy1, cx2, cy2, midX: mid.x, midY: mid.y, d };
}

function ThroughputHistoryChart({
  history,
}: {
  history: TrafficHistoryPoint[];
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const chartWrapRef = useRef<HTMLDivElement | null>(null);
  const [chartWidth, setChartWidth] = useState(960);

  useEffect(() => {
    const el = chartWrapRef.current;
    if (!el) return;
    const sync = (w: number) => {
      if (w > 0) setChartWidth(w);
    };
    sync(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      sync(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const width = Math.max(640, Math.round(chartWidth));
  const height = 195;
  const padL = 74;
  const padR = 18;
  const padT = 18;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxBps = useMemo(() => {
    let peak = 0;
    for (const pt of history) {
      if (pt.download_bps > peak) peak = pt.download_bps;
      if (pt.upload_bps > peak) peak = pt.upload_bps;
    }
    return niceCeilBps(peak);
  }, [history]);

  const coords = useMemo(() => {
    if (history.length === 0) return [];
    const denom = Math.max(1, history.length - 1);
    return history.map((pt, idx) => {
      const x = padL + (idx / denom) * plotW;
      const yDown = padT + plotH - Math.min(1, pt.download_bps / maxBps) * plotH;
      const yUp = padT + plotH - Math.min(1, pt.upload_bps / maxBps) * plotH;
      return { x, yDown, yUp, pt };
    });
  }, [history, maxBps, plotW, plotH]);

  const downLine = coords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.yDown.toFixed(1)}`)
    .join(' ');
  const downArea =
    coords.length > 0
      ? `${downLine} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : '';

  const upLine = coords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.yUp.toFixed(1)}`)
    .join(' ');
  const upArea =
    coords.length > 0
      ? `${upLine} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : '';

  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const xTickIndices =
    coords.length >= 5
      ? [
          0,
          Math.floor((coords.length - 1) * 0.25),
          Math.floor((coords.length - 1) * 0.5),
          Math.floor((coords.length - 1) * 0.75),
          coords.length - 1,
        ]
      : coords.map((_, i) => i);

  const hovered = hoverIdx !== null && coords[hoverIdx] ? coords[hoverIdx] : null;
  const latest = coords.length > 0 ? coords[coords.length - 1] : null;
  const displayPoint = hovered ?? latest;

  return (
    <section className="rd-surface px-4 py-3.5 sm:px-5">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
            近 10 分钟实时吞吐趋势
          </h2>
          <div className="flex items-center gap-3 text-[12px]">
            <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--ok)' }}
              />
              下行
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--accent)' }}
              />
              上行
            </span>
          </div>
        </div>

        <div className="flex items-center gap-4 text-[12px] font-mono tabular">
          {displayPoint ? (
            <>
              <span className="text-[var(--text-muted)]">
                {hovered ? formatClock(displayPoint.pt.ts) : '最近完整采样'}
              </span>
              <span style={{ color: 'var(--ok)' }}>
                ↓ {formatRate(displayPoint.pt.download_bps)}
              </span>
              <span style={{ color: 'var(--accent-text)' }}>
                ↑ {formatRate(displayPoint.pt.upload_bps)}
              </span>
            </>
          ) : (
            <span className="text-[var(--text-muted)]">等待节点首次采样上报…</span>
          )}
        </div>
      </div>

      <div ref={chartWrapRef} className="w-full">
        {coords.length === 0 ? (
          <div className="flex h-[170px] items-center justify-center text-[12.5px] text-[var(--text-muted)]">
            正在拉取最近 10 分钟实时采样序列…
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="h-[195px] w-full select-none"
          role="img"
          aria-label="近10分钟实时吞吐趋势图"
          onMouseLeave={() => setHoverIdx(null)}
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const relX = ((e.clientX - rect.left) / rect.width) * width;
            const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
            setHoverIdx(Math.round(ratio * (coords.length - 1)));
          }}
        >
          {/* Horizontal gridlines */}
          {yTicks.map((ratio) => {
            const y = padT + plotH - ratio * plotH;
            const val = maxBps * ratio;
            return (
              <g key={ratio}>
                <line
                  x1={padL}
                  y1={y}
                  x2={width - padR}
                  y2={y}
                  stroke="var(--border)"
                  strokeWidth={1}
                  strokeDasharray={ratio === 0 ? undefined : '3 4'}
                />
                <text
                  x={padL - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="var(--text-muted)"
                  fontSize={10.5}
                  fontFamily="var(--font-mono)"
                >
                  {formatRate(val)}
                </text>
              </g>
            );
          })}

          {/* X-axis timestamps */}
          {xTickIndices.map((idx, order) => {
            const c = coords[idx];
            if (!c) return null;
            return (
              <text
                key={`${idx}-${order}`}
                x={c.x}
                y={height - 8}
                textAnchor={
                  order === 0
                    ? 'start'
                    : order === xTickIndices.length - 1
                      ? 'end'
                      : 'middle'
                }
                fill="var(--text-muted)"
                fontSize={10.5}
                fontFamily="var(--font-mono)"
              >
                {formatClock(c.pt.ts)}
              </text>
            );
          })}

          {/* Upload area & line */}
          {upArea && (
            <path d={upArea} fill="var(--accent)" fillOpacity={0.08} stroke="none" />
          )}
          {upLine && (
            <path
              d={upLine}
              fill="none"
              stroke="var(--accent)"
              strokeWidth={1.75}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Download area & line */}
          {downArea && (
            <path d={downArea} fill="var(--ok)" fillOpacity={0.14} stroke="none" />
          )}
          {downLine && (
            <path
              d={downLine}
              fill="none"
              stroke="var(--ok)"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {/* Hover crosshair */}
          {hovered && (
            <g pointerEvents="none">
              <line
                x1={hovered.x}
                y1={padT}
                x2={hovered.x}
                y2={padT + plotH}
                stroke="var(--border-strong)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              <circle
                cx={hovered.x}
                cy={hovered.yDown}
                r={3.5}
                fill="var(--ok)"
                stroke="var(--bg-surface)"
                strokeWidth={1.5}
              />
              <circle
                cx={hovered.x}
                cy={hovered.yUp}
                r={3.5}
                fill="var(--accent)"
                stroke="var(--bg-surface)"
                strokeWidth={1.5}
              />
              </g>
            )}
          </svg>
        )}
      </div>
    </section>
  );
}

function NodeQuotaDialsSection({
  nodes,
  onEditNode,
}: {
  nodes: NodeView[];
  onEditNode: (node: NodeView) => void;
}) {
  const [quotaFilter, setQuotaFilter] = useState<'all' | 'limited'>('all');

  const limitedCount = useMemo(
    () => nodes.filter((n) => n.traffic_quota?.cycle !== 'unlimited').length,
    [nodes],
  );

  const warnCount = useMemo(
    () =>
      nodes.filter((n) => {
        const pct = n.traffic_quota?.usage_pct;
        return pct !== null && pct !== undefined && pct >= 75 && pct < 90;
      }).length,
    [nodes],
  );

  const critCount = useMemo(
    () =>
      nodes.filter((n) => {
        const pct = n.traffic_quota?.usage_pct;
        return pct !== null && pct !== undefined && pct >= 90;
      }).length,
    [nodes],
  );

  const sortedNodes = useMemo(() => {
    const base =
      quotaFilter === 'limited'
        ? nodes.filter((n) => n.traffic_quota?.cycle !== 'unlimited')
        : nodes;
    return [...base].sort((a, b) => {
      const qa = a.traffic_quota;
      const qb = b.traffic_quota;
      const aLimited = qa?.cycle !== 'unlimited' && qa?.usage_pct !== null;
      const bLimited = qb?.cycle !== 'unlimited' && qb?.usage_pct !== null;
      if (aLimited !== bLimited) return aLimited ? -1 : 1;
      if (aLimited && bLimited) {
        const diff = (qb?.usage_pct ?? 0) - (qa?.usage_pct ?? 0);
        if (Math.abs(diff) > 1e-6) return diff;
      }
      const usedDiff = (qb?.used_bytes ?? 0) - (qa?.used_bytes ?? 0);
      if (usedDiff !== 0) return usedDiff;
      return a.id - b.id;
    });
  }, [nodes, quotaFilter]);

  if (nodes.length === 0) return null;

  return (
    <section className="rd-surface px-4 py-3.5 sm:px-5 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Gauge className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
          <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
            节点流量额度
          </h2>
          <Badge tone="neutral" className="font-mono text-[11px]">
            {sortedNodes.length} 台
          </Badge>
          {critCount > 0 && (
            <Badge tone="err" className="font-mono text-[11px]">
              {critCount} 台告警
            </Badge>
          )}
          {warnCount > 0 && (
            <Badge tone="warn" className="font-mono text-[11px]">
              {warnCount} 台注意
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2.5">
          <span className="hidden md:inline text-[11.5px] text-[var(--text-muted)]">
            点击圆盘卡片可调整节点额度或账单周期
          </span>
          <div
            style={{
              backgroundColor: 'var(--bg-muted)',
              borderColor: 'var(--border)',
            }}
            className="inline-flex rounded-[3px] border p-0.5 text-[11.5px]"
          >
            <button
              type="button"
              onClick={() => setQuotaFilter('all')}
              style={{
                backgroundColor: quotaFilter === 'all' ? 'var(--bg-surface)' : 'transparent',
                color: quotaFilter === 'all' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="rounded-[2px] px-2.5 py-1 font-medium transition-colors cursor-pointer"
            >
              全部节点 ({nodes.length})
            </button>
            <button
              type="button"
              onClick={() => setQuotaFilter('limited')}
              style={{
                backgroundColor:
                  quotaFilter === 'limited' ? 'var(--bg-surface)' : 'transparent',
                color:
                  quotaFilter === 'limited' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="rounded-[2px] px-2.5 py-1 font-medium transition-colors cursor-pointer"
            >
              仅限额节点 ({limitedCount})
            </button>
          </div>
        </div>
      </div>

      {sortedNodes.length === 0 ? (
        <div
          style={{ borderColor: 'var(--border)' }}
          className="rounded-[3px] border border-dashed px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]"
        >
          暂无配置月度或年度限额的节点；可在「节点管理」中编辑节点设置流量额度与账单日。
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {sortedNodes.map((n) => {
            const q = n.traffic_quota ?? {
              cycle: n.traffic_quota_cycle || 'unlimited',
              count_mode: n.traffic_count_mode || 'bidirectional',
              limit_bytes: n.traffic_limit_bytes,
              used_bytes: 0,
              rx_bytes: 0,
              tx_bytes: 0,
              offset_bytes: 0,
              usage_pct: null,
              reset_day: n.traffic_reset_day || 1,
              reset_month: n.traffic_reset_month || 1,
              cycle_start: null,
              cycle_end: null,
              days_until_reset: null,
              source: 'none',
            };
            const isUnlimited = q.cycle === 'unlimited';
            const pct = q.usage_pct;
            const borderTone =
              !isUnlimited && pct !== null && pct >= 90
                ? 'var(--err)'
                : !isUnlimited && pct !== null && pct >= 75
                  ? 'var(--warn)'
                  : 'var(--border)';

            const txCounted = q.count_mode === 'outbound' || q.count_mode === 'bidirectional';
            const rxCounted = q.count_mode === 'inbound' || q.count_mode === 'bidirectional';

            return (
              <button
                key={n.id}
                type="button"
                onClick={() => onEditNode(n)}
                style={{
                  borderColor: borderTone,
                  backgroundColor: 'var(--bg-canvas)',
                }}
                className="group w-full rounded-[4px] border p-3.5 text-left transition-colors hover:bg-[var(--bg-muted)]/55 cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2 mb-3">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: n.online ? 'var(--ok)' : 'var(--border-strong)',
                      }}
                    />
                    <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                      {n.name}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Badge tone={roleBadgeTone(n.role)}>{roleLabel(n.role)}</Badge>
                    <Badge tone="neutral">
                      {isUnlimited
                        ? '无限'
                        : `${trafficCycleLabel(q.cycle)}·${trafficCountModeShort(q.count_mode)}`}
                    </Badge>
                  </div>
                </div>

                <div className="flex items-center gap-3.5">
                  <TrafficQuotaRing
                    pct={pct}
                    unlimited={isUnlimited}
                    size={90}
                    strokeWidth={8}
                  />

                  <div className="min-w-0 flex-1 space-y-1.5 font-mono tabular">
                    {isUnlimited ? (
                      <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        累计 {formatBytes(q.used_bytes)}
                      </div>
                    ) : (
                      <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        <span
                          style={{
                            color:
                              pct !== null && pct >= 75
                                ? quotaTextToneColor(pct)
                                : 'var(--text-primary)',
                          }}
                        >
                          {formatBytes(q.used_bytes)}
                        </span>{' '}
                        <span className="font-normal text-[11.5px] text-[var(--text-muted)]">
                          / {formatBytes(q.limit_bytes ?? 0)}
                        </span>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
                      <span
                        style={{
                          color: txCounted ? 'var(--accent-text)' : 'var(--text-muted)',
                          opacity: txCounted ? 1 : 0.75,
                        }}
                      >
                        ↑出 {formatBytes(q.tx_bytes)}
                      </span>
                      <span
                        style={{
                          color: rxCounted ? 'var(--ok)' : 'var(--text-muted)',
                          opacity: rxCounted ? 1 : 0.75,
                        }}
                      >
                        ↓入 {formatBytes(q.rx_bytes)}
                      </span>
                    </div>

                    <div className="truncate text-[11px] text-[var(--text-muted)]">
                      {!isUnlimited && q.cycle_start && q.cycle_end ? (
                        <>
                          {q.cycle_start.slice(5)} ~ {q.cycle_end.slice(5)} ·{' '}
                          {q.days_until_reset === 0
                            ? '今日重置'
                            : `${q.days_until_reset ?? '—'}天后重置`}
                        </>
                      ) : (
                        formatQuotaSchedule(q)
                      )}
                    </div>

                    {q.source === 'forward_fallback' && (
                      <div className="truncate text-[10.5px] text-[var(--warn-soft-fg)]">
                        转发回退估算 · 升级节点获真实网卡统计
                      </div>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function TrafficFlowPage({
  nodes,
  rules,
  hopLatencies = [],
  live,
  fullscreen,
  onToggleFullscreen,
  onEditNode,
  onEditRule,
  onCreateRule,
}: TrafficFlowPageProps) {
  const [filter, setFilter] = useState<FlowFilter>('all');
  const [hoveredRuleId, setHoveredRuleId] = useState<number | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<number | null>(null);
  const [reducedMotion, setReducedMotion] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(1140);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReducedMotion(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const hopIndex = useMemo(
    () => buildHopLatencyIndex(hopLatencies),
    [hopLatencies],
  );

  const ruleRateMap = useMemo(() => {
    const map = new Map<number, RuleLiveRate>();
    for (const r of live?.rule_rates ?? []) {
      map.set(r.rule_id, r);
    }
    return map;
  }, [live]);

  const nodeRateMap = useMemo(() => {
    const map = new Map<number, { upload_bps: number; download_bps: number }>();
    for (const n of live?.node_rates ?? []) {
      map.set(n.node_id, { upload_bps: n.upload_bps, download_bps: n.download_bps });
    }
    return map;
  }, [live]);

  const onlineNodes = useMemo(
    () => nodes.filter((n) => n.online),
    [nodes],
  );

  // Enabled rules whose participating nodes are all online.
  const onlineRules = useMemo(() => {
    return rules.filter((r) => {
      if (!r.enabled) return false;
      const entry = nodeMap.get(r.entry_node_id);
      if (!entry?.online) return false;
      if (r.mode === 'ix_chain') {
        const exit = r.exit_node_id ? nodeMap.get(r.exit_node_id) : undefined;
        if (!exit?.online) return false;
      }
      if (r.egress_node_id) {
        const egress = nodeMap.get(r.egress_node_id);
        if (!egress?.online) return false;
      }
      return true;
    });
  }, [rules, nodeMap]);

  const filteredRules = useMemo(() => {
    if (filter === 'ix') {
      return onlineRules.filter(
        (r) => r.mode === 'ix_chain' || Boolean(r.egress_node_id),
      );
    }
    if (filter === 'active') {
      return onlineRules.filter((r) => {
        const rate = ruleRateMap.get(r.id);
        return Boolean(rate && (rate.upload_bps > 0 || rate.download_bps > 0));
      });
    }
    return onlineRules;
  }, [onlineRules, filter, ruleRateMap]);

  const activeRuleCount = useMemo(
    () =>
      onlineRules.filter((r) => {
        const rate = ruleRateMap.get(r.id);
        return Boolean(rate && (rate.upload_bps > 0 || rate.download_bps > 0));
      }).length,
    [onlineRules, ruleRateMap],
  );

  const onlineActiveConnections = useMemo(
    () => onlineNodes.reduce((acc, n) => acc + n.active_connections, 0),
    [onlineNodes],
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const sync = (w: number) => {
      if (w > 0) setCanvasWidth(w);
    };
    sync(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      sync(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [onlineNodes.length, filter, filteredRules.length]);

  // Build non-overlapping SVG graph geometry for online nodes and filtered rules.
  const graph = useMemo(() => {
    const visibleNodeSet = new Set<number>();
    if (filter === 'all') {
      for (const n of onlineNodes) visibleNodeSet.add(n.id);
    } else {
      for (const r of filteredRules) {
        visibleNodeSet.add(r.entry_node_id);
        if (r.mode === 'ix_chain' && r.exit_node_id) {
          visibleNodeSet.add(r.exit_node_id);
        }
        if (r.egress_node_id) {
          visibleNodeSet.add(r.egress_node_id);
        }
      }
    }

    const visibleNodes = onlineNodes.filter((n) => visibleNodeSet.has(n.id));
    const ixExitIds = new Set<number>();
    const egressUsedIds = new Set<number>();
    const entryUsedIds = new Set<number>();
    for (const r of filteredRules) {
      entryUsedIds.add(r.entry_node_id);
      if (r.mode === 'ix_chain' && r.exit_node_id) {
        ixExitIds.add(r.exit_node_id);
      }
      if (r.egress_node_id) {
        egressUsedIds.add(r.egress_node_id);
      }
    }

    const midRaw = visibleNodes.filter(
      (n) =>
        ixExitIds.has(n.id) ||
        (n.role === 'exit' && !entryUsedIds.has(n.id) && !egressUsedIds.has(n.id)),
    );
    const midIdSet = new Set(midRaw.map((n) => n.id));
    const egressRaw = visibleNodes.filter(
      (n) =>
        !midIdSet.has(n.id) &&
        (egressUsedIds.has(n.id) ||
          (n.role === 'egress' && !entryUsedIds.has(n.id) && !ixExitIds.has(n.id))),
    );
    const egressIdSet = new Set(egressRaw.map((n) => n.id));
    const leftRaw = visibleNodes.filter(
      (n) => !midIdSet.has(n.id) && !egressIdSet.has(n.id),
    );

    // Order left column: multi-hop entry nodes at top, 1-hop direct-only/idle below
    // so 1-hop direct edges sit cleanly beneath intermediate column cards.
    const multiHopEntryIdSet = new Set(
      filteredRules
        .filter((r) => r.mode === 'ix_chain' || Boolean(r.egress_node_id))
        .map((r) => r.entry_node_id),
    );
    const ixEntryIdSet = new Set(
      filteredRules.filter((r) => r.mode === 'ix_chain').map((r) => r.entry_node_id),
    );
    const leftOrdered = [...leftRaw].sort((a, b) => {
      const aTier = ixEntryIdSet.has(a.id) ? 0 : multiHopEntryIdSet.has(a.id) ? 1 : 2;
      const bTier = ixEntryIdSet.has(b.id) ? 0 : multiHopEntryIdSet.has(b.id) ? 1 : 2;
      if (aTier !== bTier) return aTier - bTier;
      return a.id - b.id;
    });

    const hasMiddle = midRaw.length > 0;
    const hasEgress = egressRaw.length > 0;
    const colCount = 2 + (hasMiddle ? 1 : 0) + (hasEgress ? 1 : 0);
    const cardW = colCount >= 4 ? 236 : colCount === 3 ? 248 : 268;
    const cardH = 104;
    const targetW = colCount >= 4 ? 212 : colCount === 3 ? 224 : 244;
    const targetH = 74;
    const rowGap = 22;
    const topPad = 46;
    const bottomPad = 34;

    const minWidth = colCount >= 4 ? 1320 : colCount === 3 ? 1080 : 860;
    const maxCanvas = colCount >= 4 ? 1680 : 1440;
    const svgWidth = Math.max(minWidth, Math.min(Math.round(canvasWidth), maxCanvas));
    const xLeft = 28;
    const xRight = svgWidth - targetW - 28;
    let xMid = xLeft;
    let xEgress = xLeft;
    if (hasMiddle && hasEgress) {
      const colGap = (svgWidth - 56 - 3 * cardW - targetW) / 3;
      xMid = Math.round(xLeft + cardW + colGap);
      xEgress = Math.round(xMid + cardW + colGap);
    } else if (hasMiddle) {
      xMid = Math.round((xLeft + cardW + xRight - cardW) / 2);
      xEgress = xMid;
    } else if (hasEgress) {
      xEgress = Math.round((xLeft + cardW + xRight - cardW) / 2);
      xMid = xEgress;
    }

    const placedNodes = new Map<number, PlacedNode>();

    // Place IX middle column nodes
    const midSorted = [...midRaw].sort((a, b) => a.id - b.id);
    midSorted.forEach((n, idx) => {
      const rate = nodeRateMap.get(n.id) ?? { upload_bps: 0, download_bps: 0 };
      placedNodes.set(n.id, {
        node: n,
        x: xMid,
        y: topPad + idx * (cardH + rowGap),
        column: 'mid',
        uploadBps: rate.upload_bps,
        downloadBps: rate.download_bps,
      });
    });

    const midBottomY =
      midSorted.length > 0
        ? topPad + midSorted.length * (cardH + rowGap) - rowGap
        : topPad;

    // Place standalone egress column nodes
    const egressSorted = [...egressRaw].sort((a, b) => a.id - b.id);
    egressSorted.forEach((n, idx) => {
      const rate = nodeRateMap.get(n.id) ?? { upload_bps: 0, download_bps: 0 };
      placedNodes.set(n.id, {
        node: n,
        x: xEgress,
        y: topPad + idx * (cardH + rowGap),
        column: 'egress',
        uploadBps: rate.upload_bps,
        downloadBps: rate.download_bps,
      });
    });

    const egressBottomY =
      egressSorted.length > 0
        ? topPad + egressSorted.length * (cardH + rowGap) - rowGap
        : topPad;

    const intermediateBottomY = Math.max(midBottomY, egressBottomY);
    const hasIntermediate = hasMiddle || hasEgress;

    // Place left column nodes cleanly without 1-hop direct rules overlapping intermediate cards
    let leftCursorY = topPad;
    const multiHopEntryCount = leftOrdered.filter((n) =>
      multiHopEntryIdSet.has(n.id),
    ).length;
    leftOrdered.forEach((n, idx) => {
      if (hasIntermediate && idx === multiHopEntryCount && intermediateBottomY > topPad) {
        leftCursorY = Math.max(leftCursorY, intermediateBottomY + rowGap + 12);
      }
      const rate = nodeRateMap.get(n.id) ?? { upload_bps: 0, download_bps: 0 };
      placedNodes.set(n.id, {
        node: n,
        x: xLeft,
        y: leftCursorY,
        column: 'left',
        uploadBps: rate.upload_bps,
        downloadBps: rate.download_bps,
      });
      leftCursorY += cardH + rowGap;
    });

    // Deduplicate landing targets (isolate loopback 127.0.0.1 per rule's final landing machine)
    const targetMap = new Map<
      string,
      Omit<TargetBox, 'x' | 'y'> & { ixOrder: number; anchorY: number }
    >();

    for (const rule of filteredRules) {
      const rate = ruleRateMap.get(rule.id) ?? {
        rule_id: rule.id,
        upload_bps: 0,
        download_bps: 0,
      };
      const sourceNodeId =
        rule.egress_node_id ??
        (rule.mode === 'ix_chain' && rule.exit_node_id
          ? rule.exit_node_id
          : rule.entry_node_id);
      const sourceNode = placedNodes.get(sourceNodeId);
      const sourceName = sourceNode?.node.name ?? `#${sourceNodeId}`;
      const isMultiHop = rule.mode === 'ix_chain' || Boolean(rule.egress_node_id);

      for (const target of rule.targets.filter((t) => t.enabled)) {
        const loopback = isLoopbackHost(target.host);
        const key = loopback
          ? `local:${sourceNodeId}:${target.host}:${target.port}`
          : `ext:${target.host}:${target.port}`;
        const existing = targetMap.get(key);
        const ruleTotalBps = rate.upload_bps + rate.download_bps;
        const ruleTotalBytes = rule.upload_bytes + rule.download_bytes;
        const anchorY = sourceNode ? sourceNode.y + cardH / 2 - targetH / 2 : topPad;

        if (existing) {
          existing.ruleIds.push(rule.id);
          existing.totalBps += ruleTotalBps;
          existing.totalBytes += ruleTotalBytes;
          if (isMultiHop) existing.ixOrder = 0;
        } else {
          targetMap.set(key, {
            key,
            host: target.host,
            port: target.port,
            subLabel: loopback ? `${truncateText(sourceName, 14)} · 本机服务` : lbLabel(rule.load_balance_strategy),
            ruleIds: [rule.id],
            lbText: lbLabel(rule.load_balance_strategy),
            totalBps: ruleTotalBps,
            totalBytes: ruleTotalBytes,
            ixOrder: isMultiHop ? 0 : 1,
            anchorY,
          });
        }
      }
    }

    const targetsSorted = Array.from(targetMap.values()).sort((a, b) => {
      if (a.ixOrder !== b.ixOrder) return a.ixOrder - b.ixOrder;
      return a.anchorY - b.anchorY;
    });

    const placedTargets = new Map<string, TargetBox>();
    let targetCursorY = topPad;
    let passedMultiHopTargets = false;
    for (const t of targetsSorted) {
      if (hasIntermediate && t.ixOrder === 1 && passedMultiHopTargets) {
        targetCursorY = Math.max(targetCursorY, intermediateBottomY + rowGap + 12);
      }
      if (
        hasIntermediate &&
        t.ixOrder === 1 &&
        !passedMultiHopTargets &&
        intermediateBottomY > topPad
      ) {
        targetCursorY = Math.max(targetCursorY, intermediateBottomY + rowGap + 12);
      }
      if (t.ixOrder === 0) passedMultiHopTargets = true;
      const box: TargetBox = {
        key: t.key,
        host: t.host,
        port: t.port,
        subLabel: t.subLabel,
        ruleIds: t.ruleIds,
        lbText: t.lbText,
        x: xRight,
        y: targetCursorY,
        totalBps: t.totalBps,
        totalBytes: t.totalBytes,
      };
      placedTargets.set(t.key, box);
      targetCursorY += targetH + 22;
    }

    // Build curve segments with spread offsets for parallel links sharing endpoints
    interface RawEdge {
      key: string;
      pairKey: string;
      rule: ForwardRule;
      fromNodeId: number;
      toNodeId?: number;
      toTargetKey?: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      portLabel: string;
      rate: RuleLiveRate;
      latency: ResolvedHopLatency;
      tone: 'accent' | 'ok';
      clearYBelow?: number;
    }

    const rawEdges: RawEdge[] = [];
    for (const rule of filteredRules) {
      const rate = ruleRateMap.get(rule.id) ?? {
        rule_id: rule.id,
        upload_bps: 0,
        download_bps: 0,
      };
      const entryPlaced = placedNodes.get(rule.entry_node_id);
      if (!entryPlaced) continue;
      const egressPlaced = rule.egress_node_id
        ? placedNodes.get(rule.egress_node_id)
        : undefined;

      if (rule.mode === 'ix_chain' && rule.exit_node_id) {
        const exitPlaced = placedNodes.get(rule.exit_node_id);
        if (!exitPlaced) continue;

        rawEdges.push({
          key: `hop1-${rule.id}`,
          pairKey: `n:${entryPlaced.node.id}->n:${exitPlaced.node.id}`,
          rule,
          fromNodeId: entryPlaced.node.id,
          toNodeId: exitPlaced.node.id,
          x1: entryPlaced.x + cardW,
          y1: entryPlaced.y + cardH / 2,
          x2: exitPlaced.x,
          y2: exitPlaced.y + cardH / 2,
          portLabel: `:${rule.listen_port} → :${rule.ix_port ?? '—'}`,
          rate,
          latency: resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule,
            fromNodeId: entryPlaced.node.id,
            toNodeId: exitPlaced.node.id,
          }),
          tone: 'accent',
        });

        if (egressPlaced) {
          rawEdges.push({
            key: `hop2-${rule.id}`,
            pairKey: `n:${exitPlaced.node.id}->n:${egressPlaced.node.id}`,
            rule,
            fromNodeId: exitPlaced.node.id,
            toNodeId: egressPlaced.node.id,
            x1: exitPlaced.x + cardW,
            y1: exitPlaced.y + cardH / 2,
            x2: egressPlaced.x,
            y2: egressPlaced.y + cardH / 2,
            portLabel: `:${rule.ix_port ?? '—'} → :${rule.egress_port ?? '—'}`,
            rate,
            latency: resolveHopLatency({
              hopLatencies,
              hopIndex,
              rules,
              rule,
              fromNodeId: exitPlaced.node.id,
              toNodeId: egressPlaced.node.id,
            }),
            tone: 'ok',
          });

          for (const t of rule.targets.filter((item) => item.enabled)) {
            const loopback = isLoopbackHost(t.host);
            const targetKey = loopback
              ? `local:${egressPlaced.node.id}:${t.host}:${t.port}`
              : `ext:${t.host}:${t.port}`;
            const targetPlaced = placedTargets.get(targetKey);
            if (!targetPlaced) continue;

            rawEdges.push({
              key: `hop3-${rule.id}-${targetKey}`,
              pairKey: `n:${egressPlaced.node.id}->t:${targetKey}`,
              rule,
              fromNodeId: egressPlaced.node.id,
              toTargetKey: targetKey,
              x1: egressPlaced.x + cardW,
              y1: egressPlaced.y + cardH / 2,
              x2: targetPlaced.x,
              y2: targetPlaced.y + targetH / 2,
              portLabel: `:${t.port}`,
              rate,
              latency: resolveHopLatency({
                hopLatencies,
                hopIndex,
                rules,
                rule,
                fromNodeId: egressPlaced.node.id,
                target: `${t.host}:${t.port}`,
              }),
              tone: 'ok',
            });
          }
        } else {
          for (const t of rule.targets.filter((item) => item.enabled)) {
            const loopback = isLoopbackHost(t.host);
            const targetKey = loopback
              ? `local:${exitPlaced.node.id}:${t.host}:${t.port}`
              : `ext:${t.host}:${t.port}`;
            const targetPlaced = placedTargets.get(targetKey);
            if (!targetPlaced) continue;

            rawEdges.push({
              key: `hop2-${rule.id}-${targetKey}`,
              pairKey: `n:${exitPlaced.node.id}->t:${targetKey}`,
              rule,
              fromNodeId: exitPlaced.node.id,
              toTargetKey: targetKey,
              x1: exitPlaced.x + cardW,
              y1: exitPlaced.y + cardH / 2,
              x2: targetPlaced.x,
              y2: targetPlaced.y + targetH / 2,
              portLabel: `:${t.port}`,
              rate,
              latency: resolveHopLatency({
                hopLatencies,
                hopIndex,
                rules,
                rule,
                fromNodeId: exitPlaced.node.id,
                target: `${t.host}:${t.port}`,
              }),
              tone: 'ok',
              clearYBelow:
                hasEgress &&
                Math.min(exitPlaced.y, targetPlaced.y) < egressBottomY + 10
                  ? egressBottomY + 26
                  : undefined,
            });
          }
        }
      } else if (egressPlaced) {
        rawEdges.push({
          key: `hop1-${rule.id}`,
          pairKey: `n:${entryPlaced.node.id}->n:${egressPlaced.node.id}`,
          rule,
          fromNodeId: entryPlaced.node.id,
          toNodeId: egressPlaced.node.id,
          x1: entryPlaced.x + cardW,
          y1: entryPlaced.y + cardH / 2,
          x2: egressPlaced.x,
          y2: egressPlaced.y + cardH / 2,
          portLabel: `:${rule.listen_port} → :${rule.egress_port ?? '—'}`,
          rate,
          latency: resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule,
            fromNodeId: entryPlaced.node.id,
            toNodeId: egressPlaced.node.id,
          }),
          tone: 'accent',
          clearYBelow:
            hasMiddle &&
            Math.min(entryPlaced.y, egressPlaced.y) < midBottomY + 10
              ? midBottomY + 26
              : undefined,
        });

        for (const t of rule.targets.filter((item) => item.enabled)) {
          const loopback = isLoopbackHost(t.host);
          const targetKey = loopback
            ? `local:${egressPlaced.node.id}:${t.host}:${t.port}`
            : `ext:${t.host}:${t.port}`;
          const targetPlaced = placedTargets.get(targetKey);
          if (!targetPlaced) continue;

          rawEdges.push({
            key: `hop2-${rule.id}-${targetKey}`,
            pairKey: `n:${egressPlaced.node.id}->t:${targetKey}`,
            rule,
            fromNodeId: egressPlaced.node.id,
            toTargetKey: targetKey,
            x1: egressPlaced.x + cardW,
            y1: egressPlaced.y + cardH / 2,
            x2: targetPlaced.x,
            y2: targetPlaced.y + targetH / 2,
            portLabel: `:${t.port}`,
            rate,
            latency: resolveHopLatency({
              hopLatencies,
              hopIndex,
              rules,
              rule,
              fromNodeId: egressPlaced.node.id,
              target: `${t.host}:${t.port}`,
            }),
            tone: 'ok',
          });
        }
      } else {
        for (const t of rule.targets.filter((item) => item.enabled)) {
          const loopback = isLoopbackHost(t.host);
          const targetKey = loopback
            ? `local:${entryPlaced.node.id}:${t.host}:${t.port}`
            : `ext:${t.host}:${t.port}`;
          const targetPlaced = placedTargets.get(targetKey);
          if (!targetPlaced) continue;

          rawEdges.push({
            key: `direct-${rule.id}-${targetKey}`,
            pairKey: `n:${entryPlaced.node.id}->t:${targetKey}`,
            rule,
            fromNodeId: entryPlaced.node.id,
            toTargetKey: targetKey,
            x1: entryPlaced.x + cardW,
            y1: entryPlaced.y + cardH / 2,
            x2: targetPlaced.x,
            y2: targetPlaced.y + targetH / 2,
            portLabel: `:${rule.listen_port}`,
            rate,
            latency: resolveHopLatency({
              hopLatencies,
              hopIndex,
              rules,
              rule,
              fromNodeId: entryPlaced.node.id,
              target: `${t.host}:${t.port}`,
            }),
            tone: 'accent',
            clearYBelow:
              hasIntermediate && entryPlaced.y < intermediateBottomY + 10
                ? intermediateBottomY + 26
                : undefined,
          });
        }
      }
    }

    const pairCounts = new Map<string, number>();
    for (const e of rawEdges) {
      pairCounts.set(e.pairKey, (pairCounts.get(e.pairKey) ?? 0) + 1);
    }
    const pairSeen = new Map<string, number>();

    const segments: PathSegment[] = rawEdges.map((e) => {
      const count = pairCounts.get(e.pairKey) ?? 1;
      const idx = pairSeen.get(e.pairKey) ?? 0;
      pairSeen.set(e.pairKey, idx + 1);
      const spreadOffset = (idx - (count - 1) / 2) * 38;
      const curve = buildCurvePath(e.x1, e.y1, e.x2, e.y2, spreadOffset, e.clearYBelow);
      return {
        key: e.key,
        rule: e.rule,
        fromNodeId: e.fromNodeId,
        toNodeId: e.toNodeId,
        toTargetKey: e.toTargetKey,
        x1: e.x1,
        y1: e.y1,
        cx1: curve.cx1,
        cy1: curve.cy1,
        cx2: curve.cx2,
        cy2: curve.cy2,
        x2: e.x2,
        y2: e.y2,
        midX: curve.midX,
        midY: curve.midY,
        d: curve.d,
        portLabel: e.portLabel,
        rate: e.rate,
        latency: e.latency,
        tone: e.tone,
      };
    });

    let maxBottom = 220;
    for (const p of placedNodes.values()) {
      maxBottom = Math.max(maxBottom, p.y + cardH + bottomPad);
    }
    for (const t of placedTargets.values()) {
      maxBottom = Math.max(maxBottom, t.y + targetH + bottomPad);
    }
    for (const s of segments) {
      maxBottom = Math.max(maxBottom, s.midY + 34);
    }

    return {
      width: svgWidth,
      height: Math.max(240, Math.ceil(maxBottom)),
      hasMiddle,
      hasEgress,
      cardW,
      cardH,
      targetW,
      targetH,
      xLeft,
      xMid,
      xEgress,
      xRight,
      nodes: Array.from(placedNodes.values()),
      targets: Array.from(placedTargets.values()),
      segments,
    };
  }, [
    filter,
    onlineNodes,
    filteredRules,
    rules,
    hopLatencies,
    hopIndex,
    nodeRateMap,
    ruleRateMap,
    canvasWidth,
  ]);

  const ruleHopBreakdown = useMemo(() => {
    const map = new Map<
      number,
      { hops: ResolvedHopLatency[]; totalMs: number | null; worst: ReturnType<typeof worstLatencyStatus>; inferredAny: boolean }
    >();
    for (const r of onlineRules) {
      const firstTarget = r.targets.find((t) => t.enabled);
      const targetStr = firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined;
      const hops: ResolvedHopLatency[] = [];
      if (r.mode === 'ix_chain' && r.exit_node_id) {
        hops.push(
          resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule: r,
            fromNodeId: r.entry_node_id,
            toNodeId: r.exit_node_id,
          }),
        );
        if (r.egress_node_id) {
          hops.push(
            resolveHopLatency({
              hopLatencies,
              hopIndex,
              rules,
              rule: r,
              fromNodeId: r.exit_node_id,
              toNodeId: r.egress_node_id,
            }),
          );
          hops.push(
            resolveHopLatency({
              hopLatencies,
              hopIndex,
              rules,
              rule: r,
              fromNodeId: r.egress_node_id,
              target: targetStr,
            }),
          );
        } else {
          hops.push(
            resolveHopLatency({
              hopLatencies,
              hopIndex,
              rules,
              rule: r,
              fromNodeId: r.exit_node_id,
              target: targetStr,
            }),
          );
        }
      } else if (r.egress_node_id) {
        hops.push(
          resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule: r,
            fromNodeId: r.entry_node_id,
            toNodeId: r.egress_node_id,
          }),
        );
        hops.push(
          resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule: r,
            fromNodeId: r.egress_node_id,
            target: targetStr,
          }),
        );
      } else {
        hops.push(
          resolveHopLatency({
            hopLatencies,
            hopIndex,
            rules,
            rule: r,
            fromNodeId: r.entry_node_id,
            target: targetStr,
          }),
        );
      }
      const allKnown = hops.length > 0 && hops.every((h) => h.displayMs !== null && h.status !== 'unknown');
      const totalMs = allKnown
        ? Number(hops.reduce((s, h) => s + (h.displayMs ?? 0), 0).toFixed(1))
        : null;
      map.set(r.id, {
        hops,
        totalMs,
        worst: worstLatencyStatus(hops.map((h) => h.status)),
        inferredAny: hops.some((h) => h.inferred),
      });
    }
    return map;
  }, [onlineRules, rules, hopLatencies, hopIndex]);

  const hoveredRule = hoveredRuleId ? rules.find((r) => r.id === hoveredRuleId) : undefined;
  const hoveredRuleRate = hoveredRule ? ruleRateMap.get(hoveredRule.id) : undefined;
  const hoveredNode = hoveredNodeId ? nodeMap.get(hoveredNodeId) : undefined;
  const hoveredNodeRate = hoveredNode ? nodeRateMap.get(hoveredNode.id) : undefined;

  const sortedOnlineNodes = useMemo(() => {
    return [...onlineNodes].sort((a, b) => {
      const ra = nodeRateMap.get(a.id);
      const rb = nodeRateMap.get(b.id);
      const ta = (ra?.upload_bps ?? 0) + (ra?.download_bps ?? 0);
      const tb = (rb?.upload_bps ?? 0) + (rb?.download_bps ?? 0);
      if (tb !== ta) return tb - ta;
      return a.id - b.id;
    });
  }, [onlineNodes, nodeRateMap]);

  const sortedOnlineRules = useMemo(() => {
    return [...onlineRules].sort((a, b) => {
      const ra = ruleRateMap.get(a.id);
      const rb = ruleRateMap.get(b.id);
      const ta = (ra?.upload_bps ?? 0) + (ra?.download_bps ?? 0);
      const tb = (rb?.upload_bps ?? 0) + (rb?.download_bps ?? 0);
      if (tb !== ta) return tb - ta;
      return a.id - b.id;
    });
  }, [onlineRules, ruleRateMap]);

  if (onlineNodes.length === 0) {
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
              实时流量
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
              在线节点实时转发链路、吞吐速率流向与近 10 分钟流量波动
            </p>
          </div>
          <button
            type="button"
            className="rd-btn-secondary"
            onClick={onToggleFullscreen}
          >
            {fullscreen ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                退出全屏
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                全屏视图
              </>
            )}
          </button>
        </div>

        <EmptyState
          icon={<Radio className="h-5 w-5" strokeWidth={1.75} />}
          title="当前没有在线节点"
          description="至少有一台入口或中转节点上线后，这里会实时绘出全部在线链路拓扑和双向速率。"
          action={
            <button type="button" className="rd-btn-primary" onClick={onCreateRule}>
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              新建规则
            </button>
          }
        />

        {nodes.length > 0 && (
          <NodeQuotaDialsSection nodes={nodes} onEditNode={onEditNode} />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header & Live KPI strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
              实时流量
            </h1>
            <Badge tone="ok" className="font-mono text-[11px]">
              <span
                className="rd-pulse-dot h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: 'var(--ok)' }}
              />
              LIVE · 3s
            </Badge>
          </div>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            展示全部在线机器与活跃专线的实时流速动效（共 {onlineNodes.length} 台在线节点，
            {onlineRules.length} 条可用链路）
          </p>
        </div>

        {/* Inline live KPI metrics + controls */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="rd-surface flex items-center divide-x divide-[var(--border)] px-1 py-1 text-[12px]">
            <div className="px-2.5 py-0.5">
              <span className="text-[var(--text-muted)] mr-1.5">总下行</span>
              <span
                className="font-mono font-semibold tabular"
                style={{
                  color:
                    (live?.total_download_bps ?? 0) > 0
                      ? 'var(--ok)'
                      : 'var(--text-primary)',
                }}
              >
                ↓ {formatRate(live?.total_download_bps ?? 0)}
              </span>
            </div>
            <div className="px-2.5 py-0.5">
              <span className="text-[var(--text-muted)] mr-1.5">总上行</span>
              <span
                className="font-mono font-semibold tabular"
                style={{
                  color:
                    (live?.total_upload_bps ?? 0) > 0
                      ? 'var(--accent-text)'
                      : 'var(--text-primary)',
                }}
              >
                ↑ {formatRate(live?.total_upload_bps ?? 0)}
              </span>
            </div>
            <div className="hidden sm:block px-2.5 py-0.5">
              <span className="text-[var(--text-muted)] mr-1.5">活跃链路</span>
              <span className="font-mono font-medium tabular text-[var(--text-primary)]">
                {activeRuleCount}/{onlineRules.length}
              </span>
            </div>
            <div className="hidden md:block px-2.5 py-0.5">
              <span className="text-[var(--text-muted)] mr-1.5">在线连接</span>
              <span className="font-mono font-medium tabular text-[var(--text-primary)]">
                {onlineActiveConnections}
              </span>
            </div>
          </div>

          <div
            style={{
              backgroundColor: 'var(--bg-muted)',
              borderColor: 'var(--border)',
            }}
            className="inline-flex rounded-[3px] border p-0.5 text-[12px]"
          >
            {(
              [
                { key: 'all', label: '全部在线' },
                { key: 'active', label: '仅活跃流量' },
                { key: 'ix', label: '多跳链路' },
              ] as { key: FlowFilter; label: string }[]
            ).map((opt) => {
              const active = filter === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setFilter(opt.key)}
                  style={{
                    backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                  className="rounded-[2px] px-2.5 py-1 font-medium transition-colors cursor-pointer"
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="rd-btn-secondary"
            onClick={onToggleFullscreen}
            title={fullscreen ? '退出全屏 (Esc)' : '全屏监控视图'}
          >
            {fullscreen ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                退出全屏
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                全屏视图
              </>
            )}
          </button>
        </div>
      </div>

      {/* Live 10-minute Throughput Chart */}
      <ThroughputHistoryChart history={live?.history ?? []} />

      {/* Per-Node Traffic Quota Dials */}
      <NodeQuotaDialsSection nodes={nodes} onEditNode={onEditNode} />

      {/* Hero Live SVG Topology Canvas */}
      <section className="rd-surface overflow-hidden">
        {graph.nodes.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-[14px] font-medium text-[var(--text-primary)]">
              当前筛选条件下暂无匹配链路
            </p>
            <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
              {filter === 'active'
                ? '目前所有在线专线均处于静默待机状态（0 B/s），切换到「全部在线」可查看完整拓扑结构。'
                : '当前没有符合条件的多跳在线规则。'}
            </p>
            <button
              type="button"
              onClick={() => setFilter('all')}
              className="rd-btn-secondary mt-4"
            >
              查看全部在线节点
            </button>
          </div>
        ) : (
          <div
            ref={canvasRef}
            className="overflow-x-auto"
            style={{
              backgroundImage:
                'linear-gradient(to right, color-mix(in srgb, var(--border) 42%, transparent) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in srgb, var(--border) 42%, transparent) 1px, transparent 1px)',
              backgroundSize: '24px 24px',
            }}
          >
            <svg
              viewBox={`0 0 ${graph.width} ${graph.height}`}
              width={graph.width}
              height={graph.height}
              style={{ width: `${graph.width}px` }}
              className="mx-auto block min-w-[760px] max-w-full h-auto select-none"
              role="img"
              aria-label="在线节点实时流量拓扑图"
            >
              {/* Column Headers */}
              <text
                x={graph.xLeft}
                y={26}
                fill="var(--text-muted)"
                fontSize={11.5}
                fontWeight={600}
              >
                入口 / 通用节点 ({graph.nodes.filter((n) => n.column === 'left').length})
              </text>
              {graph.hasMiddle && (
                <text
                  x={graph.xMid}
                  y={26}
                  fill="var(--text-muted)"
                  fontSize={11.5}
                  fontWeight={600}
                >
                  IX 出口节点 ({graph.nodes.filter((n) => n.column === 'mid').length})
                </text>
              )}
              {graph.hasEgress && (
                <text
                  x={graph.xEgress}
                  y={26}
                  fill="var(--text-muted)"
                  fontSize={11.5}
                  fontWeight={600}
                >
                  出口节点 ({graph.nodes.filter((n) => n.column === 'egress').length})
                </text>
              )}
              <text
                x={graph.xRight}
                y={26}
                fill="var(--text-muted)"
                fontSize={11.5}
                fontWeight={600}
              >
                最终落地目标 ({graph.targets.length})
              </text>

              {/* Edges & Flow Animations */}
              {graph.segments.map((seg) => {
                const totalBps = seg.rate.upload_bps + seg.rate.download_bps;
                const active = totalBps > 0;
                const strokeColor =
                  seg.tone === 'ok' ? 'var(--ok)' : 'var(--accent)';
                const isRuleHovered = hoveredRuleId === seg.rule.id;
                const isNodeRelated =
                  hoveredNodeId !== null &&
                  (seg.fromNodeId === hoveredNodeId || seg.toNodeId === hoveredNodeId);
                const highlighted = isRuleHovered || isNodeRelated;
                const dimmed =
                  (hoveredRuleId !== null && !isRuleHovered) ||
                  (hoveredNodeId !== null && !isNodeRelated);

                const strokeWidth = active
                  ? Math.min(4.5, 2.0 + Math.log10(Math.max(totalBps / 1024, 1)) * 0.6)
                  : 1.5;
                const durSecs = Math.max(
                  0.95,
                  3.2 - Math.log10(Math.max(totalBps / 1024, 1)) * 0.55,
                );
                const particleCount =
                  totalBps >= 5 * 1024 * 1024
                    ? 3
                    : totalBps >= 256 * 1024
                      ? 2
                      : 1;

                const mainText = active
                  ? `↓${formatRate(seg.rate.download_bps)} ↑${formatRate(seg.rate.upload_bps)}`
                  : seg.portLabel;
                const hasLatency = seg.latency.status !== 'unknown';
                const latSuffix = hasLatency
                  ? ` · ${formatHopPillText(seg.latency)}`
                  : active
                    ? ''
                    : ' · 静默';
                const pillWidth = estimateMonoPillWidth(`${mainText}${latSuffix}`);
                const latColor = latencyStatusColor(seg.latency.status);
                const latTextColor = latencyStatusTextColor(seg.latency.status);

                return (
                  <g
                    key={seg.key}
                    style={{ opacity: dimmed ? 0.25 : 1, transition: 'opacity 150ms ease' }}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredRuleId(seg.rule.id)}
                    onMouseLeave={() => setHoveredRuleId(null)}
                    onClick={() => onEditRule(seg.rule)}
                  >
                    {/* Wide invisible hit target for easy hover & click */}
                    <path
                      d={seg.d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={18}
                    />

                    {/* Base track */}
                    <path
                      d={seg.d}
                      fill="none"
                      stroke={active ? strokeColor : 'var(--border-strong)'}
                      strokeOpacity={active ? (highlighted ? 0.42 : 0.24) : 0.7}
                      strokeWidth={highlighted ? strokeWidth + 1 : strokeWidth}
                      strokeDasharray={active ? undefined : '4 5'}
                    />

                    {/* Animated flow overlay when forwarding live traffic */}
                    {active && (
                      <path
                        d={seg.d}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={highlighted ? strokeWidth + 0.5 : strokeWidth}
                        strokeDasharray="8 8"
                        strokeLinecap="round"
                        className="rd-flow-dash"
                        style={{ animationDuration: `${durSecs.toFixed(2)}s` }}
                      />
                    )}

                    {/* Flowing data packets */}
                    {active &&
                      !reducedMotion &&
                      Array.from({ length: particleCount }).map((_, idx) => (
                        <circle
                          key={idx}
                          r={highlighted ? 4 : 3.2}
                          fill={strokeColor}
                          stroke="var(--bg-surface)"
                          strokeWidth={1.2}
                        >
                          <animateMotion
                            dur={`${durSecs.toFixed(2)}s`}
                            begin={`${(-(durSecs / particleCount) * idx).toFixed(2)}s`}
                            repeatCount="indefinite"
                            path={seg.d}
                          />
                        </circle>
                      ))}

                    {/* Midpoint live rate + hop latency badge */}
                    <g transform={`translate(${seg.midX}, ${seg.midY})`}>
                      <rect
                        x={-pillWidth / 2}
                        y={-11}
                        width={pillWidth}
                        height={22}
                        rx={3}
                        fill="var(--bg-surface-solid)"
                        stroke={
                          active || highlighted
                            ? strokeColor
                            : hasLatency && seg.latency.status !== 'good'
                              ? latColor
                              : 'var(--border)'
                        }
                        strokeWidth={1}
                      />
                      <text
                        x={0}
                        y={3.5}
                        textAnchor="middle"
                        fill={
                          active
                            ? seg.tone === 'ok'
                              ? 'var(--ok)'
                              : 'var(--accent-text)'
                            : 'var(--text-muted)'
                        }
                        fontSize={10.5}
                        fontWeight={active ? 600 : 500}
                        fontFamily="var(--font-mono)"
                      >
                        <tspan>{mainText}</tspan>
                        {latSuffix && (
                          <tspan
                            fill={hasLatency ? latTextColor : 'var(--text-muted)'}
                            fontWeight={hasLatency ? 600 : 500}
                          >
                            {latSuffix}
                          </tspan>
                        )}
                      </text>
                    </g>
                  </g>
                );
              })}

              {/* Node Cards */}
              {graph.nodes.map((placed) => {
                const n = placed.node;
                const active = placed.uploadBps > 0 || placed.downloadBps > 0;
                const isHovered = hoveredNodeId === n.id;
                const isIxCol = placed.column === 'mid';
                const isEgressCol = placed.column === 'egress';
                const accentColor =
                  isIxCol || isEgressCol ? 'var(--ok)' : 'var(--accent)';
                const ipLabel =
                  isIxCol
                    ? n.private_ip || n.public_ip || '未配置 IP'
                    : n.public_ip || n.private_ip || '未配置 IP';

                return (
                  <g
                    key={n.id}
                    transform={`translate(${placed.x}, ${placed.y})`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredNodeId(n.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                    onClick={() => onEditNode(n)}
                  >
                    <rect
                      width={graph.cardW}
                      height={graph.cardH}
                      rx={3}
                      fill="var(--bg-surface)"
                      stroke={
                        isHovered || active
                          ? accentColor
                          : 'var(--border-strong)'
                      }
                      strokeWidth={isHovered || active ? 1.5 : 1}
                    />
                    {/* 3px Left Status Bar */}
                    <rect
                      x={0}
                      y={0}
                      width={3}
                      height={graph.cardH}
                      rx={1}
                      fill={active ? accentColor : 'var(--border-strong)'}
                    />

                    {/* Status dot */}
                    <circle
                      cx={16}
                      cy={22}
                      r={4}
                      fill={active ? accentColor : 'var(--ok)'}
                      className={active ? 'rd-pulse-dot' : undefined}
                    />
                    <text
                      x={26}
                      y={26}
                      fill="var(--text-primary)"
                      fontSize={13}
                      fontWeight={600}
                    >
                      {truncateText(n.name, 16)}
                    </text>

                    {/* Role tag */}
                    <text
                      x={graph.cardW - 12}
                      y={25}
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize={10.5}
                    >
                      {roleLabel(n.role)}
                    </text>

                    {/* IP & Hardware stats */}
                    <text
                      x={14}
                      y={46}
                      fill="var(--text-secondary)"
                      fontSize={11.5}
                      fontFamily="var(--font-mono)"
                    >
                      {truncateText(ipLabel, 24)}
                    </text>
                    <text
                      x={14}
                      y={65}
                      fill="var(--text-muted)"
                      fontSize={11}
                      fontFamily="var(--font-mono)"
                    >
                      CPU {n.cpu_usage !== null ? `${n.cpu_usage.toFixed(0)}%` : '—'} · 内存{' '}
                      {n.mem_usage !== null ? `${n.mem_usage.toFixed(0)}%` : '—'} ·{' '}
                      {n.active_connections} conn
                    </text>

                    {/* Live node rate footer */}
                    <line
                      x1={12}
                      y1={75}
                      x2={graph.cardW - 12}
                      y2={75}
                      stroke="var(--border)"
                      strokeWidth={1}
                    />
                    <text
                      x={14}
                      y={93}
                      fill={placed.downloadBps > 0 ? 'var(--ok)' : 'var(--text-muted)'}
                      fontSize={11.5}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      ↓ {formatRate(placed.downloadBps)}
                    </text>
                    <text
                      x={graph.cardW - 14}
                      y={93}
                      textAnchor="end"
                      fill={placed.uploadBps > 0 ? 'var(--accent-text)' : 'var(--text-muted)'}
                      fontSize={11.5}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      ↑ {formatRate(placed.uploadBps)}
                    </text>
                  </g>
                );
              })}

              {/* Landing Target Cards */}
              {graph.targets.map((target) => {
                const active = target.totalBps > 0;
                const firstRule = rules.find((r) => r.id === target.ruleIds[0]);
                return (
                  <g
                    key={target.key}
                    transform={`translate(${target.x}, ${target.y})`}
                    className={firstRule ? 'cursor-pointer' : undefined}
                    onMouseEnter={() =>
                      firstRule && setHoveredRuleId(firstRule.id)
                    }
                    onMouseLeave={() => setHoveredRuleId(null)}
                    onClick={() => firstRule && onEditRule(firstRule)}
                  >
                    <rect
                      width={graph.targetW}
                      height={graph.targetH}
                      rx={3}
                      fill="var(--bg-surface)"
                      stroke={active ? 'var(--ok)' : 'var(--border)'}
                      strokeWidth={active ? 1.5 : 1}
                    />
                    <rect
                      x={0}
                      y={0}
                      width={3}
                      height={graph.targetH}
                      rx={1}
                      fill={active ? 'var(--ok)' : 'var(--border)'}
                    />
                    <text
                      x={12}
                      y={22}
                      fill="var(--text-muted)"
                      fontSize={10.5}
                    >
                      {target.subLabel}
                    </text>
                    <text
                      x={12}
                      y={42}
                      fill="var(--text-primary)"
                      fontSize={12.5}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      {truncateText(`${target.host}:${target.port}`, 24)}
                    </text>
                    <text
                      x={12}
                      y={61}
                      fill={active ? 'var(--ok)' : 'var(--text-muted)'}
                      fontSize={11}
                      fontFamily="var(--font-mono)"
                    >
                      {active
                        ? `实时 ${formatRate(target.totalBps)}`
                        : `累计 ${formatBytes(target.totalBytes)}`}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}

        {/* Bottom Inspector Bar */}
        <div
          style={{
            backgroundColor: 'var(--bg-muted)',
            borderColor: 'var(--border)',
          }}
          className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-[12px]"
        >
          {hoveredRule ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-semibold text-[var(--text-primary)]">
                {hoveredRule.name}
              </span>
              <Badge tone="neutral">{protocolLabel(hoveredRule.protocol)}</Badge>
              <span className="font-mono text-[var(--text-secondary)]">
                入口出站 {hoveredRule.entry_outbound_ip ?? '默认'}
                {hoveredRule.mode === 'ix_chain' &&
                  ` · IX 出口 ${hoveredRule.exit_outbound_ip ?? '默认'}`}
                {hoveredRule.egress_node_id
                  ? ` · 出口出站 ${hoveredRule.egress_outbound_ip ?? '默认'}`
                  : ''}
              </span>
              {(() => {
                const bd = ruleHopBreakdown.get(hoveredRule.id);
                if (!bd || bd.hops.every((h) => h.status === 'unknown')) return null;
                const parts = bd.hops.map((h) =>
                  h.displayMs !== null
                    ? `${h.inferred ? '~' : ''}${formatLatencyNum(h.displayMs)}${
                        h.lossPct >= 1 ? `(${h.lossPct.toFixed(0)}%)` : ''
                      }`
                    : h.status === 'bad'
                      ? '超时'
                      : '?',
                );
                return (
                  <span
                    className="font-mono tabular font-medium"
                    style={{ color: latencyStatusTextColor(bd.worst) }}
                  >
                    延迟 {parts.join(' + ')}
                    {bd.totalMs !== null
                      ? ` = ${bd.inferredAny ? '~' : ''}${formatLatencyMs(bd.totalMs)}`
                      : ' ms'}
                  </span>
                );
              })()}
              <span className="font-mono tabular" style={{ color: 'var(--ok)' }}>
                ↓ {formatRate(hoveredRuleRate?.download_bps ?? 0)}
              </span>
              <span className="font-mono tabular" style={{ color: 'var(--accent-text)' }}>
                ↑ {formatRate(hoveredRuleRate?.upload_bps ?? 0)}
              </span>
              <span className="font-mono tabular text-[var(--text-muted)]">
                累计 {formatBytes(hoveredRule.upload_bytes + hoveredRule.download_bytes)}
              </span>
            </div>
          ) : hoveredNode ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-semibold text-[var(--text-primary)]">
                {hoveredNode.name}
              </span>
              <Badge tone={roleBadgeTone(hoveredNode.role)}>
                {roleLabel(hoveredNode.role)}
              </Badge>
              <span className="font-mono text-[var(--text-secondary)]">
                公网 {hoveredNode.public_ip || '—'} · 内网{' '}
                {hoveredNode.private_ip || '—'}
              </span>
              <span className="font-mono tabular" style={{ color: 'var(--ok)' }}>
                ↓ {formatRate(hoveredNodeRate?.download_bps ?? 0)}
              </span>
              <span className="font-mono tabular" style={{ color: 'var(--accent-text)' }}>
                ↑ {formatRate(hoveredNodeRate?.upload_bps ?? 0)}
              </span>
              {hoveredNode.traffic_quota &&
                hoveredNode.traffic_quota.cycle !== 'unlimited' && (
                  <span
                    className="font-mono tabular"
                    style={{
                      color: quotaTextToneColor(hoveredNode.traffic_quota.usage_pct),
                    }}
                  >
                    额度 {formatBytes(hoveredNode.traffic_quota.used_bytes)} /{' '}
                    {formatBytes(hoveredNode.traffic_quota.limit_bytes ?? 0)} (
                    {hoveredNode.traffic_quota.usage_pct !== null
                      ? formatQuotaPct(hoveredNode.traffic_quota.usage_pct)
                      : '—'}
                    )
                  </span>
                )}
            </div>
          ) : (
            <span className="text-[var(--text-muted)]">
              悬停节点或连线可高亮完整路径并查看出站源 IP 与实时速率；点击直接编辑配置。
            </span>
          )}
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            {live ? `统计更新于 ${formatClock(live.generated_at)}` : '同步中…'}
          </span>
        </div>
      </section>

      {/* Online Machines & Active Links Telemetry Strip */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rd-surface overflow-hidden">
          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex items-center justify-between border-b px-4 py-2.5"
          >
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
              <h2 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                在线机器实时速率 ({sortedOnlineNodes.length})
              </h2>
            </div>
            <span className="text-[11.5px] text-[var(--text-muted)]">点击编辑节点</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12.5px]">
              <thead>
                <tr
                  style={{
                    borderColor: 'var(--border)',
                    color: 'var(--text-muted)',
                  }}
                  className="border-b text-[11.5px]"
                >
                  <th className="px-4 py-2 font-medium">机器</th>
                  <th className="px-3 py-2 font-medium">负载 / 连接</th>
                  <th className="px-3 py-2 font-medium text-right">实时下行</th>
                  <th className="px-4 py-2 font-medium text-right">实时上行</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {sortedOnlineNodes.map((n) => {
                  const rate = nodeRateMap.get(n.id);
                  const down = rate?.download_bps ?? 0;
                  const up = rate?.upload_bps ?? 0;
                  return (
                    <tr
                      key={n.id}
                      onClick={() => onEditNode(n)}
                      className="hover:bg-[var(--bg-muted)]/60 cursor-pointer transition-colors"
                    >
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-2 w-2 rounded-full shrink-0"
                            style={{
                              backgroundColor:
                                down > 0 || up > 0 ? 'var(--ok)' : 'var(--border-strong)',
                            }}
                          />
                          <span className="font-medium text-[var(--text-primary)]">
                            {n.name}
                          </span>
                          <Badge tone={roleBadgeTone(n.role)}>{roleLabel(n.role)}</Badge>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11.5px] text-[var(--text-secondary)] tabular">
                        {n.cpu_usage !== null ? `${n.cpu_usage.toFixed(0)}%` : '—'} ·{' '}
                        {n.active_connections} conn
                      </td>
                      <td
                        className="px-3 py-2.5 text-right font-mono tabular"
                        style={{
                          color: down > 0 ? 'var(--ok)' : 'var(--text-muted)',
                        }}
                      >
                        ↓ {formatRate(down)}
                      </td>
                      <td
                        className="px-4 py-2.5 text-right font-mono tabular"
                        style={{
                          color: up > 0 ? 'var(--accent-text)' : 'var(--text-muted)',
                        }}
                      >
                        ↑ {formatRate(up)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rd-surface overflow-hidden">
          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex items-center justify-between border-b px-4 py-2.5"
          >
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-[var(--ok)]" strokeWidth={1.75} />
              <h2 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                在线链路实时排行 ({sortedOnlineRules.length})
              </h2>
            </div>
            <span className="text-[11.5px] text-[var(--text-muted)]">点击编辑规则</span>
          </div>

          {sortedOnlineRules.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
              暂无已启用的在线链路规则
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12.5px]">
                <thead>
                  <tr
                    style={{
                      borderColor: 'var(--border)',
                      color: 'var(--text-muted)',
                    }}
                    className="border-b text-[11.5px]"
                  >
                    <th className="px-4 py-2 font-medium">规则 / 路径</th>
                    <th className="px-3 py-2 font-medium text-right">实时下行</th>
                    <th className="px-3 py-2 font-medium text-right">实时上行</th>
                    <th className="px-4 py-2 font-medium text-right">累计</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {sortedOnlineRules.map((r) => {
                    const rate = ruleRateMap.get(r.id);
                    const down = rate?.download_bps ?? 0;
                    const up = rate?.upload_bps ?? 0;
                    const entry = nodeMap.get(r.entry_node_id);
                    const exit = r.exit_node_id ? nodeMap.get(r.exit_node_id) : undefined;
                    const egress = r.egress_node_id
                      ? nodeMap.get(r.egress_node_id)
                      : undefined;
                    const routeParts = [entry?.name ?? `#${r.entry_node_id}`];
                    if (r.mode === 'ix_chain' && exit) routeParts.push(exit.name);
                    if (egress) routeParts.push(egress.name);
                    const routeText =
                      routeParts.length > 1
                        ? routeParts.join(' → ')
                        : `${routeParts[0]} 直连`;
                    const bd = ruleHopBreakdown.get(r.id);

                    return (
                      <tr
                        key={r.id}
                        onClick={() => onEditRule(r)}
                        className="hover:bg-[var(--bg-muted)]/60 cursor-pointer transition-colors"
                      >
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-[var(--text-primary)]">
                            {r.name}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                            <span>
                              {routeText} · :{r.listen_port}
                            </span>
                            {bd && bd.totalMs !== null && (
                              <span
                                className="font-mono tabular font-medium"
                                style={{ color: latencyStatusTextColor(bd.worst) }}
                              >
                                · {bd.inferredAny ? '~' : ''}
                                {formatLatencyMs(bd.totalMs)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td
                          className="px-3 py-2.5 text-right font-mono tabular"
                          style={{
                            color: down > 0 ? 'var(--ok)' : 'var(--text-muted)',
                          }}
                        >
                          ↓ {formatRate(down)}
                        </td>
                        <td
                          className="px-3 py-2.5 text-right font-mono tabular"
                          style={{
                            color: up > 0 ? 'var(--accent-text)' : 'var(--text-muted)',
                          }}
                        >
                          ↑ {formatRate(up)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-[11.5px] text-[var(--text-secondary)] tabular">
                          {formatBytes(r.upload_bytes + r.download_bytes)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
