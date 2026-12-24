import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Crosshair,
  Eye,
  EyeOff,
  GitCommitHorizontal,
  Info,
  Maximize2,
  Minus,
  Move,
  Plus,
  RotateCcw,
  Spline,
  X,
} from 'lucide-react';
import type { ForwardRule } from '../../api/types';
import { formatRate, protocolLabel, roleLabel } from '../../utils/format';
import { ruleTopologyBadgeLabel } from '../../utils/ruleHops';
import {
  formatHopPillText,
  formatLatencyMs,
  formatLatencyNum,
  latencyStatusColor,
  latencyStatusSoftBg,
  latencyStatusSoftFg,
  latencyStatusTextColor,
} from '../../utils/latency';
import { Badge } from '../ui';
import { computeReachableChain, computeTopologyLayout } from './layout';
import type {
  TopoCurveStyle,
  TopoCustomPositions,
  TopoFocus,
  TopoModel,
  TopoSelection,
} from './types';

const CUSTOM_POSITIONS_KEY = 'conduit_deck_topo_positions_v1';

function loadSavedPositions(): TopoCustomPositions {
  try {
    const raw = localStorage.getItem(CUSTOM_POSITIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: TopoCustomPositions = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as { x?: unknown }).x === 'number' &&
        typeof (v as { y?: unknown }).y === 'number' &&
        Number.isFinite((v as { x: number }).x) &&
        Number.isFinite((v as { y: number }).y)
      ) {
        out[k] = { x: (v as { x: number }).x, y: (v as { y: number }).y };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function savePositions(positions: TopoCustomPositions) {
  try {
    if (Object.keys(positions).length === 0) {
      localStorage.removeItem(CUSTOM_POSITIONS_KEY);
    } else {
      localStorage.setItem(CUSTOM_POSITIONS_KEY, JSON.stringify(positions));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface TopologyCanvasProps {
  model: TopoModel;
  filterSignature: string;
  selection: TopoSelection;
  onSelect: (next: TopoSelection) => void;
  onEditRule: (rule: ForwardRule) => void;
}

export function TopologyCanvas({
  model,
  filterSignature,
  selection,
  onSelect,
  onEditRule,
}: TopologyCanvasProps) {
  const [curveStyle, setCurveStyle] = useState<TopoCurveStyle>('orthogonal');
  const [showLabels, setShowLabels] = useState<boolean>(true);
  const [dragMode, setDragMode] = useState<boolean>(false);
  const [customPositions, setCustomPositions] = useState<TopoCustomPositions>(() =>
    loadSavedPositions(),
  );
  const [hoveredFocus, setHoveredFocus] = useState<TopoFocus>(null);
  const [pinnedFocus, setPinnedFocus] = useState<TopoFocus>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 1100,
    height: 500,
  });
  const [viewportMeasured, setViewportMeasured] = useState(false);
  const [viewResetNonce, setViewResetNonce] = useState(0);
  const [transform, setTransform] = useState<{ scale: number; x: number; y: number }>({
    scale: 1,
    x: 0,
    y: 0,
  });
  const [reducedMotion, setReducedMotion] = useState(false);

  const hasInitializedViewRef = useRef(false);
  const lastFilterSigRef = useRef(filterSignature);
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const dragActionRef = useRef<
    | {
        kind: 'pan';
        startClientX: number;
        startClientY: number;
        startX: number;
        startY: number;
        moved: boolean;
      }
    | {
        kind: 'node';
        nodeId: string;
        startClientX: number;
        startClientY: number;
        startNodeX: number;
        startNodeY: number;
        moved: boolean;
      }
    | null
  >(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReducedMotion(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientWidth > 0) {
        const nextW = el.clientWidth;
        const nextH = el.clientHeight || 480;
        setViewportSize((prev) =>
          prev.width === nextW && prev.height === nextH
            ? prev
            : { width: nextW, height: nextH },
        );
        setViewportMeasured(true);
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const layout = useMemo(
    () =>
      computeTopologyLayout(model, {
        containerWidth: viewportSize.width,
        curveStyle,
        showLabels,
        customPositions,
      }),
    [model, viewportSize.width, curveStyle, showLabels, customPositions],
  );

  const fitToView = useCallback(() => {
    const el = viewportRef.current;
    const vw = el?.clientWidth || viewportSize.width;
    const vh = el?.clientHeight || viewportSize.height;
    if (vw <= 0 || vh <= 0 || layout.width <= 0 || layout.height <= 0) return;

    if (layout.isCompact) {
      setTransform({ scale: 1, x: 0, y: 0 });
      return;
    }

    const scaleX = (vw - 24) / layout.width;
    const scaleY = (vh - 24) / layout.height;
    const nextScale = Math.max(0.25, Math.min(1.15, Math.min(scaleX, scaleY)));
    const x = Math.round((vw - layout.width * nextScale) / 2);
    const y = Math.round(Math.max(8, (vh - layout.height * nextScale) / 2));
    setTransform({ scale: Number(nextScale.toFixed(3)), x, y });
  }, [layout.width, layout.height, layout.isCompact, viewportSize.width, viewportSize.height]);

  const resetToDefaultView = useCallback(() => {
    const el = viewportRef.current;
    const vw = el?.clientWidth || viewportSize.width;
    const vh = el?.clientHeight || viewportSize.height;
    if (vw <= 0 || vh <= 0 || layout.width <= 0 || layout.height <= 0) return;

    if (layout.isCompact) {
      setTransform({ scale: 1, x: 0, y: 0 });
      return;
    }

    const x = layout.width < vw ? Math.round((vw - layout.width) / 2) : 16;
    const y = layout.height < vh ? Math.round(Math.max(12, (vh - layout.height) / 2)) : 12;
    setTransform({ scale: 1, x, y });
  }, [layout.width, layout.height, layout.isCompact, viewportSize.width, viewportSize.height]);

  useEffect(() => {
    if (lastFilterSigRef.current !== filterSignature) {
      lastFilterSigRef.current = filterSignature;
      hasInitializedViewRef.current = false;
      setHoveredFocus(null);
      setPinnedFocus(null);
    }
  }, [filterSignature]);

  useEffect(() => {
    if (
      !hasInitializedViewRef.current &&
      viewportMeasured &&
      viewportSize.width > 0 &&
      layout.nodes.length > 0
    ) {
      hasInitializedViewRef.current = true;
      resetToDefaultView();
    }
  }, [
    viewportMeasured,
    viewportSize.width,
    layout.nodes.length,
    filterSignature,
    viewResetNonce,
    resetToDefaultView,
  ]);

  // Native non-passive wheel zoom centered on pointer cursor
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (layout.isCompact) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const prev = transformRef.current;
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      const nextScale = Math.max(0.25, Math.min(2.2, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      const nextX = px - (px - prev.x) * ratio;
      const nextY = py - (py - prev.y) * ratio;
      setTransform({ scale: nextScale, x: nextX, y: nextY });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [layout.isCompact]);

  const zoomAroundCenter = (factor: number) => {
    const vw = viewportSize.width;
    const vh = viewportSize.height;
    const cx = vw / 2;
    const cy = vh / 2;
    setTransform((prev) => {
      const nextScale = Math.max(0.25, Math.min(2.2, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: cx - (cx - prev.x) * ratio,
        y: cy - (cy - prev.y) * ratio,
      };
    });
  };

  const resetCustomPositions = () => {
    hasInitializedViewRef.current = false;
    setCustomPositions({});
    savePositions({});
    setViewResetNonce((n) => n + 1);
  };

  const activeFocus: TopoFocus = useMemo(() => {
    if (hoveredFocus) return hoveredFocus;
    if (pinnedFocus) return pinnedFocus;
    if (selection?.kind === 'node') return { kind: 'node', nodeId: selection.nodeId };
    if (selection?.kind === 'edge') return { kind: 'edge', edgeId: selection.edgeId };
    return null;
  }, [hoveredFocus, pinnedFocus, selection]);

  const chain = useMemo(
    () => computeReachableChain(activeFocus, model.routes),
    [activeFocus, model.routes],
  );

  const sortedRoutes = useMemo(() => {
    return [...chain.routes].sort((a, b) => {
      if (a.totalMs !== null && b.totalMs !== null) {
        if (a.totalMs !== b.totalMs) return a.totalMs - b.totalMs;
      } else if (a.totalMs !== null) {
        return -1;
      } else if (b.totalMs !== null) {
        return 1;
      }
      if (b.knownHops !== a.knownHops) return b.knownHops - a.knownHops;
      return a.rule.id - b.rule.id;
    });
  }, [chain.routes]);

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || layout.isCompact) return;
    if ((e.target as HTMLElement).closest('[data-topo-interactive="true"]')) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    dragActionRef.current = {
      kind: 'pan',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startX: transformRef.current.x,
      startY: transformRef.current.y,
      moved: false,
    };
  };

  const handleNodePointerDown = (
    e: React.PointerEvent<SVGGElement>,
    nodeId: string,
    nodeX: number,
    nodeY: number,
  ) => {
    if (!dragMode || layout.isCompact || e.button !== 0) return;
    e.stopPropagation();
    viewportRef.current?.setPointerCapture(e.pointerId);
    dragActionRef.current = {
      kind: 'node',
      nodeId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startNodeX: nodeX,
      startNodeY: nodeY,
      moved: false,
    };
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const act = dragActionRef.current;
    if (!act) return;
    const dx = e.clientX - act.startClientX;
    const dy = e.clientY - act.startClientY;
    if (!act.moved && Math.hypot(dx, dy) > 5) {
      act.moved = true;
    }
    if (!act.moved) return;

    if (act.kind === 'pan') {
      setTransform((prev) => ({
        ...prev,
        x: act.startX + dx,
        y: act.startY + dy,
      }));
    } else if (act.kind === 'node') {
      const scale = transformRef.current.scale || 1;
      const nx = Math.round(act.startNodeX + dx / scale);
      const ny = Math.round(act.startNodeY + dy / scale);
      setCustomPositions((prev) => ({
        ...prev,
        [act.nodeId]: { x: nx, y: ny },
      }));
    }
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const act = dragActionRef.current;
    if (!act) return;
    dragActionRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (act.moved) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 60);
      if (act.kind === 'node') {
        setCustomPositions((prev) => {
          savePositions(prev);
          return prev;
        });
      }
    } else if (act.kind === 'pan') {
      setPinnedFocus(null);
    }
  };

  const handleNodeClick = (nodeId: string) => {
    if (suppressClickRef.current) return;
    if (layout.isCompact) {
      if (pinnedFocus?.kind === 'node' && pinnedFocus.nodeId === nodeId) {
        onSelect({ kind: 'node', nodeId });
      } else {
        setPinnedFocus({ kind: 'node', nodeId });
      }
      return;
    }
    onSelect({ kind: 'node', nodeId });
  };

  const handleEdgeClick = (edgeId: string) => {
    if (suppressClickRef.current) return;
    if (layout.isCompact) {
      if (pinnedFocus?.kind === 'edge' && pinnedFocus.edgeId === edgeId) {
        onSelect({ kind: 'edge', edgeId });
      } else {
        setPinnedFocus({ kind: 'edge', edgeId });
      }
      return;
    }
    onSelect({ kind: 'edge', edgeId });
  };

  const hasCustomPositions = Object.keys(customPositions).length > 0;
  const focusedNode =
    activeFocus?.kind === 'node' ? model.nodeById.get(activeFocus.nodeId) : undefined;
  const focusedEdge =
    activeFocus?.kind === 'edge' ? model.edgeById.get(activeFocus.edgeId) : undefined;

  const viewportHeight = layout.isCompact
    ? Math.max(360, Math.min(620, layout.height + 24))
    : Math.max(460, Math.min(760, Math.max(layout.height + 40, 480)));

  return (
    <div className="space-y-4">
      {/* Canvas Card */}
      <section className="rd-surface overflow-hidden">
        {/* Toolbar */}
        <div
          style={{
            borderColor: 'var(--border)',
            backgroundColor: 'var(--bg-muted)',
          }}
          className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            {/* Curve vs Orthogonal toggle */}
            <div
              style={{
                backgroundColor: 'var(--bg-surface-solid)',
                borderColor: 'var(--border)',
              }}
              className="inline-flex rounded-[var(--r-md)] border p-0.5 text-[12px]"
            >
              <button
                type="button"
                onClick={() => setCurveStyle('smooth')}
                style={{
                  backgroundColor: curveStyle === 'smooth' ? 'var(--bg-muted)' : 'transparent',
                  color:
                    curveStyle === 'smooth' ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
                className="inline-flex items-center gap-1 rounded-[var(--r-xs)] px-2 py-1 font-medium transition-colors cursor-pointer"
              >
                <Spline className="h-3.5 w-3.5" strokeWidth={1.75} />
                平滑曲线
              </button>
              <button
                type="button"
                onClick={() => setCurveStyle('orthogonal')}
                style={{
                  backgroundColor:
                    curveStyle === 'orthogonal' ? 'var(--bg-muted)' : 'transparent',
                  color:
                    curveStyle === 'orthogonal'
                      ? 'var(--text-primary)'
                      : 'var(--text-secondary)',
                }}
                className="inline-flex items-center gap-1 rounded-[var(--r-xs)] px-2 py-1 font-medium transition-colors cursor-pointer"
              >
                <GitCommitHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
                直角折线
              </button>
            </div>

            {/* Labels toggle */}
            <button
              type="button"
              onClick={() => setShowLabels((v) => !v)}
              style={{
                backgroundColor: showLabels ? 'var(--bg-surface-solid)' : 'transparent',
                borderColor: 'var(--border)',
                color: showLabels ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-[var(--r-sm)] border px-2.5 text-[12px] font-medium transition-colors hover:border-[var(--border-strong)] cursor-pointer"
            >
              {showLabels ? (
                <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
              ) : (
                <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
              <span>{showLabels ? '隐藏端口与目标名' : '显示端口与目标名'}</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Drag reposition controls (desktop) */}
            {!layout.isCompact && (
              <>
                <button
                  type="button"
                  onClick={() => setDragMode((v) => !v)}
                  style={{
                    backgroundColor: dragMode ? 'var(--accent-soft)' : 'var(--bg-surface-solid)',
                    borderColor: dragMode ? 'var(--accent)' : 'var(--border)',
                    color: dragMode ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[var(--r-sm)] border px-2.5 text-[12px] font-medium transition-colors cursor-pointer"
                  title="开启后可拖拽节点卡片自定义排版位置"
                >
                  <Move className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{dragMode ? '拖拽调位中' : '拖拽调位'}</span>
                </button>

                {hasCustomPositions && (
                  <button
                    type="button"
                    onClick={resetCustomPositions}
                    style={{
                      backgroundColor: 'var(--bg-surface-solid)',
                      borderColor: 'var(--border)',
                    }}
                    className="inline-flex h-8 items-center gap-1 rounded-[var(--r-sm)] border px-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    title="清除手动拖拽位置并恢复自动对齐"
                  >
                    <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>自动对齐排版</span>
                  </button>
                )}
              </>
            )}

            {/* Zoom controls */}
            {!layout.isCompact && (
              <div
                style={{
                  backgroundColor: 'var(--bg-surface-solid)',
                  borderColor: 'var(--border)',
                }}
                className="inline-flex items-center rounded-[var(--r-md)] border p-0.5 font-mono text-[11.5px]"
              >
                <button
                  type="button"
                  onClick={() => zoomAroundCenter(0.88)}
                  aria-label="缩小画布"
                  className="rounded-[var(--r-xs)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  onClick={resetToDefaultView}
                  title="重置为 100% 视图"
                  className="min-w-[44px] rounded-[var(--r-xs)] px-1 py-0.5 text-center tabular text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
                >
                  {Math.round(transform.scale * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => zoomAroundCenter(1.14)}
                  aria-label="放大画布"
                  className="rounded-[var(--r-xs)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  onClick={fitToView}
                  className="ml-0.5 inline-flex items-center gap-1 rounded-[var(--r-xs)] px-2 py-0.5 font-sans text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  title="自适应画布视角"
                >
                  <Crosshair className="h-3 w-3" strokeWidth={1.75} />
                  自适应
                </button>
              </div>
            )}
          </div>
        </div>

        {/* SVG Interactive Viewport */}
        <div
          ref={viewportRef}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
          style={{
            height: `${viewportHeight}px`,
            backgroundImage:
              'linear-gradient(to right, color-mix(in srgb, var(--border) 42%, transparent) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in srgb, var(--border) 42%, transparent) 1px, transparent 1px)',
            backgroundSize: '24px 24px',
            touchAction: layout.isCompact ? 'pan-y' : 'none',
          }}
          className={`relative w-full overflow-hidden select-none ${
            layout.isCompact ? 'overflow-y-auto' : 'cursor-grab active:cursor-grabbing'
          }`}
        >
          <svg
            width={layout.isCompact ? layout.width : '100%'}
            height={layout.isCompact ? layout.height : '100%'}
            className="block"
            role="img"
            aria-label="多跳链路实时延迟拓扑画布"
          >
            <g
              transform={
                layout.isCompact
                  ? undefined
                  : `translate(${transform.x}, ${transform.y}) scale(${transform.scale})`
              }
            >
              {/* Column Headers */}
              {layout.columns.map((col) => (
                <text
                  key={col.key}
                  x={col.x}
                  y={col.y}
                  fill="var(--text-muted)"
                  fontSize={11.5}
                  fontWeight={600}
                >
                  {col.label} ({col.count})
                </text>
              ))}

              {/* Edges */}
              {layout.edges.map((edge) => {
                const isFocused = activeFocus ? chain.edgeIds.has(edge.id) : false;
                const dimmed = Boolean(activeFocus && !isFocused);
                const statusColor = latencyStatusColor(edge.hopLatency.status);
                const activeTraffic = edge.uploadBps + edge.downloadBps > 0;
                const isSelected =
                  selection?.kind === 'edge' && selection.edgeId === edge.id;

                const stroke =
                  edge.hopLatency.status === 'unknown'
                    ? 'var(--border-strong)'
                    : statusColor;
                const baseWidth = isSelected || isFocused ? 2.8 : activeTraffic ? 2.2 : 1.7;

                return (
                  <g
                    key={edge.id}
                    data-topo-interactive="true"
                    style={{
                      opacity: dimmed ? 0.2 : 1,
                      transition: 'opacity 150ms ease',
                    }}
                    className="cursor-pointer"
                    onMouseEnter={() => {
                      if (!layout.isCompact) setHoveredFocus({ kind: 'edge', edgeId: edge.id });
                    }}
                    onMouseLeave={() => {
                      if (!layout.isCompact) setHoveredFocus(null);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleEdgeClick(edge.id);
                    }}
                  >
                    {/* Wide hit target */}
                    <path d={edge.d} fill="none" stroke="transparent" strokeWidth={18} />

                    {/* Base path */}
                    <path
                      d={edge.d}
                      fill="none"
                      stroke={stroke}
                      strokeOpacity={
                        edge.hopLatency.status === 'unknown'
                          ? 0.75
                          : isFocused || isSelected
                            ? 0.92
                            : 0.55
                      }
                      strokeWidth={baseWidth}
                      strokeDasharray={
                        edge.hopLatency.status === 'unknown' ? '5 4' : undefined
                      }
                    />

                    {/* Live traffic pulse overlay */}
                    {activeTraffic && !reducedMotion && (
                      <path
                        d={edge.d}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={baseWidth}
                        strokeDasharray="7 8"
                        strokeLinecap="round"
                        className="rd-flow-dash"
                      />
                    )}

                    {/* Non-overlapping latency pill */}
                    <g transform={`translate(${edge.pill.x}, ${edge.pill.y})`}>
                      <rect
                        x={-edge.pill.width / 2}
                        y={-edge.pill.height / 2}
                        width={edge.pill.width}
                        height={edge.pill.height}
                        rx={edge.pill.subText ? 3 : 2}
                        fill="var(--bg-surface-solid)"
                        stroke={
                          isSelected || isFocused
                            ? stroke
                            : edge.hopLatency.status === 'unknown'
                              ? 'var(--border)'
                              : stroke
                        }
                        strokeOpacity={isSelected || isFocused ? 1 : 0.65}
                        strokeWidth={isSelected || isFocused ? 1.5 : 1}
                      />
                      <text
                        x={0}
                        y={edge.pill.subText ? -2.5 : 3.5}
                        textAnchor="middle"
                        fill={
                          edge.hopLatency.status === 'unknown'
                            ? 'var(--text-muted)'
                            : latencyStatusTextColor(edge.hopLatency.status)
                        }
                        fontSize={10.5}
                        fontWeight={600}
                        fontFamily="var(--font-mono)"
                      >
                        {edge.pill.text}
                      </text>
                      {edge.pill.subText && (
                        <text
                          x={0}
                          y={11}
                          textAnchor="middle"
                          fill="var(--text-muted)"
                          fontSize={9.5}
                          fontFamily="var(--font-mono)"
                        >
                          {truncateText(edge.pill.subText, 22)}
                        </text>
                      )}
                    </g>
                  </g>
                );
              })}

              {/* Node & Target Cards */}
              {layout.nodes.map((node) => {
                const isFocused = activeFocus ? chain.nodeIds.has(node.id) : false;
                const dimmed = Boolean(activeFocus && !isFocused);
                const isSelected =
                  selection?.kind === 'node' && selection.nodeId === node.id;
                const statusColor = latencyStatusColor(node.worstStatus);
                const hasTraffic = node.uploadBps + node.downloadBps > 0;
                const isTarget = node.kind === 'target';
                const roleText = isTarget
                  ? '落地目标'
                  : node.nodeView
                    ? roleLabel(node.nodeView.role)
                    : '节点';

                return (
                  <g
                    key={node.id}
                    data-topo-interactive="true"
                    transform={`translate(${node.x}, ${node.y})`}
                    style={{
                      opacity: dimmed ? 0.22 : 1,
                      transition: 'opacity 150ms ease',
                    }}
                    className={
                      dragMode && !layout.isCompact ? 'cursor-move' : 'cursor-pointer'
                    }
                    onPointerDown={(e) => handleNodePointerDown(e, node.id, node.x, node.y)}
                    onMouseEnter={() => {
                      if (!layout.isCompact) setHoveredFocus({ kind: 'node', nodeId: node.id });
                    }}
                    onMouseLeave={() => {
                      if (!layout.isCompact) setHoveredFocus(null);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleNodeClick(node.id);
                    }}
                  >
                    <rect
                      width={node.width}
                      height={node.height}
                      rx={3}
                      fill="var(--bg-surface-solid)"
                      stroke={
                        isSelected || isFocused
                          ? statusColor === 'var(--text-muted)'
                            ? 'var(--accent)'
                            : statusColor
                          : node.worstStatus === 'bad'
                            ? 'var(--err)'
                            : 'var(--border-strong)'
                      }
                      strokeWidth={isSelected || isFocused ? 1.75 : 1}
                    />
                    {/* 3px Left Status Bar */}
                    <rect
                      x={0}
                      y={0}
                      width={3}
                      height={node.height}
                      rx={1}
                      fill={
                        node.worstStatus === 'unknown'
                          ? 'var(--border-strong)'
                          : statusColor
                      }
                    />

                    {/* Worst-hop status dot */}
                    <circle
                      cx={15}
                      cy={22}
                      r={4}
                      fill={statusColor}
                      className={node.worstStatus === 'bad' && !reducedMotion ? 'rd-pulse-dot' : undefined}
                    />

                    {/* Name / Host */}
                    <text
                      x={25}
                      y={26}
                      fill="var(--text-primary)"
                      fontSize={12.5}
                      fontWeight={600}
                      fontFamily={isTarget ? 'var(--font-mono)' : 'var(--font-sans)'}
                    >
                      {truncateText(node.title, isTarget ? 18 : 15)}
                    </text>

                    {/* Role badge text */}
                    <text
                      x={node.width - 10}
                      y={25}
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize={10}
                    >
                      {node.kind === 'node' && !node.online ? '离线' : roleText}
                    </text>

                    {/* Subtitle / IP + port summary */}
                    {showLabels ? (
                      <>
                        <text
                          x={13}
                          y={47}
                          fill="var(--text-secondary)"
                          fontSize={11}
                          fontFamily="var(--font-mono)"
                        >
                          {truncateText(node.subtitle, 24)}
                        </text>
                        <text
                          x={13}
                          y={64}
                          fill="var(--text-muted)"
                          fontSize={10.5}
                          fontFamily="var(--font-mono)"
                        >
                          {truncateText(
                            node.portSummary || (isTarget ? 'Target' : '未分配端口'),
                            24,
                          )}
                        </text>
                      </>
                    ) : (
                      <text
                        x={13}
                        y={52}
                        fill="var(--text-muted)"
                        fontSize={11}
                        fontFamily="var(--font-mono)"
                      >
                        {isTarget ? '目标端点' : `${node.nodeView?.region || '节点'}`}
                      </text>
                    )}

                    {/* Footer live bps or rule status */}
                    <line
                      x1={11}
                      y1={node.height - 23}
                      x2={node.width - 11}
                      y2={node.height - 23}
                      stroke="var(--border)"
                      strokeWidth={1}
                    />
                    {hasTraffic ? (
                      <>
                        <text
                          x={13}
                          y={node.height - 8}
                          fill="var(--ok)"
                          fontSize={10.5}
                          fontWeight={600}
                          fontFamily="var(--font-mono)"
                        >
                          ↓{formatRate(node.downloadBps)}
                        </text>
                        <text
                          x={node.width - 13}
                          y={node.height - 8}
                          textAnchor="end"
                          fill="var(--accent-text)"
                          fontSize={10.5}
                          fontWeight={600}
                          fontFamily="var(--font-mono)"
                        >
                          ↑{formatRate(node.uploadBps)}
                        </text>
                      </>
                    ) : (
                      <text
                        x={13}
                        y={node.height - 8}
                        fill="var(--text-muted)"
                        fontSize={10.5}
                        fontFamily="var(--font-mono)"
                      >
                        {node.kind === 'node' && node.nodeView
                          ? `CPU ${node.nodeView.cpu_usage !== null ? `${node.nodeView.cpu_usage.toFixed(0)}%` : '—'} · ${node.nodeView.active_connections} conn`
                          : `规则 ${node.targetRuleIds?.length ?? 1} 条`}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        </div>

        {/* Mobile compact focus bar */}
        {layout.isCompact && activeFocus && (focusedNode || focusedEdge) && (
          <div
            style={{
              backgroundColor: 'var(--bg-muted)',
              borderColor: 'var(--border)',
            }}
            className="flex items-center justify-between gap-2 border-t px-3.5 py-2 text-[12px]"
          >
            <div className="min-w-0 flex items-center gap-2">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{
                  backgroundColor: latencyStatusColor(
                    focusedNode?.worstStatus ?? focusedEdge?.hopLatency.status ?? 'unknown',
                  ),
                }}
              />
              <span className="truncate font-medium text-[var(--text-primary)]">
                {focusedNode
                  ? `${focusedNode.title} (${chain.routes.length} 条链路)`
                  : focusedEdge
                    ? `${model.nodeById.get(focusedEdge.sourceId)?.title ?? ''} → ${
                        model.nodeById.get(focusedEdge.targetId)?.title ?? ''
                      }`
                    : ''}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className="rd-btn-primary h-7 px-2.5 text-[11.5px]"
                onClick={() => {
                  if (focusedNode) onSelect({ kind: 'node', nodeId: focusedNode.id });
                  else if (focusedEdge) onSelect({ kind: 'edge', edgeId: focusedEdge.id });
                }}
              >
                <Info className="h-3 w-3" strokeWidth={1.75} />
                查看详情
              </button>
              <button
                type="button"
                aria-label="清除聚焦"
                className="rounded-[var(--r-sm)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-surface-solid)] cursor-pointer"
                onClick={() => {
                  setPinnedFocus(null);
                  onSelect(null);
                }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Desktop helper bar */}
        {!layout.isCompact && (
          <div
            style={{
              backgroundColor: 'var(--bg-muted)',
              borderColor: 'var(--border)',
            }}
            className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-1.5 text-[11.5px] text-[var(--text-muted)]"
          >
            <span>
              {dragMode
                ? '拖拽节点卡片可手动调整排版位置（自动保存到本地），拖拽空白处平移画布。'
                : '悬停节点或连线高亮全链路；点击节点或连线打开延迟历史与详情抽屉；滚轮缩放、拖拽空白处平移。'}
            </span>
            <span className="font-mono tabular">
              {model.nodes.length} 节点 · {model.edges.length} 跳边 · {model.routes.length} 条路径
            </span>
          </div>
        )}
      </section>

      {/* Bottom Route Latency Breakdown Panel */}
      <section
        style={{ borderLeftColor: 'var(--accent)' }}
        className="rd-surface overflow-hidden border-l-[3px]"
      >
        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5"
        >
          <div className="flex items-center gap-2">
            <Maximize2 className="h-4 w-4 text-[var(--accent-text)]" strokeWidth={1.75} />
            <h2 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              路径延迟明细
            </h2>
            <Badge tone="neutral" className="font-mono text-[11px]">
              {sortedRoutes.length} 条
            </Badge>
            {activeFocus && (
              <Badge tone="accent" className="text-[11px]">
                已聚焦：
                {focusedNode
                  ? focusedNode.title
                  : focusedEdge
                    ? `${model.nodeById.get(focusedEdge.sourceId)?.title ?? ''} → ${
                        model.nodeById.get(focusedEdge.targetId)?.title ?? ''
                      }`
                    : '选中链路'}
              </Badge>
            )}
          </div>
          <span className="text-[11.5px] text-[var(--text-muted)]">
            按端到端总延迟升序 · 点击行编辑规则，点击单跳查看延迟历史
          </span>
        </div>

        {sortedRoutes.length === 0 ? (
          <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
            当前聚焦或筛选条件下暂无完整转发路径
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {sortedRoutes.map((route) => {
              const parts = route.hops.map((h) =>
                h.latency.displayMs !== null
                  ? `${h.latency.inferred ? '~' : ''}${formatLatencyNum(h.latency.displayMs)}`
                  : '?',
              );
              const totalText =
                route.totalMs !== null
                  ? `${route.inferredHops > 0 ? '~' : ''}${formatLatencyMs(route.totalMs)}`
                  : route.knownHops > 0
                    ? `${formatLatencyMs(
                        route.hops.reduce((s, h) => s + (h.latency.displayMs ?? 0), 0),
                      )} (缺 ${route.missingHops} 跳)`
                    : '未测';
              const arithmeticText = `${parts.join(' + ')} = ${totalText} · ${route.hopCount}跳`;

              return (
                <div
                  key={route.key}
                  onClick={() => onEditRule(route.rule)}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-[var(--bg-muted)]/60 cursor-pointer transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: latencyStatusColor(route.worstStatus) }}
                      />
                      <span className="font-medium text-[13px] text-[var(--text-primary)]">
                        {route.rule.name}
                      </span>
                      <Badge tone={route.rule.mode === 'ix_chain' ? 'accent' : 'neutral'}>
                        {ruleTopologyBadgeLabel(route.rule)}
                      </Badge>
                      <Badge tone="neutral">{protocolLabel(route.rule.protocol)}</Badge>
                      {route.inferredHops > 0 && (
                        <Badge tone="warn">含同节点对参考</Badge>
                      )}
                      {route.missingHops > 0 && (
                        <Badge tone="neutral">缺 {route.missingHops} 跳采样</Badge>
                      )}
                    </div>

                    {/* Hop chain pills */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-mono">
                      {route.hops.map((hop, idx) => (
                        <span
                          key={`${route.key}-${hop.edgeId}-${idx}`}
                          className="inline-flex items-center gap-1"
                        >
                          {idx === 0 && (
                            <span className="text-[var(--text-secondary)]">{hop.fromTitle}</span>
                          )}
                          <ArrowRight
                            className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
                            strokeWidth={1.75}
                          />
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelect({ kind: 'edge', edgeId: hop.edgeId });
                            }}
                            style={{
                              backgroundColor: latencyStatusSoftBg(hop.latency.status),
                              color: latencyStatusSoftFg(hop.latency.status),
                            }}
                            className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11px] font-medium hover:opacity-85 cursor-pointer"
                            title="点击查看此跳延迟历史"
                          >
                            {formatHopPillText(hop.latency)}
                          </button>
                          <ArrowRight
                            className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
                            strokeWidth={1.75}
                          />
                          <span className="text-[var(--text-secondary)]">{hop.toTitle}</span>
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="shrink-0 text-right font-mono text-[12px] tabular">
                    <div
                      className="font-semibold"
                      style={{ color: latencyStatusTextColor(route.worstStatus) }}
                    >
                      {arithmeticText}
                    </div>
                    {route.uploadBps + route.downloadBps > 0 && (
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        ↓{formatRate(route.downloadBps)} · ↑{formatRate(route.uploadBps)}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
