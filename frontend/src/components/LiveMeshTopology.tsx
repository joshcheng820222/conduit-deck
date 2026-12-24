import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Globe,
  Network,
  Radio,
  Server,
} from 'lucide-react';
import type {
  EgressCategorySummary,
  InboundIspSummary,
  LiveMeshSnapshotResponse,
  MeasuredPeerLink,
  NodeView,
} from '../api/types';
import {
  formatMbps,
  formatRate,
  roleBadgeTone,
  roleLabel,
} from '../utils/format';
import {
  partitionMeshNodesIntoStages,
  retransColor,
  retransSeverity,
} from '../utils/liveMesh';
import { Badge, PanelHeader, StatusLed } from './ui';

interface LiveMeshTopologyProps {
  nodes: NodeView[];
  mesh: LiveMeshSnapshotResponse | null;
  onEditNode: (node: NodeView) => void;
  onNavigateNodes?: () => void;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.42);
  const cx1 = x1 + (x2 >= x1 ? dx : -dx);
  const cx2 = x2 - (x2 >= x1 ? dx : -dx);
  const midX = (x1 + 3 * cx1 + 3 * cx2 + x2) / 8;
  const midY = (y1 + 3 * y1 + 3 * y2 + y2) / 8;
  return {
    d: `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`,
    midX,
    midY,
  };
}

