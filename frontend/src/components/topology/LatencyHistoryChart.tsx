import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { HopLatencyPoint } from '../../api/types';
import {
  computeLatencyStats,
  formatLatencyMs,
  latencyStatusColor,
  latencyStatusTextColor,
  type ResolvedHopLatency,
} from '../../utils/latency';

interface LatencyHistoryChartProps {
  ruleId: number;
  nodeId: number;
  target: string;
  currentLatency: ResolvedHopLatency;
}

const WINDOW_OPTIONS = [
  { secs: 600, label: '10m' },
  { secs: 1800, label: '30m' },
  { secs: 3600, label: '1h' },
] as const;

function formatClock(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function niceCeilMs(peak: number): number {
  if (!Number.isFinite(peak) || peak <= 0) return 80;
  const steps = [20, 40, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 800, 1000, 1500, 2000];
  for (const s of steps) {
    if (s >= peak * 1.15) return s;
  }
  return Math.ceil((peak * 1.2) / 500) * 500;
}

export function LatencyHistoryChart({
  ruleId,
  nodeId,
  target,
  currentLatency,
}: LatencyHistoryChartProps) {
  const [windowSecs, setWindowSecs] = useState<number>(1800);
  const [points, setPoints] = useState<HopLatencyPoint[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number>(480);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = (w: number) => {
      if (w > 0) setWidth(w);
    };
    sync(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      sync(entries[0]?.contentRect.width ?? el.clientWidth);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setHoverIdx(null);

    const fetchSeries = async (silent: boolean) => {
      try {
        const res = await api.latencyHistory({
          window_secs: windowSecs,
          rule_id: ruleId,
          node_id: nodeId,
        });
        if (cancelled) return;
        const matched = res.series.find(
          (s) => s.rule_id === ruleId && s.node_id === nodeId,
        );
        setPoints(matched?.points ?? []);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        if (!silent) {
          setError(err instanceof Error ? err.message : '拉取历史延迟失败');
        }
      } finally {
        if (!cancelled && !silent) {
          setLoading(false);
        }
      }
    };

    void fetchSeries(false);
    const timer = window.setInterval(() => {
      void fetchSeries(true);
    }, 10_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [ruleId, nodeId, windowSecs]);

  const stats = useMemo(() => computeLatencyStats(points), [points]);

  const svgW = Math.max(320, Math.round(width));
  const svgH = 186;
  const padL = 44;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const maxY = useMemo(() => {
    let peak = 0;
    for (const pt of points) {
      if (pt.rtt_ms !== null && pt.rtt_ms > peak) {
        peak = pt.rtt_ms;
      }
    }
    return niceCeilMs(peak);
  }, [points]);

  const coords = useMemo(() => {
    if (points.length === 0) return [];
    const minTs = points[0].ts;
    const maxTs = points[points.length - 1].ts;
    const spanTs = Math.max(1, maxTs - minTs);
    return points.map((pt, idx) => {
      const x =
        points.length === 1
          ? padL + plotW / 2
          : padL + ((pt.ts - minTs) / spanTs) * plotW;
      const y =
        pt.rtt_ms !== null
          ? padT + plotH - Math.min(1, Math.max(0, pt.rtt_ms / maxY)) * plotH
          : null;
      return { idx, x, y, pt };
    });
  }, [points, maxY, plotW, plotH]);

  const lineSegments = useMemo(() => {
    const segments: string[] = [];
    const areas: string[] = [];
    let currentPts: { x: number; y: number }[] = [];

    const flush = () => {
      if (currentPts.length === 0) return;
      if (currentPts.length >= 2) {
        const line = currentPts
          .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
          .join(' ');
        segments.push(line);
        const baseline = (padT + plotH).toFixed(1);
        areas.push(
          `${line} L ${currentPts[currentPts.length - 1].x.toFixed(1)} ${baseline} L ${currentPts[0].x.toFixed(1)} ${baseline} Z`,
        );
      }
      currentPts = [];
    };

    for (const c of coords) {
      if (c.y !== null) {
        currentPts.push({ x: c.x, y: c.y });
      } else {
        flush();
      }
    }
    flush();
    return { segments, areas };
  }, [coords, plotH]);

  const hovered = hoverIdx !== null && coords[hoverIdx] ? coords[hoverIdx] : null;
  const strokeColor = latencyStatusColor(currentLatency.status);

  const handlePointerAtX = (clientX: number, rect: DOMRect) => {
    if (coords.length === 0 || rect.width <= 0) return;
    const relX = ((clientX - rect.left) / rect.width) * svgW;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < coords.length; i++) {
      const dist = Math.abs(coords[i].x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    setHoverIdx(bestIdx);
  };

  const yTicks = [0, 0.5, 1];
  const xTickIndices =
    coords.length >= 3
      ? [0, Math.floor((coords.length - 1) / 2), coords.length - 1]
      : coords.map((_, i) => i);

  return (
    <div
      style={{
        borderColor: 'var(--border)',
        backgroundColor: 'var(--bg-canvas)',
      }}
      className="rounded-[var(--r-md)] border p-3.5 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-[var(--text-primary)]">
            历史 RTT 趋势
          </div>
          <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
            目标 {target}
          </div>
        </div>

        <div
          style={{
            backgroundColor: 'var(--bg-muted)',
            borderColor: 'var(--border)',
          }}
          className="inline-flex rounded-[var(--r-sm)] border p-0.5 text-[11.5px]"
          role="group"
          aria-label="延迟历史时间窗口"
        >
          {WINDOW_OPTIONS.map((opt) => {
            const active = windowSecs === opt.secs;
            return (
              <button
                key={opt.secs}
                type="button"
                onClick={() => setWindowSecs(opt.secs)}
                style={{
                  backgroundColor: active ? 'var(--bg-surface-solid)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
                className="rounded-[var(--r-xs)] px-2 py-0.5 font-mono font-medium transition-colors cursor-pointer"
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Stats strip */}
      <div className="grid grid-cols-5 gap-2 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2.5 py-2 text-center font-mono tabular">
        <div>
          <div className="text-[10.5px] text-[var(--text-muted)]">均值</div>
          <div className="text-[12px] font-semibold text-[var(--text-primary)]">
            {formatLatencyMs(stats.avg)}
          </div>
        </div>
        <div>
          <div className="text-[10.5px] text-[var(--text-muted)]">最小</div>
          <div className="text-[12px] font-semibold text-[var(--ok)]">
            {formatLatencyMs(stats.min)}
          </div>
        </div>
        <div>
          <div className="text-[10.5px] text-[var(--text-muted)]">P95</div>
          <div className="text-[12px] font-semibold text-[var(--text-primary)]">
            {formatLatencyMs(stats.p95)}
          </div>
        </div>
        <div>
          <div className="text-[10.5px] text-[var(--text-muted)]">最大</div>
          <div className="text-[12px] font-semibold text-[var(--warn-soft-fg)]">
            {formatLatencyMs(stats.max)}
          </div>
        </div>
        <div>
          <div className="text-[10.5px] text-[var(--text-muted)]">丢包</div>
          <div
            className="text-[12px] font-semibold"
            style={{
              color:
                stats.lossPct >= 10
                  ? 'var(--err)'
                  : stats.lossPct >= 1
                    ? 'var(--warn-soft-fg)'
                    : 'var(--text-primary)',
            }}
          >
            {stats.sampleCount > 0 ? `${stats.lossPct.toFixed(1)}%` : '—'}
          </div>
        </div>
      </div>

      {/* Hover readout */}
      <div className="flex items-center justify-between text-[11.5px] font-mono tabular">
        {hovered ? (
          <>
            <span className="text-[var(--text-secondary)]">
              {formatClock(hovered.pt.ts)}
            </span>
            <span className="flex items-center gap-3">
              <span
                style={{
                  color:
                    hovered.pt.rtt_ms === null
                      ? 'var(--err)'
                      : latencyStatusTextColor(currentLatency.status),
                }}
              >
                {hovered.pt.rtt_ms !== null
                  ? `RTT ${formatLatencyMs(hovered.pt.rtt_ms)}`
                  : '探测超时'}
              </span>
              <span className="text-[var(--text-muted)]">
                丢包 {hovered.pt.loss_pct.toFixed(1)}%
              </span>
            </span>
          </>
        ) : (
          <>
            <span className="text-[var(--text-muted)]">
              {points.length > 0
                ? `共 ${points.length} 个采样点 (10s 粒度)`
                : '悬停图表可查看单点延迟'}
            </span>
            <span className="text-[var(--text-muted)]">
              阈值 60ms / 120ms
            </span>
          </>
        )}
      </div>

      <div ref={wrapRef} className="w-full">
        {loading && points.length === 0 ? (
          <div className="flex h-[170px] items-center justify-center text-[12px] text-[var(--text-muted)]">
            正在加载历史延迟采样…
          </div>
        ) : error && points.length === 0 ? (
          <div className="flex h-[170px] items-center justify-center text-[12px] text-[var(--err)]">
            {error}
          </div>
        ) : points.length === 0 ? (
          <div className="flex h-[170px] items-center justify-center text-center text-[12px] text-[var(--text-muted)] px-4">
            暂无该时间窗口内的延迟采样（节点每 10s 探测一次，稍后自动刷新）
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="h-[186px] w-full select-none touch-none"
            role="img"
            aria-label="单跳延迟历史折线图"
            onMouseLeave={() => setHoverIdx(null)}
            onMouseMove={(e) => handlePointerAtX(e.clientX, e.currentTarget.getBoundingClientRect())}
            onTouchMove={(e) => {
              const touch = e.touches[0];
              if (touch) {
                handlePointerAtX(touch.clientX, e.currentTarget.getBoundingClientRect());
              }
            }}
            onTouchEnd={() => setHoverIdx(null)}
          >
            {/* Y gridlines */}
            {yTicks.map((ratio) => {
              const y = padT + plotH - ratio * plotH;
              const val = Math.round(maxY * ratio);
              return (
                <g key={ratio}>
                  <line
                    x1={padL}
                    y1={y}
                    x2={svgW - padR}
                    y2={y}
                    stroke="var(--border)"
                    strokeWidth={1}
                    strokeDasharray={ratio === 0 ? undefined : '3 4'}
                  />
                  <text
                    x={padL - 6}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--text-muted)"
                    fontSize={10}
                    fontFamily="var(--font-mono)"
                  >
                    {val}
                  </text>
                </g>
              );
            })}

            {/* Threshold guide lines (60ms warn, 120ms bad) */}
            {60 < maxY && (
              <line
                x1={padL}
                y1={padT + plotH - (60 / maxY) * plotH}
                x2={svgW - padR}
                y2={padT + plotH - (60 / maxY) * plotH}
                stroke="var(--warn)"
                strokeOpacity={0.55}
                strokeWidth={1}
                strokeDasharray="4 4"
              />
            )}
            {120 < maxY && (
              <line
                x1={padL}
                y1={padT + plotH - (120 / maxY) * plotH}
                x2={svgW - padR}
                y2={padT + plotH - (120 / maxY) * plotH}
                stroke="var(--err)"
                strokeOpacity={0.55}
                strokeWidth={1}
                strokeDasharray="4 4"
              />
            )}

            {/* X-axis labels */}
            {xTickIndices.map((idx, order) => {
              const c = coords[idx];
              if (!c) return null;
              return (
                <text
                  key={`${idx}-${order}`}
                  x={c.x}
                  y={svgH - 6}
                  textAnchor={
                    order === 0
                      ? 'start'
                      : order === xTickIndices.length - 1
                        ? 'end'
                        : 'middle'
                  }
                  fill="var(--text-muted)"
                  fontSize={10}
                  fontFamily="var(--font-mono)"
                >
                  {formatClock(c.pt.ts)}
                </text>
              );
            })}

            {/* Area & line segments */}
            {lineSegments.areas.map((d, i) => (
              <path
                key={`area-${i}`}
                d={d}
                fill={strokeColor}
                fillOpacity={0.14}
                stroke="none"
              />
            ))}
            {lineSegments.segments.map((d, i) => (
              <path
                key={`line-${i}`}
                d={d}
                fill="none"
                stroke={strokeColor}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}

            {/* Single-point or timeout markers */}
            {coords.map((c) => {
              if (c.pt.rtt_ms === null) {
                return (
                  <circle
                    key={`loss-${c.idx}`}
                    cx={c.x}
                    cy={padT + plotH - 3}
                    r={2.5}
                    fill="var(--err)"
                  />
                );
              }
              if (coords.length === 1 && c.y !== null) {
                return (
                  <circle
                    key={`single-${c.idx}`}
                    cx={c.x}
                    cy={c.y}
                    r={3.5}
                    fill={strokeColor}
                  />
                );
              }
              return null;
            })}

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
                  cy={hovered.y ?? padT + plotH - 3}
                  r={4}
                  fill={hovered.pt.rtt_ms === null ? 'var(--err)' : strokeColor}
                  stroke="var(--bg-surface-solid)"
                  strokeWidth={1.5}
                />
              </g>
            )}
          </svg>
        )}
      </div>
    </div>
  );
}