export function LiveMeshTopology({
  nodes,
  mesh,
  onEditNode,
  onNavigateNodes,
}: LiveMeshTopologyProps) {
  const [activeOnly, setActiveOnly] = useState(true);
  const [hoveredIspKey, setHoveredIspKey] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<number | null>(null);
  const [hoveredEgressKey, setHoveredEgressKey] = useState<string | null>(null);
  const [selectedEgressKey, setSelectedEgressKey] = useState<string | null>(null);

  const summaryMap = useMemo(
    () => new Map((mesh?.node_summaries ?? []).map((s) => [s.node_id, s])),
    [mesh],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const activeEgressKey = selectedEgressKey ?? hoveredEgressKey;

  // Build 5-column dynamic layout: [ISPs] -> [Access] -> [Transit] -> [Egress Nodes] -> [Egress Categories]
  const layout = useMemo(() => {
    const isps = (mesh?.inbound_isps ?? []).slice(0, 6);
    const categories = (mesh?.egress_categories ?? []).slice(0, 9);
    const stages = partitionMeshNodesIntoStages(nodes, mesh, activeOnly);

    const colGap = 104;
    const padX = 20;
    const topPad = 46;
    const bottomPad = 24;
    const ispW = 192;
    const nodeW = 218;
    const egW = 218;
    const ispH = 74;
    const nodeH = 92;
    const egH = 82;
    const rowGap = 14;

    const hasIspCol = isps.length > 0;
    const hasEgCol = categories.length > 0;

    let cursorX = padX;
    const ispX = cursorX;
    if (hasIspCol) cursorX += ispW + colGap;

    const stageCols = stages.map((st) => {
      const x = cursorX;
      cursorX += nodeW + colGap;
      return { ...st, x };
    });

    const egX = cursorX;
    if (hasEgCol) cursorX += egW + padX;
    else cursorX = Math.max(cursorX - colGap + padX, 760);

    const totalWidth = Math.max(840, cursorX);

    const placedIsps = isps.map((isp, idx) => ({
      isp,
      x: ispX,
      y: topPad + idx * (ispH + rowGap),
    }));

    const placedNodes = new Map<
      number,
      { node: NodeView; x: number; y: number; stage: string }
    >();
    for (const col of stageCols) {
      col.nodes.forEach((node, idx) => {
        placedNodes.set(node.id, {
          node,
          x: col.x,
          y: topPad + idx * (nodeH + rowGap),
          stage: col.stage,
        });
      });
    }

    const placedCategories = categories.map((cat, idx) => ({
      cat,
      x: egX,
      y: topPad + idx * (egH + rowGap),
    }));

    // Edges: ISP -> Node
    const ispEdges: Array<{
      key: string;
      ispKey: string;
      nodeId: number;
      bps: number;
      conns: number;
      d: string;
    }> = [];
    for (const pIsp of placedIsps) {
      for (const target of pIsp.isp.node_edges.slice(0, 6)) {
        const dst = placedNodes.get(target.node_id);
        if (!dst) continue;
        const curve = cubicBezier(
          pIsp.x + ispW,
          pIsp.y + ispH / 2,
          dst.x,
          dst.y + nodeH / 2,
        );
        ispEdges.push({
          key: `isp:${pIsp.isp.key}->${target.node_id}`,
          ispKey: pIsp.isp.key,
          nodeId: target.node_id,
          bps: target.rx_bps + target.tx_bps,
          conns: target.connections,
          d: curve.d,
        });
      }
    }

    // Edges: Peer -> Peer (kernel-measured inter-node links)
    const peerEdges: Array<{
      key: string;
      link: MeasuredPeerLink;
      d: string;
      midX: number;
      midY: number;
    }> = [];
    for (const link of mesh?.mesh_links ?? []) {
      const src = placedNodes.get(link.from_node_id);
      const dst = placedNodes.get(link.to_node_id);
      if (!src || !dst) continue;
      const forward = dst.x >= src.x;
      const x1 = forward ? src.x + nodeW : src.x;
      const y1 = src.y + nodeH / 2;
      const x2 = forward ? dst.x : dst.x + nodeW;
      const y2 = dst.y + nodeH / 2;
      const curve = cubicBezier(x1, y1, x2, y2);
      peerEdges.push({
        key: `peer:${link.from_node_id}->${link.to_node_id}`,
        link,
        d: curve.d,
        midX: curve.midX,
        midY: curve.midY,
      });
    }

    // Edges: Node -> Egress Category
    const egressEdges: Array<{
      key: string;
      nodeId: number;
      catKey: string;
      accent: string;
      bps: number;
      conns: number;
      d: string;
    }> = [];
    for (const pCat of placedCategories) {
      for (const srcInfo of pCat.cat.sources.slice(0, 8)) {
        const src = placedNodes.get(srcInfo.node_id);
        if (!src) continue;
        const curve = cubicBezier(
          src.x + nodeW,
          src.y + nodeH / 2,
          pCat.x,
          pCat.y + egH / 2,
        );
        egressEdges.push({
          key: `eg:${srcInfo.node_id}->${pCat.cat.key}`,
          nodeId: srcInfo.node_id,
          catKey: pCat.cat.key,
          accent: pCat.cat.accent,
          bps: srcInfo.tx_bps + srcInfo.rx_bps,
          conns: srcInfo.connections,
          d: curve.d,
        });
      }
    }

    let maxBottom = 260;
    for (const p of placedIsps) maxBottom = Math.max(maxBottom, p.y + ispH + bottomPad);
    for (const p of placedNodes.values()) maxBottom = Math.max(maxBottom, p.y + nodeH + bottomPad);
    for (const p of placedCategories) maxBottom = Math.max(maxBottom, p.y + egH + bottomPad);

    return {
      width: totalWidth,
      height: Math.ceil(maxBottom),
      hasIspCol,
      hasEgCol,
      ispX,
      egX,
      ispW,
      ispH,
      nodeW,
      nodeH,
      egW,
      egH,
      stageCols,
      placedIsps,
      placedNodes: Array.from(placedNodes.values()),
      placedCategories,
      ispEdges,
      peerEdges,
      egressEdges,
    };
  }, [nodes, mesh, activeOnly]);

  const onlineCount = mesh?.online_nodes ?? nodes.filter((n) => n.online).length;
  const measuredCount = mesh?.measured_nodes ?? 0;
  const hasAnyFocus =
    hoveredIspKey !== null || hoveredNodeId !== null || activeEgressKey !== null;

  const focusedCategory: EgressCategorySummary | undefined =
    (mesh?.egress_categories ?? []).find((c) => c.key === activeEgressKey) ??
    mesh?.egress_categories?.[0];

  const focusedIsp: InboundIspSummary | undefined = (mesh?.inbound_isps ?? []).find(
    (i) => i.key === hoveredIspKey,
  );

  return (
    <div className="space-y-4">
      {/* Coverage / Upgrade Hint Banner */}
      {measuredCount < onlineCount && (
        <div
          style={{
            backgroundColor: 'var(--warn-soft)',
            borderColor: 'var(--warn)',
            color: 'var(--warn-soft-fg)',
          }}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-md)] border px-3.5 py-2.5 text-[12.5px]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={1.75} />
            <span>
              当前已有 <strong className="font-mono">{measuredCount} / {onlineCount}</strong> 台在线节点上报内核{' '}
              <code className="font-mono">NETLINK_SOCK_DIAG</code> 实测流量；其余节点升级至{' '}
              <code className="font-mono">v1.8.0</code> 后即可自动展示入站运营商、跨跳重传率与落地机实际公网出站去向。
            </span>
          </div>
          {onNavigateNodes && (
            <button
              type="button"
              onClick={onNavigateNodes}
              className="rd-btn-secondary !py-1 !px-2.5 !text-[12px] shrink-0"
            >
              前往节点一键升级
            </button>
          )}
        </div>
      )}

      {/* Kernel Telemetry KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <div className="rd-surface rd-sheen px-4 py-3">
          <div className="flex items-center justify-between gap-1">
            <span className="rd-kicker text-[9.5px]">DIAG · 01</span>
            <span className="text-[11px] text-[var(--text-muted)]">实测覆盖</span>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="rd-metric text-[22px]">{measuredCount}</span>
            <span className="rd-metric-unit">/ {onlineCount} 在线</span>
          </div>
        </div>

        <div className="rd-surface rd-sheen px-4 py-3">
          <div className="flex items-center justify-between gap-1">
            <span className="rd-kicker text-[9.5px]">INGRESS</span>
            <span className="text-[11px] text-[var(--text-muted)]">入站客流</span>
          </div>
          <div
            className="rd-metric mt-2 text-[22px]"
            style={{
              color:
                (mesh?.total_ingress_bps ?? 0) > 0
                  ? 'var(--accent-text)'
                  : 'var(--text-primary)',
            }}
          >
            {formatMbps(mesh?.total_ingress_bps ?? 0)}
          </div>
        </div>

        <div className="rd-surface rd-sheen px-4 py-3">
          <div className="flex items-center justify-between gap-1">
            <span className="rd-kicker text-[9.5px]">EGRESS</span>
            <span className="text-[11px] text-[var(--text-muted)]">公网出站</span>
          </div>
          <div
            className="rd-metric mt-2 text-[22px]"
            style={{
              color:
                (mesh?.total_egress_bps ?? 0) > 0 ? 'var(--ok)' : 'var(--text-primary)',
            }}
          >
            {formatMbps(mesh?.total_egress_bps ?? 0)}
          </div>
        </div>

        <div className="rd-surface rd-sheen px-4 py-3">
          <div className="flex items-center justify-between gap-1">
            <span className="rd-kicker text-[9.5px]">SOCKETS</span>
            <span className="text-[11px] text-[var(--text-muted)]">内核连接</span>
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono text-[15px] font-semibold tabular text-[var(--text-primary)]">
            <span>TCP {mesh?.total_tcp_conns ?? 0}</span>
            <span className="text-[12px] font-normal text-[var(--text-secondary)]">
              UDP {mesh?.total_udp_conns ?? 0}
            </span>
          </div>
        </div>

        <div className="rd-surface rd-sheen px-4 py-3 col-span-2 lg:col-span-1">
          <div className="flex items-center justify-between gap-1">
            <span className="rd-kicker text-[9.5px]">
              <StatusLed
                tone={(mesh?.congested_links.length ?? 0) > 0 ? 'warn' : 'ok'}
                className="!h-[5px] !w-[5px]"
              />
              RETRANS
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">跨跳健康</span>
          </div>
          <div
            className="rd-metric mt-2 text-[20px]"
            style={{
              color:
                (mesh?.congested_links.length ?? 0) > 0 ? 'var(--warn)' : 'var(--ok)',
            }}
          >
            {(mesh?.congested_links.length ?? 0) > 0
              ? `${mesh?.congested_links.length} 条异常`
              : '全部顺畅'}
          </div>
        </div>
      </div>

      {/* Main Live Mesh Canvas */}
      <section className="rd-surface overflow-hidden">
        <div
          style={{ borderColor: 'var(--border)' }}
          className="border-b px-4 py-3"
        >
          <PanelHeader
            kicker="NETLINK_SOCK_DIAG · LIVE MESH"
            title="全链路内核实测流量拓扑（运营商接入 → 节点串联 → 公网实际出站）"
            icon={<Network className="h-3.5 w-3.5 text-[var(--accent-text)]" strokeWidth={1.75} />}
            actions={
              <div className="flex flex-wrap items-center gap-2.5">
                {selectedEgressKey && (
                  <button
                    type="button"
                    onClick={() => setSelectedEgressKey(null)}
                    className="rd-btn-secondary h-7 px-2.5 text-[11.5px]"
                  >
                    取消聚焦生态
                  </button>
                )}
                <label className="rd-well inline-flex items-center gap-2 px-2.5 py-1 text-[12px] text-[var(--text-secondary)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={activeOnly}
                    onChange={(e) => setActiveOnly(e.target.checked)}
                    className="h-3.5 w-3.5"
                  />
                  仅显示活跃实测节点
                </label>
              </div>
            }
          />
        </div>

        {measuredCount === 0 ? (
          <div className="px-6 py-12 text-center space-y-2">
            <Radio className="mx-auto h-6 w-6 text-[var(--text-muted)]" strokeWidth={1.75} />
            <div className="text-[14px] font-medium text-[var(--text-primary)]">
              等待节点上报内核实测流量快照
            </div>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              请先到「节点管理 → 一键远程升级」把在线节点升级至 <code className="font-mono">v1.8.0</code>，节点上线约 5–10 秒后此处会自动绘出完整实测流向与实际出站生态。
            </p>
          </div>
        ) : (
          <div
            className="overflow-x-auto"
            style={{
              backgroundImage:
                'linear-gradient(to right, color-mix(in srgb, var(--border) 38%, transparent) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in srgb, var(--border) 38%, transparent) 1px, transparent 1px)',
              backgroundSize: '24px 24px',
            }}
          >
            <svg
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              width={layout.width}
              height={layout.height}
              style={{ width: `${layout.width}px` }}
              className="mx-auto block min-w-[840px] max-w-full h-auto select-none"
              role="img"
              aria-label="内核实测全链路流量拓扑图"
            >
              {/* Column Titles */}
              {layout.hasIspCol && (
                <text x={layout.ispX} y={26} fill="var(--text-muted)" fontSize={11.5} fontWeight={600}>
                  接入运营商客流 ({layout.placedIsps.length})
                </text>
              )}
              {layout.stageCols.map((col) => (
                <text
                  key={col.stage}
                  x={col.x}
                  y={26}
                  fill="var(--text-muted)"
                  fontSize={11.5}
                  fontWeight={600}
                >
                  {col.label} ({col.nodes.length})
                </text>
              ))}
              {layout.hasEgCol && (
                <text x={layout.egX} y={26} fill="var(--text-muted)" fontSize={11.5} fontWeight={600}>
                  实际公网出站生态 ({layout.placedCategories.length})
                </text>
              )}

              {/* ISP -> Node Edges */}
              {layout.ispEdges.map((edge) => {
                const highlighted =
                  hoveredIspKey === edge.ispKey || hoveredNodeId === edge.nodeId;
                const dimmed = hasAnyFocus && !highlighted;
                const active = edge.bps > 0;
                return (
                  <path
                    key={edge.key}
                    d={edge.d}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={active ? (highlighted ? 3 : 2) : 1.2}
                    strokeOpacity={dimmed ? 0.12 : active ? 0.65 : 0.3}
                    strokeDasharray={active ? '7 6' : '3 5'}
                    className={active ? 'rd-flow-dash' : undefined}
                  />
                );
              })}

              {/* Node -> Node Measured Peer Edges */}
              {layout.peerEdges.map((pe) => {
                const { link } = pe;
                const totalBps = link.rx_bps + link.tx_bps;
                const active = totalBps > 0;
                const highlighted =
                  hoveredNodeId === link.from_node_id || hoveredNodeId === link.to_node_id;
                const dimmed = hasAnyFocus && !highlighted;
                const color =
                  retransSeverity(link.retrans_pct) !== 'ok'
                    ? retransColor(link.retrans_pct)
                    : 'var(--ok)';
                const pillParts = [
                  active ? formatMbps(totalBps) : `${link.connections} conn`,
                  link.avg_rtt_ms !== null && link.avg_rtt_ms !== undefined
                    ? `${link.avg_rtt_ms.toFixed(0)}ms`
                    : null,
                  link.retrans_pct >= 0.5 ? `重传${link.retrans_pct.toFixed(1)}%` : null,
                ].filter(Boolean);
                const pillText = pillParts.join(' · ');
                const pillW = Math.max(66, pillText.length * 6.5 + 16);

                return (
                  <g
                    key={pe.key}
                    style={{ opacity: dimmed ? 0.18 : 1, transition: 'opacity 150ms ease' }}
                  >
                    <path
                      d={pe.d}
                      fill="none"
                      stroke={color}
                      strokeWidth={active ? (highlighted ? 3.5 : 2.5) : 1.5}
                      strokeOpacity={active ? 0.8 : 0.4}
                      strokeDasharray={active ? '8 7' : '4 5'}
                      className={active ? 'rd-flow-dash' : undefined}
                    />
                    <g transform={`translate(${pe.midX}, ${pe.midY})`}>
                      <rect
                        x={-pillW / 2}
                        y={-10}
                        width={pillW}
                        height={20}
                        rx={6}
                        fill="var(--bg-surface-solid)"
                        stroke={link.congested ? color : 'var(--border-strong)'}
                        strokeWidth={1}
                      />
                      <text
                        x={0}
                        y={3.5}
                        textAnchor="middle"
                        fill={link.congested ? color : 'var(--text-primary)'}
                        fontSize={10}
                        fontWeight={600}
                        fontFamily="var(--font-mono)"
                      >
                        {pillText}
                      </text>
                    </g>
                  </g>
                );
              })}

              {/* Node -> Egress Category Edges */}
              {layout.egressEdges.map((edge) => {
                const highlighted =
                  activeEgressKey === edge.catKey || hoveredNodeId === edge.nodeId;
                const dimmed = hasAnyFocus && !highlighted;
                const active = edge.bps > 0;
                return (
                  <path
                    key={edge.key}
                    d={edge.d}
                    fill="none"
                    stroke={edge.accent}
                    strokeWidth={active ? (highlighted ? 3 : 2) : 1.2}
                    strokeOpacity={dimmed ? 0.1 : active ? 0.72 : 0.28}
                    strokeDasharray={active ? '7 6' : '3 5'}
                    className={active ? 'rd-flow-dash' : undefined}
                  />
                );
              })}

              {/* ISP Cards */}
              {layout.placedIsps.map(({ isp, x, y }) => {
                const totalBps = isp.rx_bps + isp.tx_bps;
                const highlighted = hoveredIspKey === isp.key;
                return (
                  <g
                    key={isp.key}
                    transform={`translate(${x}, ${y})`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredIspKey(isp.key)}
                    onMouseLeave={() => setHoveredIspKey(null)}
                  >
                    <rect
                      width={layout.ispW}
                      height={layout.ispH}
                      rx={10}
                      fill="var(--bg-surface-solid)"
                      stroke={highlighted ? 'var(--accent)' : 'var(--border-strong)'}
                      strokeWidth={highlighted ? 1.6 : 1}
                    />
                    <rect
                      x={0}
                      y={8}
                      width={3}
                      height={layout.ispH - 16}
                      rx={1.5}
                      fill="var(--accent)"
                    />
                    <text
                      x={12}
                      y={22}
                      fill="var(--text-primary)"
                      fontSize={12.5}
                      fontWeight={600}
                    >
                      {isp.label}
                    </text>
                    <text
                      x={layout.ispW - 10}
                      y={22}
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize={10.5}
                      fontFamily="var(--font-mono)"
                    >
                      {isp.connections} conn
                    </text>
                    <text x={12} y={40} fill="var(--text-muted)" fontSize={10.5}>
                      {isp.subtitle}
                    </text>
                    <text
                      x={12}
                      y={60}
                      fill={totalBps > 0 ? 'var(--accent-text)' : 'var(--text-muted)'}
                      fontSize={11}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      {formatMbps(totalBps)}
                    </text>
                    <text
                      x={layout.ispW - 10}
                      y={60}
                      textAnchor="end"
                      fill="var(--text-secondary)"
                      fontSize={10.5}
                      fontFamily="var(--font-mono)"
                    >
                      {isp.avg_rtt_ms !== null && isp.avg_rtt_ms !== undefined
                        ? `${isp.avg_rtt_ms.toFixed(0)}ms`
                        : '—'}
                    </text>
                  </g>
                );
              })}

              {/* Managed Node Cards */}
              {layout.placedNodes.map(({ node, x, y }) => {
                const sum = summaryMap.get(node.id);
                const totalBps = (sum?.ingress_bps ?? 0) + (sum?.egress_bps ?? 0);
                const isHovered = hoveredNodeId === node.id;
                const ret = sum?.retrans_pct ?? 0;
                const retSev = retransSeverity(ret);
                const barColor =
                  retSev !== 'ok'
                    ? retransColor(ret)
                    : totalBps > 0
                      ? 'var(--ok)'
                      : 'var(--border-strong)';

                return (
                  <g
                    key={node.id}
                    transform={`translate(${x}, ${y})`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                    onClick={() => onEditNode(node)}
                  >
                    <rect
                      width={layout.nodeW}
                      height={layout.nodeH}
                      rx={10}
                      fill="var(--bg-surface-solid)"
                      stroke={isHovered ? 'var(--accent)' : 'var(--border-strong)'}
                      strokeWidth={isHovered ? 1.6 : 1}
                    />
                    <rect x={0} y={8} width={3} height={layout.nodeH - 16} rx={1.5} fill={barColor} />
                    <text
                      x={12}
                      y={22}
                      fill="var(--text-primary)"
                      fontSize={12.5}
                      fontWeight={600}
                    >
                      {truncate(node.name, 16)}
                    </text>
                    <text
                      x={layout.nodeW - 10}
                      y={22}
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize={10}
                    >
                      {roleLabel(node.role)}
                    </text>
                    <text
                      x={12}
                      y={42}
                      fill="var(--text-secondary)"
                      fontSize={10.5}
                      fontFamily="var(--font-mono)"
                    >
                      TCP {sum?.tcp_established ?? 0} · UDP {sum?.udp_active ?? 0}
                    </text>
                    <text
                      x={layout.nodeW - 10}
                      y={42}
                      textAnchor="end"
                      fill={retSev !== 'ok' ? retransColor(ret) : 'var(--text-muted)'}
                      fontSize={10.5}
                      fontWeight={retSev !== 'ok' ? 600 : 400}
                      fontFamily="var(--font-mono)"
                    >
                      重传 {ret.toFixed(1)}%
                    </text>
                    <line
                      x1={10}
                      y1={56}
                      x2={layout.nodeW - 10}
                      y2={56}
                      stroke="var(--border)"
                      strokeWidth={1}
                    />
                    <text
                      x={12}
                      y={76}
                      fill={(sum?.ingress_bps ?? 0) > 0 ? 'var(--accent-text)' : 'var(--text-muted)'}
                      fontSize={10.5}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      入 {formatMbps(sum?.ingress_bps ?? 0)}
                    </text>
                    <text
                      x={layout.nodeW - 10}
                      y={76}
                      textAnchor="end"
                      fill={(sum?.egress_bps ?? 0) > 0 ? 'var(--ok)' : 'var(--text-muted)'}
                      fontSize={10.5}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      出 {formatMbps(sum?.egress_bps ?? 0)}
                    </text>
                  </g>
                );
              })}

              {/* Egress Category Cards */}
              {layout.placedCategories.map(({ cat, x, y }) => {
                const totalBps = cat.tx_bps + cat.rx_bps;
                const highlighted = activeEgressKey === cat.key;
                const topPort = cat.top_ports[0];
                return (
                  <g
                    key={cat.key}
                    transform={`translate(${x}, ${y})`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredEgressKey(cat.key)}
                    onMouseLeave={() => setHoveredEgressKey(null)}
                    onClick={() =>
                      setSelectedEgressKey((prev) => (prev === cat.key ? null : cat.key))
                    }
                  >
                    <rect
                      width={layout.egW}
                      height={layout.egH}
                      rx={10}
                      fill="var(--bg-surface-solid)"
                      stroke={highlighted ? cat.accent : 'var(--border-strong)'}
                      strokeWidth={highlighted ? 1.8 : 1}
                    />
                    <rect x={0} y={8} width={3.5} height={layout.egH - 16} rx={1.75} fill={cat.accent} />
                    <text
                      x={12}
                      y={22}
                      fill="var(--text-primary)"
                      fontSize={12.5}
                      fontWeight={600}
                    >
                      {cat.label}
                    </text>
                    <text
                      x={layout.egW - 10}
                      y={22}
                      textAnchor="end"
                      fill={cat.accent}
                      fontSize={11}
                      fontWeight={700}
                      fontFamily="var(--font-mono)"
                    >
                      {cat.share_pct.toFixed(1)}%
                    </text>
                    <text x={12} y={40} fill="var(--text-muted)" fontSize={10.5}>
                      {cat.subtitle}
                    </text>
                    <text
                      x={12}
                      y={64}
                      fill={totalBps > 0 ? 'var(--ok)' : 'var(--text-muted)'}
                      fontSize={11}
                      fontWeight={600}
                      fontFamily="var(--font-mono)"
                    >
                      {formatMbps(totalBps)}
                    </text>
                    <text
                      x={layout.egW - 10}
                      y={64}
                      textAnchor="end"
                      fill="var(--text-secondary)"
                      fontSize={10.5}
                      fontFamily="var(--font-mono)"
                    >
                      {cat.connections} conn{topPort ? ` · :${topPort.port}` : ''}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}

        {/* Contextual bottom hint */}
        <div
          style={{
            backgroundColor: 'var(--bg-muted)',
            borderColor: 'var(--border)',
          }}
          className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-[12px] text-[var(--text-secondary)]"
        >
          {focusedIsp ? (
            <span>
              <strong>{focusedIsp.label}</strong>：{focusedIsp.connections} 条连接 · 速率{' '}
              <code className="font-mono">{formatMbps(focusedIsp.rx_bps + focusedIsp.tx_bps)}</code>
              {focusedIsp.avg_rtt_ms ? ` · 平均接入 RTT ${focusedIsp.avg_rtt_ms.toFixed(1)}ms` : ''}
            </span>
          ) : hoveredNodeId !== null && nodeMap.get(hoveredNodeId) ? (
            <span>
              <strong>{nodeMap.get(hoveredNodeId)!.name}</strong>：点击节点可直接编辑配置；
              {(summaryMap.get(hoveredNodeId)?.top_egress.length ?? 0) > 0
                ? `主要出站去向：${summaryMap
                    .get(hoveredNodeId)!
                    .top_egress.map((t) => `${t.label}(${formatMbps(t.bps)})`)
                    .join(' · ')}`
                : '当前暂无公网直连出站记录'}
            </span>
          ) : (
            <span className="text-[var(--text-muted)]">
              悬停或点击任意运营商、节点或出站生态卡片可高亮对应路径；点击右侧出站生态可锁定下方来源落地机明细。
            </span>
          )}
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            内核采集: NETLINK_SOCK_DIAG (TCP_INFO + UDP)
          </span>
        </div>
      </section>

      {/* Bottom Intelligence Panels */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* 1. Measured Forwarding Chains & Congested Links */}
        <section className="rd-surface overflow-hidden">
          <div
            style={{ borderColor: 'var(--border)' }}
            className="border-b px-4 py-3"
          >
            <PanelHeader
              kicker="MEASURED CHAINS"
              title={`实测跨机串联链路 (${mesh?.measured_chains.length ?? 0})`}
              icon={<Activity className="h-3.5 w-3.5 text-[var(--ok)]" strokeWidth={1.75} />}
              actions={
                (mesh?.congested_links.length ?? 0) > 0 ? (
                  <Badge tone="warn">{mesh?.congested_links.length} 异常</Badge>
                ) : undefined
              }
            />
          </div>

          <div className="divide-y divide-[var(--border)]">
            {(mesh?.measured_chains.length ?? 0) === 0 ? (
              <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                暂无跨机实测串联流量（节点间建立活跃连接后自动串出完整路径）
              </div>
            ) : (
              mesh!.measured_chains.slice(0, 8).map((chain, idx) => {
                const sev = retransSeverity(chain.max_retrans_pct);
                return (
                  <div key={`${chain.node_ids.join('-')}-${idx}`} className="px-4 py-2.5 space-y-1">
                    <div className="flex flex-wrap items-center gap-1 text-[12.5px] font-medium text-[var(--text-primary)]">
                      {chain.node_names.map((name, i) => (
                        <span key={`${name}-${i}`} className="inline-flex items-center gap-1">
                          {i > 0 && (
                            <ArrowRight
                              className="h-3 w-3 text-[var(--text-muted)]"
                              strokeWidth={2}
                            />
                          )}
                          <span>{name}</span>
                        </span>
                      ))}
                      {chain.egress_label && (
                        <Badge tone="neutral" className="ml-1">
                          ⇒ {chain.egress_label}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      <span>速率 {formatMbps(chain.bottleneck_bps)}</span>
                      <span>
                        累计 RTT{' '}
                        {chain.total_rtt_ms !== null && chain.total_rtt_ms !== undefined
                          ? `${chain.total_rtt_ms.toFixed(1)}ms`
                          : '—'}
                      </span>
                      <span style={{ color: sev !== 'ok' ? retransColor(chain.max_retrans_pct) : undefined }}>
                        最高重传 {chain.max_retrans_pct.toFixed(2)}%
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* 2. Outbound Ecosystem Detail & Source Landing Nodes */}
        <section className="rd-surface overflow-hidden xl:col-span-2">
          <div
            style={{ borderColor: 'var(--border)' }}
            className="border-b px-4 py-3 space-y-2.5"
          >
            <PanelHeader
              kicker="PUBLIC EGRESS ATLAS"
              title="实际公网出站生态明细"
              icon={<Globe className="h-3.5 w-3.5 text-[var(--accent-text)]" strokeWidth={1.75} />}
              actions={
                <div className="flex flex-wrap gap-1.5">
                  {(mesh?.egress_categories ?? []).slice(0, 7).map((cat) => {
                    const active = focusedCategory?.key === cat.key;
                    return (
                      <button
                        key={cat.key}
                        type="button"
                        onClick={() => setSelectedEgressKey(cat.key)}
                        style={{
                          backgroundColor: active ? 'var(--bg-raised)' : 'var(--bg-muted)',
                          borderColor: active ? cat.accent : 'var(--border)',
                          color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                        }}
                        className="rounded-[var(--r-sm)] border px-2 py-0.5 font-mono text-[11px] font-medium transition-colors cursor-pointer"
                      >
                        {cat.label} ({cat.share_pct.toFixed(0)}%)
                      </button>
                    );
                  })}
                </div>
              }
            />
          </div>

          {!focusedCategory ? (
            <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
              暂无实测公网出站生态数据
            </div>
          ) : (
            <div className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className="h-2.5 w-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: focusedCategory.accent }}
                  />
                  <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                    {focusedCategory.label}
                  </span>
                  <span className="text-[12px] text-[var(--text-muted)]">
                    {focusedCategory.subtitle}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 font-mono text-[12px]">
                  <span style={{ color: 'var(--ok)' }} className="font-semibold">
                    {formatMbps(focusedCategory.tx_bps + focusedCategory.rx_bps)}
                  </span>
                  <span className="text-[var(--text-secondary)]">
                    TCP {focusedCategory.tcp_conns} · UDP {focusedCategory.udp_conns}
                  </span>
                  <span className="text-[var(--text-secondary)]">
                    RTT{' '}
                    {focusedCategory.avg_rtt_ms !== null && focusedCategory.avg_rtt_ms !== undefined
                      ? `${focusedCategory.avg_rtt_ms.toFixed(1)}ms`
                      : '—'}
                  </span>
                  {focusedCategory.top_ports.length > 0 && (
                    <span className="text-[var(--text-muted)]">
                      端口{' '}
                      {focusedCategory.top_ports
                        .map((p) => `:${p.port}(${p.share_pct.toFixed(0)}%)`)
                        .join(' ')}
                    </span>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto rounded-[var(--r-md)] border border-[var(--border)]">
                <table className="rd-table text-[12px]">
                  <thead>
                    <tr>
                      <th>出站落地 / 出口节点</th>
                      <th className="text-right">连接</th>
                      <th className="text-right">实时速率</th>
                      <th className="text-right">平均 RTT</th>
                      <th className="text-right">重传率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {focusedCategory.sources.slice(0, 8).map((src) => {
                      const nv = nodeMap.get(src.node_id);
                      const sev = retransSeverity(src.retrans_pct);
                      return (
                        <tr
                          key={src.node_id}
                          onClick={() => nv && onEditNode(nv)}
                          className="cursor-pointer"
                        >
                          <td>
                            <div className="flex items-center gap-1.5">
                              <Server className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                              <span className="font-medium text-[var(--text-primary)]">
                                {src.node_name}
                              </span>
                              {nv && (
                                <Badge tone={roleBadgeTone(nv.role)}>
                                  {roleLabel(nv.role)}
                                </Badge>
                              )}
                            </div>
                          </td>
                          <td className="text-right font-mono tabular text-[var(--text-secondary)]">
                            {src.connections}
                          </td>
                          <td
                            className="text-right font-mono tabular font-medium"
                            style={{
                              color:
                                src.tx_bps + src.rx_bps > 0
                                  ? 'var(--ok)'
                                  : 'var(--text-muted)',
                            }}
                          >
                            {formatRate(src.tx_bps + src.rx_bps)}
                          </td>
                          <td className="text-right font-mono tabular text-[var(--text-secondary)]">
                            {src.avg_rtt_ms !== null && src.avg_rtt_ms !== undefined
                              ? `${src.avg_rtt_ms.toFixed(1)}ms`
                              : '—'}
                          </td>
                          <td
                            className="text-right font-mono tabular"
                            style={{
                              color:
                                sev !== 'ok' ? retransColor(src.retrans_pct) : 'var(--text-muted)',
                            }}
                          >
                            {src.retrans_pct.toFixed(2)}%
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
