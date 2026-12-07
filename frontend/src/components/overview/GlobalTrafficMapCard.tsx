import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  GitBranch,
  MapPin,
  Maximize2,
  Minus,
  Plus,
  Radio,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type {
  ForwardRule,
  HopLatencyReport,
  LiveTrafficResponse,
  NodeLiveRate,
  NodeView,
  RuleLiveRate,
} from '../../api/types';
import {
  formatRate,
  roleBadgeTone,
  roleLabel,
} from '../../utils/format';
import {
  loadNodeGeoOverrides,
  PRESET_CITIES,
  resolveGeoFromText,
  resolveNodeGeo,
  saveNodeGeoOverrides,
  type GeoOverride,
  type GeoPlace,
  type ResolvedNodeGeo,
} from '../../utils/geo';
import {
  buildHopLatencyIndex,
  formatLatencyMs,
  latencyStatusBadgeTone,
  resolveHopLatency,
  worstLatencyStatus,
  type LatencyStatus,
} from '../../utils/latency';
import {
  getEnabledStageNodes,
  getRuleNodeIds,
  getRuleStages,
  isEgressStageKind,
} from '../../utils/ruleHops';
import { isLandAt } from '../../utils/worldLandGrid';
import { Badge } from '../ui';

export interface GlobalTrafficMapCardProps {
  nodes: NodeView[];
  rules: ForwardRule[];
  live: LiveTrafficResponse | null;
  hopLatencies: HopLatencyReport[];
  onNavigate: (tab: 'overview' | 'rules' | 'nodes' | 'topology' | 'flow') => void;
}

interface MapEndpoint {
  key: string;
  kind: 'node' | 'target';
  node?: NodeView;
  nodeId?: number;
  label: string;
  cityName: string;
  enName: string;
  flag: string;
  lat: number;
  lon: number;
  online: boolean;
  uploadBps: number;
  downloadBps: number;
  totalBps: number;
  targetHosts?: string[];
}

interface AggregatedArc {
  key: string;
  fromKey: string;
  toKey: string;
  fromNodeId?: number;
  toNodeId?: number;
  ruleIds: number[];
  ruleNames: string[];
  enabledCount: number;
  uploadBps: number;
  downloadBps: number;
  totalBps: number;
  worstStatus: LatencyStatus;
  displayMs: number | null;
  lossPct: number;
  bowSign: 1 | -1;
}

interface CameraState {
  centerLon: number;
  centerLat: number;
  pxPerDegLon: number;
  refLat: number;
}

interface ProjectedEndpoint extends MapEndpoint {
  uLon: number;
  x: number;
  y: number;
}

interface ProjectedArc extends AggregatedArc {
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  x2: number;
  y2: number;
  midX: number;
  midY: number;
  highlighted: boolean;
  dimmed: boolean;
}

type HoverTarget =
  | {
      kind: 'node';
      key: string;
      x: number;
      y: number;
      endpoint: ProjectedEndpoint;
    }
  | {
      kind: 'arc';
      key: string;
      x: number;
      y: number;
      arc: ProjectedArc;
      fromLabel: string;
      toLabel: string;
    };

interface ThemePalette {
  key: string;
  isDark: boolean;
  bgCanvas: string;
  bgSurfaceSolid: string;
  bgMuted: string;
  border: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentText: string;
  ok: string;
  warn: string;
  err: string;
  landRgb: string;
  landCoastRgb: string;
  gridLine: string;
}

const DEFAULT_LIGHT_PALETTE: ThemePalette = {
  key: 'light',
  isDark: false,
  bgCanvas: '#f4f4f4',
  bgSurfaceSolid: '#ffffff',
  bgMuted: '#e8e8e8',
  border: '#d0d0d0',
  borderStrong: '#a8a8a8',
  textPrimary: '#161616',
  textSecondary: '#525252',
  textMuted: '#6f6f6f',
  accent: '#0f62fe',
  accentText: '#0f62fe',
  ok: '#198038',
  warn: '#b28600',
  err: '#da1e28',
  landRgb: '82, 82, 82',
  landCoastRgb: '22, 22, 22',
  gridLine: 'rgba(15, 98, 254, 0.055)',
};

function parseCssColorToRgb(color: string, fallback: [number, number, number]): [number, number, number] {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
    } else if (hex.length === 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
    }
  }
  const rgbMatch = trimmed.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  }
  return fallback;
}

function rgbaFromCss(color: string, alpha: number, fallback: [number, number, number]): string {
  const [r, g, b] = parseCssColorToRgb(color, fallback);
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

function readThemePalette(): ThemePalette {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return DEFAULT_LIGHT_PALETTE;
  }
  const root = document.documentElement;
  const isDark = root.getAttribute('data-theme') === 'dark';
  const cs = getComputedStyle(root);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;

  const textMuted = v('--text-muted', isDark ? '#8d8d8d' : '#6f6f6f');
  const textSecondary = v('--text-secondary', isDark ? '#c6c6c6' : '#525252');
  const landTuple = parseCssColorToRgb(textMuted, isDark ? [141, 141, 141] : [111, 111, 111]);
  const coastTuple = parseCssColorToRgb(textSecondary, isDark ? [198, 198, 198] : [82, 82, 82]);
  const accent = v('--accent', '#0f62fe');
  const bgCanvas = v('--bg-canvas', isDark ? '#161616' : '#f4f4f4');
  const bgSurfaceSolid = v('--bg-surface-solid', isDark ? '#262626' : '#ffffff');

  return {
    key: `${isDark ? 'dark' : 'light'}:${bgCanvas}:${bgSurfaceSolid}:${accent}`,
    isDark,
    bgCanvas,
    bgSurfaceSolid,
    bgMuted: v('--bg-muted', isDark ? '#333333' : '#e8e8e8'),
    border: v('--border', isDark ? '#393939' : '#d0d0d0'),
    borderStrong: v('--border-strong', isDark ? '#525252' : '#a8a8a8'),
    textPrimary: v('--text-primary', isDark ? '#ffffff' : '#161616'),
    textSecondary,
    textMuted,
    accent,
    accentText: v('--accent-text', isDark ? '#78a9ff' : '#0f62fe'),
    ok: v('--ok', isDark ? '#42be65' : '#198038'),
    warn: v('--warn', isDark ? '#f1c21b' : '#b28600'),
    err: v('--err', isDark ? '#fa4d56' : '#da1e28'),
    landRgb: `${landTuple[0]}, ${landTuple[1]}, ${landTuple[2]}`,
    landCoastRgb: `${coastTuple[0]}, ${coastTuple[1]}, ${coastTuple[2]}`,
    gridLine: rgbaFromCss(accent, isDark ? 0.06 : 0.05, [15, 98, 254]),
  };
}

function unwrapLon(lon: number, cutLon: number): number {
  return cutLon + ((((lon - cutLon) % 360) + 360) % 360);
}

function chooseOptimalCutLon(
  points: { key: string; lon: number }[],
  arcs: { fromKey: string; toKey: string }[],
): number {
  if (points.length === 0) return -180;
  const pointByKey = new Map(points.map((p) => [p.key, p]));
  let bestCut = -180;
  let bestCrossed = Infinity;
  let bestSpan = Infinity;
  let bestClearance = -Infinity;

  for (let cut = -180; cut < 180; cut += 5) {
    let minU = Infinity;
    let maxU = -Infinity;
    let minClear = Infinity;
    const uMap = new Map<string, number>();

    for (const p of points) {
      const u = unwrapLon(p.lon, cut);
      uMap.set(p.key, u);
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      const c = Math.min(u - cut, cut + 360 - u);
      if (c < minClear) minClear = c;
    }

    let crossed = 0;
    for (const a of arcs) {
      const p1 = pointByKey.get(a.fromKey);
      const p2 = pointByKey.get(a.toKey);
      if (!p1 || !p2) continue;
      const u1 = uMap.get(a.fromKey) ?? unwrapLon(p1.lon, cut);
      const u2 = uMap.get(a.toKey) ?? unwrapLon(p2.lon, cut);
      if (Math.abs(u2 - u1) > 180) crossed += 1;
    }

    const span = maxU - minU;
    if (
      crossed < bestCrossed ||
      (crossed === bestCrossed &&
        (span < bestSpan - 0.5 ||
          (Math.abs(span - bestSpan) <= 0.5 && minClear > bestClearance)))
    ) {
      bestCrossed = crossed;
      bestSpan = span;
      bestClearance = minClear;
      bestCut = cut;
    }
  }

  return bestCut;
}

function latAspectFor(refLat: number): number {
  return Math.max(0.55, Math.min(1, Math.cos((refLat * Math.PI) / 180)));
}

function computeFitCamera(
  points: { lon: number; lat: number }[],
  cutLon: number,
  width: number,
  height: number,
): CameraState {
  if (points.length === 0 || width <= 0 || height <= 0) {
    const refLat = 18;
    const aspect = latAspectFor(refLat);
    const pxPerDegLon = Math.max(1.2, Math.min((width * 0.92) / 345, (height * 0.88 * aspect) / 138));
    return {
      centerLon: 15,
      centerLat: 18,
      pxPerDegLon,
      refLat,
    };
  }

  let minU = Infinity;
  let maxU = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const p of points) {
    const u = unwrapLon(p.lon, cutLon);
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
  }

  const centerLon = (minU + maxU) / 2;
  const centerLat = Math.max(-52, Math.min(72, (minLat + maxLat) / 2));
  const refLat = Math.max(-55, Math.min(60, centerLat));
  const aspect = latAspectFor(refLat);

  const lonSpan = Math.max(36, (maxU - minU) * 1.32 + 16);
  const latSpan = Math.max(20, (maxLat - minLat) * 1.42 + 12);

  const fitByWidth = (width * 0.84) / lonSpan;
  const fitByHeight = (height * 0.78 * aspect) / latSpan;
  const minWorldLon = Math.max(1.15, (width * 0.88) / 360);
  const pxPerDegLon = Math.max(minWorldLon, Math.min(18, Math.min(fitByWidth, fitByHeight)));

  return {
    centerLon,
    centerLat,
    pxPerDegLon,
    refLat,
  };
}

function quadPoint(
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
  t: number,
): [number, number] {
  const mt = 1 - t;
  return [
    mt * mt * x1 + 2 * mt * t * cx + t * t * x2,
    mt * mt * y1 + 2 * mt * t * cy + t * t * y2,
  ];
}

function quadTangent(
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
  t: number,
): [number, number] {
  const mt = 1 - t;
  return [
    2 * mt * (cx - x1) + 2 * t * (x2 - cx),
    2 * mt * (cy - y1) + 2 * t * (y2 - cy),
  ];
}

function distancePointToQuadratic(
  px: number,
  py: number,
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
): { dist: number; t: number } {
  let bestDist = Infinity;
  let bestT = 0.5;
  const samples = 18;
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const [qx, qy] = quadPoint(x1, y1, cx, cy, x2, y2, t);
    const d = Math.hypot(px - qx, py - qy);
    if (d < bestDist) {
      bestDist = d;
      bestT = t;
    }
  }
  return { dist: bestDist, t: bestT };
}

function statusColor(status: LatencyStatus, palette: ThemePalette): string {
  switch (status) {
    case 'good':
      return palette.ok;
    case 'warn':
      return palette.warn;
    case 'bad':
      return palette.err;
    case 'unknown':
    default:
      return palette.accent;
  }
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export function GlobalTrafficMapCard({
  nodes,
  rules,
  live,
  hopLatencies,
  onNavigate,
}: GlobalTrafficMapCardProps) {
  const [selectedNodeId, setSelectedNodeId] = useState<number | null>(null);
  const [nodeSearch, setNodeSearch] = useState('');
  const [geoOverrides, setGeoOverrides] = useState<Record<number, GeoOverride>>(() =>
    loadNodeGeoOverrides(),
  );
  const [pickerNodeId, setPickerNodeId] = useState<number | null>(null);
  const [cityQuery, setCityQuery] = useState('');
  const [expanded, setExpanded] = useState(false);

  const [palette, setPalette] = useState<ThemePalette>(() => readThemePalette());
  const [reducedMotion, setReducedMotion] = useState<boolean>(() =>
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  // Sync palette with Light/Dark theme attribute mutations
  useEffect(() => {
    const update = () => setPalette(readThemePalette());
    update();
    const obs = new MutationObserver(update);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMotion = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener('change', onMotion);
    return () => {
      obs.disconnect();
      mq.removeEventListener('change', onMotion);
    };
  }, []);

  // Reset selected node if it disappears from nodes list
  useEffect(() => {
    if (selectedNodeId !== null && !nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [nodes, selectedNodeId]);

  // Escape & body scroll lock for expanded modal
  useEffect(() => {
    if (!expanded) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setExpanded(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [expanded]);

  const nodeRateMap = useMemo(() => {
    const map = new Map<number, NodeLiveRate>();
    for (const r of live?.node_rates ?? []) {
      map.set(r.node_id, r);
    }
    return map;
  }, [live]);

  const ruleRateMap = useMemo(() => {
    const map = new Map<number, RuleLiveRate>();
    for (const r of live?.rule_rates ?? []) {
      map.set(r.rule_id, r);
    }
    return map;
  }, [live]);

  const hopIndex = useMemo(() => buildHopLatencyIndex(hopLatencies), [hopLatencies]);

  const nodeGeoMap = useMemo(() => {
    const map = new Map<number, ResolvedNodeGeo | null>();
    for (const n of nodes) {
      map.set(n.id, resolveNodeGeo(n, geoOverrides));
    }
    return map;
  }, [nodes, geoOverrides]);

  const sortedNodes = useMemo(() => {
    return [...nodes].sort((a, b) => {
      const ra = nodeRateMap.get(a.id);
      const rb = nodeRateMap.get(b.id);
      const bpsA = (ra?.upload_bps ?? 0) + (ra?.download_bps ?? 0);
      const bpsB = (rb?.upload_bps ?? 0) + (rb?.download_bps ?? 0);
      if (bpsB !== bpsA) return bpsB - bpsA;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.id - b.id;
    });
  }, [nodes, nodeRateMap]);

  const maxNodeBps = useMemo(() => {
    let maxVal = 0;
    for (const n of nodes) {
      const r = nodeRateMap.get(n.id);
      const bps = (r?.upload_bps ?? 0) + (r?.download_bps ?? 0);
      if (bps > maxVal) maxVal = bps;
    }
    return Math.max(1, maxVal);
  }, [nodes, nodeRateMap]);

  const filteredNodes = useMemo(() => {
    const q = nodeSearch.trim().toLowerCase();
    if (!q) return sortedNodes;
    return sortedNodes.filter((n) => {
      const geo = nodeGeoMap.get(n.id);
      return (
        n.name.toLowerCase().includes(q) ||
        n.region.toLowerCase().includes(q) ||
        n.public_ip.toLowerCase().includes(q) ||
        n.private_ip.toLowerCase().includes(q) ||
        (geo && (geo.name.toLowerCase().includes(q) || geo.enName.toLowerCase().includes(q)))
      );
    });
  }, [sortedNodes, nodeSearch, nodeGeoMap]);

  const filteredPresetCities = useMemo(() => {
    const q = cityQuery.trim().toLowerCase();
    if (!q) return PRESET_CITIES;
    return PRESET_CITIES.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.enName.toLowerCase().includes(q) ||
        c.countryCode.toLowerCase().includes(q) ||
        (c.iata && c.iata.toLowerCase().includes(q)),
    );
  }, [cityQuery]);

  const unlocatedNodes = useMemo(
    () => nodes.filter((n) => !nodeGeoMap.get(n.id)),
    [nodes, nodeGeoMap],
  );

  // Build map endpoints (configured located nodes + distinct resolved target cities) and aggregated directed arcs
  const { endpoints, arcs, maxArcBps } = useMemo(() => {
    const endpointMap = new Map<string, MapEndpoint>();
    const nodeById = new Map(nodes.map((n) => [n.id, n]));

    for (const n of nodes) {
      const geo = nodeGeoMap.get(n.id);
      if (!geo) continue;
      const rate = nodeRateMap.get(n.id);
      const up = rate?.upload_bps ?? 0;
      const down = rate?.download_bps ?? 0;
      endpointMap.set(`node:${n.id}`, {
        key: `node:${n.id}`,
        kind: 'node',
        node: n,
        nodeId: n.id,
        label: n.name,
        cityName: geo.name,
        enName: geo.enName,
        flag: geo.flag,
        lat: geo.lat,
        lon: geo.lon,
        online: n.online,
        uploadBps: up,
        downloadBps: down,
        totalBps: up + down,
      });
    }

    interface ArcAccum {
      fromKey: string;
      toKey: string;
      fromNodeId?: number;
      toNodeId?: number;
      ruleIds: number[];
      ruleNames: string[];
      enabledCount: number;
      uploadBps: number;
      downloadBps: number;
      statuses: LatencyStatus[];
      worstRttMs: number | null;
      worstLossPct: number;
    }

    const arcMap = new Map<string, ArcAccum>();

    const addDirectedHop = (
      fromKey: string,
      toKey: string,
      rule: ForwardRule,
      fromNodeId: number,
      toNodeId: number | undefined,
      targetStr: string | undefined,
    ) => {
      if (fromKey === toKey) return;
      const epA = endpointMap.get(fromKey);
      const epB = endpointMap.get(toKey);
      if (!epA || !epB) return;

      const pairKey = `${fromKey}->${toKey}`;
      let acc = arcMap.get(pairKey);
      if (!acc) {
        acc = {
          fromKey,
          toKey,
          fromNodeId,
          toNodeId,
          ruleIds: [],
          ruleNames: [],
          enabledCount: 0,
          uploadBps: 0,
          downloadBps: 0,
          statuses: [],
          worstRttMs: null,
          worstLossPct: 0,
        };
        arcMap.set(pairKey, acc);
      }

      if (!acc.ruleIds.includes(rule.id)) {
        acc.ruleIds.push(rule.id);
        acc.ruleNames.push(rule.name);
        if (rule.enabled) {
          acc.enabledCount += 1;
          const rRate = ruleRateMap.get(rule.id);
          if (rRate) {
            acc.uploadBps += rRate.upload_bps;
            acc.downloadBps += rRate.download_bps;
          }
        }
      }

      const lat = resolveHopLatency({
        hopLatencies,
        hopIndex,
        rules,
        rule,
        fromNodeId,
        toNodeId,
        target: targetStr,
      });
      if (lat.status !== 'unknown') {
        acc.statuses.push(lat.status);
        if (lat.displayMs !== null) {
          acc.worstRttMs =
            acc.worstRttMs === null ? lat.displayMs : Math.max(acc.worstRttMs, lat.displayMs);
        }
        acc.worstLossPct = Math.max(acc.worstLossPct, lat.lossPct);
      }
    };

    for (const rule of rules) {
      const stages = getRuleStages(rule);
      const activeByStage = stages
        .map((st) => ({ st, eps: getEnabledStageNodes(st) }))
        .filter((s) => s.eps.length > 0);
      if (activeByStage.length === 0) continue;

      for (let sIdx = 0; sIdx < activeByStage.length - 1; sIdx += 1) {
        const fromEps = activeByStage[sIdx].eps;
        const toEps = activeByStage[sIdx + 1].eps;
        for (const fromEp of fromEps) {
          if (!nodeById.has(fromEp.node_id)) continue;
          for (const toEp of toEps) {
            if (!nodeById.has(toEp.node_id)) continue;
            addDirectedHop(
              `node:${fromEp.node_id}`,
              `node:${toEp.node_id}`,
              rule,
              fromEp.node_id,
              toEp.node_id,
              undefined,
            );
          }
        }
      }

      const lastEps = activeByStage[activeByStage.length - 1].eps;
      const seenTargetCitiesForRule = new Set<string>();
      for (const leafEp of lastEps) {
        const leafGeo = nodeGeoMap.get(leafEp.node_id);
        if (!leafGeo) continue;

        for (const target of rule.targets) {
          if (!target.enabled) continue;
          const targetPlace = resolveGeoFromText(target.host);
          if (!targetPlace) continue;
          if (targetPlace.id === leafGeo.placeId) continue;
          if (
            Math.abs(targetPlace.lat - leafGeo.lat) <= 0.35 &&
            Math.abs(targetPlace.lon - leafGeo.lon) <= 0.35
          ) {
            continue;
          }

          const tKey = `target:${targetPlace.id}`;
          const existingTarget = endpointMap.get(tKey);
          const hostLabel = `${target.host}:${target.port}`;
          if (!existingTarget) {
            endpointMap.set(tKey, {
              key: tKey,
              kind: 'target',
              label: `${targetPlace.name}`,
              cityName: targetPlace.name,
              enName: targetPlace.enName,
              flag: targetPlace.flag,
              lat: targetPlace.lat,
              lon: targetPlace.lon,
              online: true,
              uploadBps: 0,
              downloadBps: 0,
              totalBps: 0,
              targetHosts: [hostLabel],
            });
          } else if (existingTarget.targetHosts && !existingTarget.targetHosts.includes(hostLabel)) {
            existingTarget.targetHosts.push(hostLabel);
          }

          if (!seenTargetCitiesForRule.has(tKey)) {
            seenTargetCitiesForRule.add(tKey);
            const ruleRate = rule.enabled ? ruleRateMap.get(rule.id) : undefined;
            if (ruleRate) {
              const tEp = endpointMap.get(tKey)!;
              tEp.uploadBps += ruleRate.upload_bps;
              tEp.downloadBps += ruleRate.download_bps;
              tEp.totalBps = tEp.uploadBps + tEp.downloadBps;
            }
          }
          addDirectedHop(
            `node:${leafEp.node_id}`,
            tKey,
            rule,
            leafEp.node_id,
            undefined,
            hostLabel,
          );
        }
      }
    }

    const arcList: AggregatedArc[] = [];
    let maxBps = 0;
    for (const [key, acc] of arcMap.entries()) {
      const totalBps = acc.uploadBps + acc.downloadBps;
      if (totalBps > maxBps) maxBps = totalBps;
      const reverseKey = `${acc.toKey}->${acc.fromKey}`;
      const bowSign: 1 | -1 = arcMap.has(reverseKey) && acc.fromKey > acc.toKey ? -1 : 1;
      arcList.push({
        key,
        fromKey: acc.fromKey,
        toKey: acc.toKey,
        fromNodeId: acc.fromNodeId,
        toNodeId: acc.toNodeId,
        ruleIds: acc.ruleIds,
        ruleNames: acc.ruleNames,
        enabledCount: acc.enabledCount,
        uploadBps: acc.uploadBps,
        downloadBps: acc.downloadBps,
        totalBps,
        worstStatus: worstLatencyStatus(acc.statuses),
        displayMs: acc.worstRttMs,
        lossPct: acc.worstLossPct,
        bowSign,
      });
    }

    return {
      endpoints: Array.from(endpointMap.values()),
      arcs: arcList,
      maxArcBps: Math.max(1, maxBps),
    };
  }, [nodes, rules, nodeGeoMap, nodeRateMap, ruleRateMap, hopLatencies, hopIndex]);

  // Selected node detail summary for left inspector
  const selectedNode = useMemo(
    () => (selectedNodeId !== null ? nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [nodes, selectedNodeId],
  );
  const selectedNodeGeo = selectedNode ? nodeGeoMap.get(selectedNode.id) ?? null : null;

  const selectedNodeRules = useMemo(() => {
    if (!selectedNode) return [];
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    return rules
      .filter((r) => getRuleNodeIds(r).includes(selectedNode.id))
      .map((r) => {
        const rate = ruleRateMap.get(r.id);
        const totalBps = (rate?.upload_bps ?? 0) + (rate?.download_bps ?? 0);
        const stages = getRuleStages(r);
        const stageIdx = stages.findIndex((st) =>
          st.nodes.some((ep) => ep.node_id === selectedNode.id),
        );
        const curStage = stageIdx >= 0 ? stages[stageIdx] : undefined;
        const nextStage = stageIdx >= 0 ? stages[stageIdx + 1] : undefined;
        const nextEps = nextStage ? getEnabledStageNodes(nextStage) : [];
        const nextNodeId = nextEps[0]?.node_id;

        let peerLabel = '节点落地';
        if (nextNodeId) {
          const nextName = nodeById.get(nextNodeId)?.name ?? `#${nextNodeId}`;
          peerLabel =
            nextEps.length > 1
              ? `→ ${nextName} (+${nextEps.length - 1})`
              : `→ ${nextName}`;
        } else if (curStage?.kind === 'entry') {
          peerLabel = '直连目标';
        } else if (curStage?.kind === 'exit') {
          peerLabel = 'IX 落地';
        } else if (curStage && isEgressStageKind(curStage.kind)) {
          peerLabel = '出口落地';
        }
        const firstTarget = r.targets.find((t) => t.enabled);
        const targetStr = firstTarget ? `${firstTarget.host}:${firstTarget.port}` : undefined;
        const lat = resolveHopLatency({
          hopLatencies,
          hopIndex,
          rules,
          rule: r,
          fromNodeId: selectedNode.id,
          toNodeId: nextNodeId,
          target: nextNodeId ? undefined : targetStr,
        });
        return { rule: r, totalBps, peerLabel, lat };
      })
      .sort((a, b) => b.totalBps - a.totalBps || Number(b.rule.enabled) - Number(a.rule.enabled));
  }, [selectedNode, nodes, rules, ruleRateMap, hopLatencies, hopIndex]);

  // Optimal cut meridian and focus point subset
  const cutLon = useMemo(() => chooseOptimalCutLon(endpoints, arcs), [endpoints, arcs]);

  const focusPoints = useMemo(() => {
    if (selectedNodeId === null) return endpoints;
    const selectedKey = `node:${selectedNodeId}`;
    const connectedKeys = new Set<string>([selectedKey]);
    for (const a of arcs) {
      if (a.fromKey === selectedKey) connectedKeys.add(a.toKey);
      if (a.toKey === selectedKey) connectedKeys.add(a.fromKey);
    }
    const subset = endpoints.filter((ep) => connectedKeys.has(ep.key));
    return subset.length > 0 ? subset : endpoints;
  }, [selectedNodeId, endpoints, arcs]);

  // Left-rail total summary & sparkline
  const totalUp = live?.total_upload_bps ?? 0;
  const totalDown = live?.total_download_bps ?? 0;
  const onlineCount = nodes.filter((n) => n.online).length;
  const sparkBars = useMemo(() => {
    const pts = (live?.history ?? []).slice(-16);
    if (pts.length === 0) return new Array<number>(16).fill(0);
    if (pts.length < 16) {
      return [...new Array<number>(16 - pts.length).fill(0), ...pts.map((p) => p.upload_bps + p.download_bps)];
    }
    return pts.map((p) => p.upload_bps + p.download_bps);
  }, [live]);
  const maxSparkBar = Math.max(1, ...sparkBars);

  // Canvas & camera state (inline and expanded reuse MapViewport component)
  const assignNodeOverride = useCallback((nodeId: number, place: GeoPlace | null) => {
    setGeoOverrides((prev) => {
      const next = { ...prev };
      if (!place) {
        delete next[nodeId];
      } else {
        next[nodeId] = {
          placeId: place.id,
          name: place.name,
          enName: place.enName,
          countryCode: place.countryCode,
          flag: place.flag,
          lat: place.lat,
          lon: place.lon,
        };
      }
      saveNodeGeoOverrides(next);
      return next;
    });
    setPickerNodeId(null);
    setCityQuery('');
  }, []);

  const renderCanvasCard = (isModal: boolean) => (
    <MapCanvasViewport
      endpoints={endpoints}
      focusPoints={focusPoints}
      arcs={arcs}
      maxArcBps={maxArcBps}
      cutLon={cutLon}
      selectedNodeId={selectedNodeId}
      selectedNode={selectedNode}
      selectedNodeGeo={selectedNodeGeo}
      unlocatedCount={unlocatedNodes.length}
      palette={palette}
      reducedMotion={reducedMotion}
      isModal={isModal}
      onSelectNode={(id) => setSelectedNodeId((prev) => (prev === id ? null : id))}
      onToggleExpanded={() => setExpanded((prev) => !prev)}
      onNavigate={onNavigate}
    />
  );

  return (
    <>
      <section className="rd-surface overflow-hidden" aria-label="全球节点流量航线总览">
        <div className="grid grid-cols-1 lg:grid-cols-[312px_minmax(0,1fr)]">
          {/* Left Column: Configured Node Selector & Live Traffic Inspector */}
          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex flex-col border-b lg:border-b-0 lg:border-r bg-[var(--bg-surface)]"
          >
            {/* All Nodes Summary Item */}
            <button
              type="button"
              onClick={() => setSelectedNodeId(null)}
              style={{
                borderColor: 'var(--border)',
                borderLeftColor: selectedNodeId === null ? 'var(--accent)' : 'transparent',
                backgroundColor: selectedNodeId === null ? 'var(--bg-surface-solid)' : 'transparent',
              }}
              className="w-full border-b border-l-[3px] px-3.5 py-3 text-left transition-colors hover:bg-[var(--bg-muted)]/60 cursor-pointer"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                      全部节点
                    </span>
                    <span className="rounded-[2px] border border-[var(--border)] bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10.5px] tabular text-[var(--text-secondary)]">
                      {onlineCount}/{nodes.length} 在线
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-[17px] font-semibold leading-tight tabular text-[var(--text-primary)]">
                    {formatRate(totalUp + totalDown)}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] tabular text-[var(--text-muted)]">
                    <span style={{ color: totalUp > 0 ? 'var(--accent-text)' : undefined }}>
                      ↑ {formatRate(totalUp)}
                    </span>
                    <span className="mx-1.5">·</span>
                    <span style={{ color: totalDown > 0 ? 'var(--ok)' : undefined }}>
                      ↓ {formatRate(totalDown)}
                    </span>
                  </div>
                </div>

                {/* 16-bar compact sparkline */}
                <div aria-hidden="true" className="flex h-10 shrink-0 items-end gap-[2px] pt-1">
                  {sparkBars.map((val, idx) => {
                    const pct = val <= 0 ? 12 : Math.max(18, Math.round((val / maxSparkBar) * 100));
                    const isLatest = idx === sparkBars.length - 1 && val > 0;
                    return (
                      <span
                        key={idx}
                        style={{
                          height: `${pct}%`,
                          backgroundColor: isLatest
                            ? 'var(--accent)'
                            : val > 0
                              ? 'var(--border-strong)'
                              : 'var(--border)',
                        }}
                        className="w-[3px] rounded-[1px]"
                      />
                    );
                  })}
                </div>
              </div>
            </button>

            {/* Optional Search Input */}
            {nodes.length > 6 && (
              <div
                style={{ borderColor: 'var(--border)' }}
                className="border-b px-3 py-2"
              >
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                    strokeWidth={1.75}
                  />
                  <input
                    type="text"
                    value={nodeSearch}
                    onChange={(e) => setNodeSearch(e.target.value)}
                    placeholder="筛选节点 / 城市 / IP..."
                    className="rd-input !h-8 !pl-8 !text-[12.5px]"
                  />
                </div>
              </div>
            )}

            {/* Configured Nodes Scrollable List */}
            <div className="max-h-[290px] lg:max-h-[332px] flex-1 overflow-y-auto divide-y divide-[var(--border)]">
              {nodes.length === 0 ? (
                <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                  暂未配置转发节点
                </div>
              ) : filteredNodes.length === 0 ? (
                <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
                  没有匹配的节点
                </div>
              ) : (
                filteredNodes.map((node) => {
                  const active = selectedNodeId === node.id;
                  const geo = nodeGeoMap.get(node.id) ?? null;
                  const rate = nodeRateMap.get(node.id);
                  const up = rate?.upload_bps ?? 0;
                  const down = rate?.download_bps ?? 0;
                  const total = up + down;
                  const barPct = total > 0 ? Math.max(6, Math.round((total / maxNodeBps) * 100)) : 0;
                  const pickerOpen = pickerNodeId === node.id;
                  const hasOverride = Boolean(geoOverrides[node.id]);

                  return (
                    <div
                      key={node.id}
                      style={{
                        borderLeftColor: active ? 'var(--accent)' : 'transparent',
                        backgroundColor: active ? 'var(--bg-surface-solid)' : undefined,
                      }}
                      className="border-l-[3px] transition-colors"
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() =>
                          setSelectedNodeId((prev) => (prev === node.id ? null : node.id))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedNodeId((prev) => (prev === node.id ? null : node.id));
                          }
                        }}
                        className="px-3.5 py-2.5 hover:bg-[var(--bg-muted)]/60 cursor-pointer"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{
                                  backgroundColor: node.online ? 'var(--ok)' : 'var(--err)',
                                }}
                              />
                              <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                {node.name}
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              <Badge tone={roleBadgeTone(node.role)} className="!px-1.5 !py-0 !text-[10.5px]">
                                {roleLabel(node.role)}
                              </Badge>
                              {geo ? (
                                <span
                                  title={
                                    geo.source === 'override'
                                      ? '已手动标定坐标'
                                      : `自动识别 (${geo.enName})`
                                  }
                                  className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border)] bg-[var(--bg-muted)] px-1.5 py-0 text-[10.5px] text-[var(--text-secondary)]"
                                >
                                  <span>{geo.flag}</span>
                                  <span>{geo.name}</span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center rounded-[2px] border border-dashed border-[var(--border-strong)] px-1.5 py-0 text-[10.5px] text-[var(--text-muted)]">
                                  未定位
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-start gap-1.5">
                            <div className="text-right font-mono tabular">
                              <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                                {formatRate(total)}
                              </div>
                              <div className="text-[10.5px] text-[var(--text-muted)]">
                                ↓{formatRate(down)} · ↑{formatRate(up)}
                              </div>
                            </div>
                            <button
                              type="button"
                              title="手动标定城市坐标"
                              aria-label={`标定 ${node.name} 城市坐标`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setCityQuery('');
                                setPickerNodeId((prev) => (prev === node.id ? null : node.id));
                              }}
                              style={{
                                color: hasOverride || pickerOpen ? 'var(--accent-text)' : 'var(--text-muted)',
                                borderColor: pickerOpen ? 'var(--accent)' : 'transparent',
                                backgroundColor: pickerOpen ? 'var(--accent-soft)' : 'transparent',
                              }}
                              className="mt-0.5 rounded-[3px] border p-1 hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              <MapPin className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </button>
                          </div>
                        </div>

                        {/* Proportional live traffic bar */}
                        <div className="mt-2 h-[3px] w-full overflow-hidden rounded-[1px] bg-[var(--bg-muted)]">
                          <div
                            style={{
                              width: `${barPct}%`,
                              backgroundColor: node.online ? 'var(--accent)' : 'var(--err)',
                            }}
                            className="h-full transition-all duration-300"
                          />
                        </div>
                      </div>

                      {/* Inline City Picker Popover (anchored inside row, never clipped) */}
                      {pickerOpen && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            borderColor: 'var(--border)',
                            backgroundColor: 'var(--bg-surface-solid)',
                          }}
                          className="mx-3 mb-2.5 rounded-[3px] border p-2.5 shadow-sm"
                        >
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <span className="text-[11.5px] font-medium text-[var(--text-primary)]">
                              标定 {node.name} 地理位置
                            </span>
                            <button
                              type="button"
                              onClick={() => setPickerNodeId(null)}
                              aria-label="关闭城市选择器"
                              className="rounded-[2px] p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </button>
                          </div>

                          <input
                            type="text"
                            value={cityQuery}
                            onChange={(e) => setCityQuery(e.target.value)}
                            placeholder="搜索城市名 / 英文 / IATA..."
                            className="rd-input !h-7 !px-2 !text-[12px]"
                          />

                          <div className="mt-2 max-h-36 overflow-y-auto space-y-0.5">
                            {filteredPresetCities.slice(0, 32).map((city) => {
                              const currentOverride = geoOverrides[node.id]?.placeId === city.id;
                              return (
                                <button
                                  key={city.id}
                                  type="button"
                                  onClick={() => assignNodeOverride(node.id, city)}
                                  style={{
                                    backgroundColor: currentOverride ? 'var(--accent-soft)' : undefined,
                                    color: currentOverride ? 'var(--accent-soft-fg)' : undefined,
                                  }}
                                  className="flex w-full items-center justify-between rounded-[2px] px-2 py-1 text-left text-[12px] hover:bg-[var(--bg-muted)] cursor-pointer"
                                >
                                  <span className="flex items-center gap-1.5 truncate">
                                    <span>{city.flag}</span>
                                    <span className="font-medium">{city.name}</span>
                                    <span className="text-[11px] text-[var(--text-muted)]">
                                      {city.enName}
                                    </span>
                                  </span>
                                  {city.iata && (
                                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                      {city.iata}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                            {filteredPresetCities.length === 0 && (
                              <div className="py-2 text-center text-[11.5px] text-[var(--text-muted)]">
                                未找到匹配城市
                              </div>
                            )}
                          </div>

                          {hasOverride && (
                            <button
                              type="button"
                              onClick={() => assignNodeOverride(node.id, null)}
                              className="mt-2 flex w-full items-center justify-center gap-1 rounded-[2px] border border-[var(--border)] py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                              <span>恢复自动识别</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Selected Node Live Summary Block */}
            {selectedNode && (
              <div
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--bg-surface-solid)',
                }}
                className="border-t px-3.5 py-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {selectedNode.name}
                    </span>
                    {selectedNodeGeo && (
                      <span className="text-[11.5px] text-[var(--text-muted)]">
                        {selectedNodeGeo.flag} {selectedNodeGeo.name}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedNodeId(null)}
                    className="text-[11px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                  >
                    全部节点
                  </button>
                </div>

                {(() => {
                  const r = nodeRateMap.get(selectedNode.id);
                  const up = r?.upload_bps ?? 0;
                  const down = r?.download_bps ?? 0;
                  return (
                    <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular">
                      <div className="rounded-[2px] border border-[var(--border)] bg-[var(--bg-muted)]/50 px-2 py-1">
                        <div className="text-[10px] text-[var(--text-muted)]">实时速率</div>
                        <div className="mt-0.5 text-[var(--text-primary)]">
                          ↑{formatRate(up)} · ↓{formatRate(down)}
                        </div>
                      </div>
                      <div className="rounded-[2px] border border-[var(--border)] bg-[var(--bg-muted)]/50 px-2 py-1">
                        <div className="text-[10px] text-[var(--text-muted)]">连接 / 负载</div>
                        <div className="mt-0.5 text-[var(--text-primary)]">
                          {selectedNode.active_connections} 连接 ·{' '}
                          {selectedNode.online && selectedNode.cpu_usage !== null
                            ? `${selectedNode.cpu_usage.toFixed(0)}%/${selectedNode.mem_usage?.toFixed(0) ?? '—'}%`
                            : '离线'}
                        </div>
                      </div>
                    </div>
                  );
                })()}

                <div className="max-h-24 overflow-y-auto space-y-1">
                  {selectedNodeRules.length === 0 ? (
                    <div className="text-[11.5px] text-[var(--text-muted)]">暂无关联转发规则</div>
                  ) : (
                    selectedNodeRules.slice(0, 6).map(({ rule, totalBps, peerLabel, lat }) => (
                      <div
                        key={rule.id}
                        className="flex items-center justify-between gap-2 text-[11.5px]"
                      >
                        <div className="min-w-0 truncate text-[var(--text-secondary)]">
                          <span className="font-medium text-[var(--text-primary)]">{rule.name}</span>
                          <span className="ml-1 text-[10.5px] text-[var(--text-muted)]">
                            {peerLabel}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular">
                          <span className="text-[var(--text-secondary)]">{formatRate(totalBps)}</span>
                          {lat.status !== 'unknown' && (
                            <Badge tone={latencyStatusBadgeTone(lat.status)} className="!px-1 !py-0 !text-[10px]">
                              {formatLatencyMs(lat.displayMs)}
                            </Badge>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right Column: Interactive Dot-Matrix World Flow Canvas */}
          <div className="flex min-w-0 flex-col">{renderCanvasCard(false)}</div>
        </div>
      </section>

      {/* Expanded Fullscreen Overlay Modal */}
      {expanded && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5"
          role="dialog"
          aria-modal="true"
          aria-label="全网实时流量航线大图"
        >
          <div
            className="fixed inset-0 bg-black/55 backdrop-blur-xs"
            onClick={() => setExpanded(false)}
          />
          <div
            style={{
              backgroundColor: 'var(--bg-surface-solid)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-dialog)',
            }}
            className="relative z-10 flex h-[88vh] w-full max-w-[1440px] flex-col overflow-hidden rounded-[4px] border"
          >
            {renderCanvasCard(true)}
          </div>
        </div>
      )}
    </>
  );
}

interface MapCanvasViewportProps {
  endpoints: MapEndpoint[];
  focusPoints: MapEndpoint[];
  arcs: AggregatedArc[];
  maxArcBps: number;
  cutLon: number;
  selectedNodeId: number | null;
  selectedNode: NodeView | null;
  selectedNodeGeo: ResolvedNodeGeo | null;
  unlocatedCount: number;
  palette: ThemePalette;
  reducedMotion: boolean;
  isModal: boolean;
  onSelectNode: (nodeId: number) => void;
  onToggleExpanded: () => void;
  onNavigate: (tab: 'overview' | 'rules' | 'nodes' | 'topology' | 'flow') => void;
}

function MapCanvasViewport({
  endpoints,
  focusPoints,
  arcs,
  maxArcBps,
  cutLon,
  selectedNodeId,
  selectedNode,
  selectedNodeGeo,
  unlocatedCount,
  palette,
  reducedMotion,
  isModal,
  onSelectNode,
  onToggleExpanded,
  onNavigate,
}: MapCanvasViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenKeyRef = useRef<string>('');

  const [size, setSize] = useState<{ width: number; height: number }>({
    width: 780,
    height: isModal ? 560 : 400,
  });

  const [hover, setHover] = useState<HoverTarget | null>(null);
  const hoverKeyRef = useRef<string | null>(null);

  const fitCamera = useMemo(
    () => computeFitCamera(focusPoints, cutLon, size.width, size.height),
    [focusPoints, cutLon, size.width, size.height],
  );

  const cameraRef = useRef<CameraState>(fitCamera);
  const targetCameraRef = useRef<CameraState>(fitCamera);
  const userMovedRef = useRef(false);
  const lastFocusSigRef = useRef<string>('');

  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startCenterLon: number;
    startCenterLat: number;
    moved: boolean;
  } | null>(null);

  // Store latest projected hit targets for pointer hover / click
  const projectedEndpointsRef = useRef<ProjectedEndpoint[]>([]);
  const projectedArcsRef = useRef<ProjectedArc[]>([]);
  const endpointByKeyRef = useRef<Map<string, ProjectedEndpoint>>(new Map());

  // Measure viewport via ResizeObserver
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        setSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const lastSizeSigRef = useRef<string>('');
  const hasInitCamRef = useRef(false);

  // Update target camera when selection / endpoints change (unless user manually panned on same selection)
  const focusSig = `${selectedNodeId ?? 'all'}:${cutLon}:${focusPoints.map((p) => p.key).join(',')}`;
  const sizeSig = `${size.width}x${size.height}`;
  useEffect(() => {
    targetCameraRef.current = fitCamera;
    const sizeChanged = lastSizeSigRef.current !== sizeSig;
    lastSizeSigRef.current = sizeSig;

    if (!hasInitCamRef.current) {
      hasInitCamRef.current = true;
      lastFocusSigRef.current = focusSig;
      cameraRef.current = { ...fitCamera };
      return;
    }

    if (lastFocusSigRef.current !== focusSig) {
      lastFocusSigRef.current = focusSig;
      userMovedRef.current = false;
      if (reducedMotion) {
        cameraRef.current = { ...fitCamera };
      }
    } else if (sizeChanged && !userMovedRef.current) {
      cameraRef.current = { ...fitCamera };
    }
  }, [fitCamera, focusSig, sizeSig, reducedMotion]);

  const handleResetView = useCallback(() => {
    userMovedRef.current = false;
    targetCameraRef.current = fitCamera;
    if (reducedMotion) {
      cameraRef.current = { ...fitCamera };
    }
  }, [fitCamera, reducedMotion]);

  const applyZoom = useCallback(
    (factor: number, anchorX?: number, anchorY?: number) => {
      userMovedRef.current = true;
      const cur = cameraRef.current;
      const minLon = Math.max(1.05, (size.width * 0.85) / 360);
      const nextPxPerDegLon = Math.max(minLon, Math.min(24, cur.pxPerDegLon * factor));
      if (Math.abs(nextPxPerDegLon - cur.pxPerDegLon) < 1e-5) return;

      const ax = anchorX ?? size.width / 2;
      const ay = anchorY ?? size.height / 2;
      const curLatPx = cur.pxPerDegLon / latAspectFor(cur.refLat);
      const nextLatPx = nextPxPerDegLon / latAspectFor(cur.refLat);

      const lonAtCursor = cur.centerLon + (ax - size.width / 2) / cur.pxPerDegLon;
      const latAtCursor = cur.centerLat - (ay - size.height / 2) / curLatPx;

      const nextCenterLon = lonAtCursor - (ax - size.width / 2) / nextPxPerDegLon;
      const nextCenterLat = Math.max(
        -58,
        Math.min(72, latAtCursor + (ay - size.height / 2) / nextLatPx),
      );

      const nextCam: CameraState = {
        centerLon: nextCenterLon,
        centerLat: nextCenterLat,
        pxPerDegLon: nextPxPerDegLon,
        refLat: cur.refLat,
      };
      cameraRef.current = nextCam;
      targetCameraRef.current = nextCam;
    },
    [size.width, size.height],
  );

  // Cursor-centered wheel zoom ONLY in expanded fullscreen mode (never hijack inline page scroll!)
  useEffect(() => {
    if (!isModal) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const ax = e.clientX - rect.left;
      const ay = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.16 : 0.86;
      applyZoom(factor, ax, ay);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [isModal, applyZoom]);

  // Main render + animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let rafId = 0;
    const startTs = performance.now();

    const drawDotMatrixLayer = (
      width: number,
      height: number,
      dpr: number,
      cam: CameraState,
    ) => {
      const qLon = cam.centerLon.toFixed(3);
      const qLat = cam.centerLat.toFixed(3);
      const qScale = cam.pxPerDegLon.toFixed(4);
      const qRef = cam.refLat.toFixed(2);
      const key = `${width}x${height}@${dpr}:${palette.key}:${qLon}:${qLat}:${qScale}:${qRef}`;

      if (!offscreenRef.current) {
        offscreenRef.current = document.createElement('canvas');
      }
      const off = offscreenRef.current;
      if (offscreenKeyRef.current === key) {
        return off;
      }
      offscreenKeyRef.current = key;
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (off.width !== targetW || off.height !== targetH) {
        off.width = targetW;
        off.height = targetH;
      }

      const octx = off.getContext('2d');
      if (!octx) return off;
      octx.setTransform(dpr, 0, 0, dpr, 0, 0);
      octx.clearRect(0, 0, width, height);

      const pxPerDegLon = cam.pxPerDegLon;
      const pxPerDegLat = pxPerDegLon / latAspectFor(cam.refLat);
      const halfW = width / 2;
      const halfH = height / 2;

      // Subtle architectural 30 deg graticule
      octx.strokeStyle = palette.gridLine;
      octx.lineWidth = 1;
      octx.beginPath();
      for (let lat = -60; lat <= 60; lat += 30) {
        const y = halfH - (lat - cam.centerLat) * pxPerDegLat;
        if (y >= 0 && y <= height) {
          octx.moveTo(0, Math.round(y) + 0.5);
          octx.lineTo(width, Math.round(y) + 0.5);
        }
      }
      const minVisibleLon = Math.floor((cam.centerLon - halfW / pxPerDegLon) / 30) * 30;
      const maxVisibleLon = Math.ceil((cam.centerLon + halfW / pxPerDegLon) / 30) * 30;
      for (let lon = minVisibleLon; lon <= maxVisibleLon; lon += 30) {
        const x = halfW + (lon - cam.centerLon) * pxPerDegLon;
        if (x >= 0 && x <= width) {
          octx.moveTo(Math.round(x) + 0.5, 0);
          octx.lineTo(Math.round(x) + 0.5, height);
        }
      }
      octx.stroke();

      // Screen-space fixed 7px pitch dot-matrix continents anchored to viewport center
      const pitch = 7;
      const dotRadius = pxPerDegLon >= 3.8 ? 1.55 : 1.35;
      const originX = Math.round(halfW);
      const originY = Math.round(halfH);
      const minI = Math.ceil((-originX) / pitch);
      const maxI = Math.floor((width - originX) / pitch);
      const minJ = Math.ceil((-originY) / pitch);
      const maxJ = Math.floor((height - originY) / pitch);

      const interiorDots: [number, number][] = [];
      const edgeDots: [number, number][] = [];

      const degStepLon = pitch / pxPerDegLon;
      const degStepLat = pitch / pxPerDegLat;

      for (let j = minJ; j <= maxJ; j += 1) {
        const py = originY + j * pitch;
        const lat = cam.centerLat - (py - halfH) / pxPerDegLat;
        if (lat < -60 || lat > 82) continue;
        for (let i = minI; i <= maxI; i += 1) {
          const px = originX + i * pitch;
          const lon = cam.centerLon + (px - halfW) / pxPerDegLon;
          if (!isLandAt(lat, lon)) continue;

          const isCoast =
            !isLandAt(lat + degStepLat, lon) ||
            !isLandAt(lat - degStepLat, lon) ||
            !isLandAt(lat, lon + degStepLon) ||
            !isLandAt(lat, lon - degStepLon);
          if (isCoast) {
            edgeDots.push([px, py]);
          } else {
            interiorDots.push([px, py]);
          }
        }
      }

      octx.fillStyle = `rgba(${palette.landRgb}, ${palette.isDark ? 0.34 : 0.25})`;
      octx.beginPath();
      for (const [px, py] of interiorDots) {
        octx.moveTo(px + dotRadius, py);
        octx.arc(px, py, dotRadius, 0, Math.PI * 2);
      }
      octx.fill();

      octx.fillStyle = `rgba(${palette.landCoastRgb}, ${palette.isDark ? 0.56 : 0.42})`;
      octx.beginPath();
      for (const [px, py] of edgeDots) {
        octx.moveTo(px + dotRadius, py);
        octx.arc(px, py, dotRadius, 0, Math.PI * 2);
      }
      octx.fill();

      return off;
    };

    const drawFrame = (now: number) => {
      const width = size.width;
      const height = size.height;
      if (width < 20 || height < 20) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      // Ease camera smoothly toward target unless user manually adjusted
      if (!userMovedRef.current && !reducedMotion) {
        const cur = cameraRef.current;
        const tgt = targetCameraRef.current;
        const k = 0.14;
        const dLon = tgt.centerLon - cur.centerLon;
        const dLat = tgt.centerLat - cur.centerLat;
        const dScale = tgt.pxPerDegLon - cur.pxPerDegLon;
        const dRef = tgt.refLat - cur.refLat;
        if (
          Math.abs(dLon) > 0.005 ||
          Math.abs(dLat) > 0.005 ||
          Math.abs(dScale) > 0.002 ||
          Math.abs(dRef) > 0.01
        ) {
          cameraRef.current = {
            centerLon: cur.centerLon + dLon * k,
            centerLat: cur.centerLat + dLat * k,
            pxPerDegLon: cur.pxPerDegLon + dScale * k,
            refLat: cur.refLat + dRef * k,
          };
        } else {
          cameraRef.current = { ...tgt };
        }
      }

      const cam = cameraRef.current;
      const pxPerDegLon = cam.pxPerDegLon;
      const pxPerDegLat = pxPerDegLon / latAspectFor(cam.refLat);
      const halfW = width / 2;
      const halfH = height / 2;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Background subtle surface tint
      ctx.fillStyle = palette.isDark ? 'rgba(22, 22, 22, 0.72)' : 'rgba(244, 244, 244, 0.72)';
      ctx.fillRect(0, 0, width, height);

      const dotLayer = drawDotMatrixLayer(width, height, dpr, cam);
      if (dotLayer) {
        ctx.drawImage(dotLayer, 0, 0, width, height);
      }

      // Project endpoints with screen-space decluttering for co-located nodes
      const rawProjected: ProjectedEndpoint[] = endpoints.map((ep) => {
        const uLon = unwrapLon(ep.lon, cutLon);
        const x = halfW + (uLon - cam.centerLon) * pxPerDegLon;
        const y = halfH - (ep.lat - cam.centerLat) * pxPerDegLat;
        return { ...ep, uLon, x, y };
      });

      // Group co-located markers (<10px) on a tiny ring
      const visited = new Set<number>();
      for (let i = 0; i < rawProjected.length; i += 1) {
        if (visited.has(i)) continue;
        const cluster = [i];
        visited.add(i);
        for (let j = i + 1; j < rawProjected.length; j += 1) {
          if (visited.has(j)) continue;
          const d = Math.hypot(
            rawProjected[j].x - rawProjected[i].x,
            rawProjected[j].y - rawProjected[i].y,
          );
          if (d < 10) {
            cluster.push(j);
            visited.add(j);
          }
        }
        if (cluster.length > 1) {
          const cx =
            cluster.reduce((acc, idx) => acc + rawProjected[idx].x, 0) / cluster.length;
          const cy =
            cluster.reduce((acc, idx) => acc + rawProjected[idx].y, 0) / cluster.length;
          const ringR = Math.min(18, 9 + cluster.length * 1.8);
          cluster.forEach((idx, k) => {
            const angle = (Math.PI * 2 * k) / cluster.length - Math.PI / 2;
            rawProjected[idx].x = cx + Math.cos(angle) * ringR;
            rawProjected[idx].y = cy + Math.sin(angle) * ringR;
          });
        }
      }

      const epMap = new Map<string, ProjectedEndpoint>(rawProjected.map((p) => [p.key, p]));
      projectedEndpointsRef.current = rawProjected;
      endpointByKeyRef.current = epMap;

      const selectedKey = selectedNodeId !== null ? `node:${selectedNodeId}` : null;
      const connectedEndpointKeys = new Set<string>();
      if (selectedKey) connectedEndpointKeys.add(selectedKey);

      const projArcs: ProjectedArc[] = [];
      for (const arc of arcs) {
        const fromEp = epMap.get(arc.fromKey);
        const toEp = epMap.get(arc.toKey);
        if (!fromEp || !toEp) continue;

        let x1 = fromEp.x;
        const y1 = fromEp.y;
        let x2 = toEp.x;
        const y2 = toEp.y;

        // If an edge still crosses the cut boundary, unwrap to shortest longitudinal direction
        const worldPx = 360 * pxPerDegLon;
        if (Math.abs(x2 - x1) > worldPx / 2) {
          if (x2 > x1) x2 -= worldPx;
          else x2 += worldPx;
        }

        const dx = x2 - x1;
        const dy = y2 - y1;
        const chord = Math.hypot(dx, dy);
        if (chord < 2) continue;

        const nx = -dy / chord;
        const ny = dx / chord;
        // Prefer upward bow in screen space unless bidirectional reverse
        const preferredUpSign = ny <= 0 ? 1 : -1;
        const bow = Math.min(72, Math.max(18, chord * 0.19)) * preferredUpSign * arc.bowSign;
        const cx = (x1 + x2) / 2 + nx * bow;
        const cy = (y1 + y2) / 2 + ny * bow;
        const [midX, midY] = quadPoint(x1, y1, cx, cy, x2, y2, 0.5);

        const touchesSelected =
          selectedKey !== null && (arc.fromKey === selectedKey || arc.toKey === selectedKey);
        if (touchesSelected) {
          connectedEndpointKeys.add(arc.fromKey);
          connectedEndpointKeys.add(arc.toKey);
        }
        const highlighted =
          touchesSelected || (hoverKeyRef.current === arc.key);
        const dimmed = selectedKey !== null && !touchesSelected;

        projArcs.push({
          ...arc,
          x1,
          y1,
          cx,
          cy,
          x2,
          y2,
          midX,
          midY,
          highlighted,
          dimmed,
        });
      }
      projectedArcsRef.current = projArcs;

      // Sort arcs so dimmed draw first, highlighted draw on top
      const orderedArcs = [...projArcs].sort((a, b) => {
        if (a.highlighted !== b.highlighted) return a.highlighted ? 1 : -1;
        return a.totalBps - b.totalBps;
      });

      const elapsedSec = (now - startTs) / 1000;

      // Draw arcs + comets
      for (const arc of orderedArcs) {
        const baseColor = statusColor(arc.worstStatus, palette);
        const isActiveTraffic = arc.totalBps > 0;
        const share = isActiveTraffic ? Math.min(1, Math.sqrt(arc.totalBps / maxArcBps)) : 0;
        const strokeWidth = isActiveTraffic
          ? 1.5 + 3.4 * share + (arc.highlighted ? 1.1 : 0)
          : arc.highlighted
            ? 1.9
            : 1.15;

        const baseAlpha = arc.dimmed
          ? 0.14
          : isActiveTraffic
            ? arc.highlighted
              ? 0.92
              : 0.72
            : arc.enabledCount > 0
              ? arc.highlighted
                ? 0.65
                : 0.38
              : 0.2;

        ctx.save();
        if (arc.enabledCount === 0 && !isActiveTraffic) {
          ctx.setLineDash([4, 4]);
        }

        // Soft glow under active or highlighted arcs
        if (!arc.dimmed && (isActiveTraffic || arc.highlighted)) {
          ctx.strokeStyle = rgbaFromCss(baseColor, arc.highlighted ? 0.28 : 0.16, [15, 98, 254]);
          ctx.lineWidth = strokeWidth + 4.5;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(arc.x1, arc.y1);
          ctx.quadraticCurveTo(arc.cx, arc.cy, arc.x2, arc.y2);
          ctx.stroke();
        }

        ctx.strokeStyle = rgbaFromCss(baseColor, baseAlpha, [15, 98, 254]);
        ctx.lineWidth = strokeWidth;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(arc.x1, arc.y1);
        ctx.quadraticCurveTo(arc.cx, arc.cy, arc.x2, arc.y2);
        ctx.stroke();
        ctx.restore();

        // Direction indicator under reduced motion or moving comets when animated
        if (arc.dimmed) continue;
        if (reducedMotion) {
          if (isActiveTraffic || arc.highlighted) {
            const [tx, ty] = quadPoint(arc.x1, arc.y1, arc.cx, arc.cy, arc.x2, arc.y2, 0.56);
            const [dx, dy] = quadTangent(arc.x1, arc.y1, arc.cx, arc.cy, arc.x2, arc.y2, 0.56);
            const angle = Math.atan2(dy, dx);
            ctx.save();
            ctx.translate(tx, ty);
            ctx.rotate(angle);
            ctx.fillStyle = baseColor;
            ctx.beginPath();
            ctx.moveTo(5, 0);
            ctx.lineTo(-4, -3.2);
            ctx.lineTo(-2.5, 0);
            ctx.lineTo(-4, 3.2);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
          continue;
        }

        if (isActiveTraffic) {
          const cometCount = share > 0.6 ? 3 : share > 0.22 ? 2 : 1;
          const speed = 0.28 + share * 0.42;
          for (let c = 0; c < cometCount; c += 1) {
            const headT = (elapsedSec * speed + c / cometCount) % 1;
            const tailLen = 0.16;
            const steps = 8;
            for (let s = 0; s < steps; s += 1) {
              const t0 = Math.max(0, headT - tailLen * (1 - s / steps));
              const t1 = Math.max(0, headT - tailLen * (1 - (s + 1) / steps));
              if (t1 <= t0) continue;
              const p0 = quadPoint(arc.x1, arc.y1, arc.cx, arc.cy, arc.x2, arc.y2, t0);
              const p1 = quadPoint(arc.x1, arc.y1, arc.cx, arc.cy, arc.x2, arc.y2, t1);
              const prog = (s + 1) / steps;
              ctx.strokeStyle = rgbaFromCss(baseColor, prog * 0.92, [15, 98, 254]);
              ctx.lineWidth = strokeWidth + 1.2;
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(p0[0], p0[1]);
              ctx.lineTo(p1[0], p1[1]);
              ctx.stroke();
            }

            const [hx, hy] = quadPoint(arc.x1, arc.y1, arc.cx, arc.cy, arc.x2, arc.y2, headT);
            ctx.fillStyle = rgbaFromCss(baseColor, 0.34, [15, 98, 254]);
            ctx.beginPath();
            ctx.arc(hx, hy, 5.2, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = palette.isDark ? '#ffffff' : baseColor;
            ctx.beginPath();
            ctx.arc(hx, hy, 2.2, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (arc.enabledCount > 0) {
          const pulseT = (elapsedSec * 0.16) % 1;
          const [hx, hy] = quadPoint(arc.x1, arc.y1, arc.cx, arc.cy, arc.x2, arc.y2, pulseT);
          ctx.fillStyle = rgbaFromCss(baseColor, arc.highlighted ? 0.65 : 0.4, [15, 98, 254]);
          ctx.beginPath();
          ctx.arc(hx, hy, 2.1, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Compact callout badges along highlighted arcs (only when focused or hovered)
      const placedBadgeBoxes: { x: number; y: number; w: number; h: number }[] = [];
      for (const arc of orderedArcs) {
        if (!arc.highlighted || arc.dimmed) continue;
        const rateText = arc.totalBps > 0 ? formatRate(arc.totalBps) : '0 B/s';
        const latText = arc.displayMs !== null ? ` · ${formatLatencyMs(arc.displayMs)}` : '';
        const text = `${rateText}${latText}`;
        ctx.font = '500 10.5px "IBM Plex Mono", ui-monospace, monospace';
        const textW = ctx.measureText(text).width;
        const boxW = Math.ceil(textW + 12);
        const boxH = 19;
        let bx = Math.round(arc.midX - boxW / 2);
        let by = Math.round(arc.midY - boxH / 2);
        bx = Math.max(8, Math.min(width - boxW - 8, bx));
        by = Math.max(8, Math.min(height - boxH - 8, by));

        const overlaps = placedBadgeBoxes.some(
          (b) => !(bx + boxW + 4 < b.x || b.x + b.w + 4 < bx || by + boxH + 4 < b.y || b.y + b.h + 4 < by),
        );
        if (overlaps) continue;
        placedBadgeBoxes.push({ x: bx, y: by, w: boxW, h: boxH });

        const pillColor = statusColor(arc.worstStatus, palette);
        ctx.fillStyle = palette.bgSurfaceSolid;
        ctx.strokeStyle = rgbaFromCss(pillColor, 0.72, [15, 98, 254]);
        ctx.lineWidth = 1;
        drawRoundedRect(ctx, bx, by, boxW, boxH, 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = palette.textPrimary;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, bx + boxW / 2, by + boxH / 2 + 0.5);
      }

      // Draw endpoint markers + concise labels
      const placedLabels: { x: number; y: number; w: number; h: number }[] = [...placedBadgeBoxes];
      const orderedEndpoints = [...rawProjected].sort((a, b) => {
        const aFocus = selectedKey === a.key ? 2 : connectedEndpointKeys.has(a.key) ? 1 : 0;
        const bFocus = selectedKey === b.key ? 2 : connectedEndpointKeys.has(b.key) ? 1 : 0;
        if (aFocus !== bFocus) return aFocus - bFocus;
        return a.totalBps - b.totalBps;
      });

      for (const ep of orderedEndpoints) {
        if (ep.x < -30 || ep.x > width + 30 || ep.y < -30 || ep.y > height + 30) continue;
        const isSelected = selectedKey === ep.key;
        const isConnected = connectedEndpointKeys.has(ep.key);
        const dimmed = selectedKey !== null && !isConnected;
        const isHovered = hoverKeyRef.current === ep.key;

        const markerColor =
          ep.kind === 'target'
            ? palette.accentText
            : !ep.online
              ? palette.err
              : isSelected
                ? palette.accent
                : ep.totalBps > 0
                  ? palette.ok
                  : palette.accent;

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.25 : 1;

        if (ep.kind === 'target') {
          // Diamond marker for external target cities
          const r = isHovered ? 6 : 4.8;
          ctx.fillStyle = palette.bgSurfaceSolid;
          ctx.strokeStyle = markerColor;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(ep.x, ep.y - r);
          ctx.lineTo(ep.x + r, ep.y);
          ctx.lineTo(ep.x, ep.y + r);
          ctx.lineTo(ep.x - r, ep.y);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else {
          // Pulse halo for active or selected nodes
          if ((ep.totalBps > 0 || isSelected) && ep.online) {
            const pulse = reducedMotion ? 0.4 : 0.28 + 0.18 * Math.sin(elapsedSec * 3.1 + ep.x * 0.02);
            ctx.fillStyle = rgbaFromCss(markerColor, pulse, [15, 98, 254]);
            ctx.beginPath();
            ctx.arc(ep.x, ep.y, isSelected ? 12 : 9.5, 0, Math.PI * 2);
            ctx.fill();
          }

          if (isSelected) {
            ctx.strokeStyle = palette.accent;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(ep.x, ep.y, 8.5, 0, Math.PI * 2);
            ctx.stroke();
          }

          ctx.fillStyle = palette.bgSurfaceSolid;
          ctx.strokeStyle = markerColor;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(ep.x, ep.y, isHovered || isSelected ? 5.5 : 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = markerColor;
          ctx.beginPath();
          ctx.arc(ep.x, ep.y, 2, 0, Math.PI * 2);
          ctx.fill();
        }

        // Concise marker label with collision avoidance
        const showLabel = !dimmed && (isSelected || isConnected || isHovered || endpoints.length <= 16);
        if (showLabel) {
          const text = ep.kind === 'target' ? `${ep.cityName}` : ep.cityName;
          ctx.font = '500 10.5px "IBM Plex Sans", sans-serif';
          const tw = ctx.measureText(text).width;
          const lw = Math.ceil(tw + 8);
          const lh = 16;
          const lx = Math.round(ep.x - lw / 2);
          const ly = Math.round(ep.y + 9);
          const collides = placedLabels.some(
            (b) => !(lx + lw + 3 < b.x || b.x + b.w + 3 < lx || ly + lh + 2 < b.y || b.y + b.h + 2 < ly),
          );
          if (!collides && lx >= 4 && lx + lw <= width - 4 && ly + lh <= height - 4) {
            placedLabels.push({ x: lx, y: ly, w: lw, h: lh });
            ctx.fillStyle = palette.isDark ? 'rgba(22, 22, 22, 0.84)' : 'rgba(255, 255, 255, 0.88)';
            drawRoundedRect(ctx, lx, ly, lw, lh, 2);
            ctx.fill();
            ctx.fillStyle = ep.kind === 'target' ? palette.textSecondary : palette.textPrimary;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(text, lx + lw / 2, ly + lh / 2 + 0.5);
          }
        }

        ctx.restore();
      }
    };

    const tick = (now: number) => {
      drawFrame(now);
      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    drawFrame(performance.now());
    if (!reducedMotion) {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [
    size,
    endpoints,
    arcs,
    maxArcBps,
    cutLon,
    selectedNodeId,
    palette,
    reducedMotion,
  ]);

  const hitTestAt = useCallback((px: number, py: number): HoverTarget | null => {
    let bestEp: ProjectedEndpoint | null = null;
    let bestEpDist = 14;
    for (const ep of projectedEndpointsRef.current) {
      const d = Math.hypot(px - ep.x, py - ep.y);
      if (d < bestEpDist) {
        bestEpDist = d;
        bestEp = ep;
      }
    }
    if (bestEp) {
      return {
        kind: 'node',
        key: bestEp.key,
        x: bestEp.x,
        y: bestEp.y,
        endpoint: bestEp,
      };
    }

    let bestArc: ProjectedArc | null = null;
    let bestArcDist = 10;
    for (const arc of projectedArcsRef.current) {
      const { dist } = distancePointToQuadratic(
        px,
        py,
        arc.x1,
        arc.y1,
        arc.cx,
        arc.cy,
        arc.x2,
        arc.y2,
      );
      if (dist < bestArcDist) {
        bestArcDist = dist;
        bestArc = arc;
      }
    }
    if (bestArc) {
      const fromEp = endpointByKeyRef.current.get(bestArc.fromKey);
      const toEp = endpointByKeyRef.current.get(bestArc.toKey);
      return {
        kind: 'arc',
        key: bestArc.key,
        x: bestArc.midX,
        y: bestArc.midY,
        arc: bestArc,
        fromLabel: fromEp ? `${fromEp.label} (${fromEp.cityName})` : bestArc.fromKey,
        toLabel: toEp ? `${toEp.label} (${toEp.cityName})` : bestArc.toKey,
      };
    }

    return null;
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      startCenterLon: cameraRef.current.centerLon,
      startCenterLat: cameraRef.current.centerLat,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (dragRef.current?.active) {
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      if (!dragRef.current.moved && Math.hypot(dx, dy) > 4) {
        dragRef.current.moved = true;
        userMovedRef.current = true;
      }
      if (dragRef.current.moved) {
        const cur = cameraRef.current;
        const pxPerDegLat = cur.pxPerDegLon / latAspectFor(cur.refLat);
        const nextCam: CameraState = {
          centerLon: dragRef.current.startCenterLon - dx / cur.pxPerDegLon,
          centerLat: Math.max(-58, Math.min(72, dragRef.current.startCenterLat + dy / pxPerDegLat)),
          pxPerDegLon: cur.pxPerDegLon,
          refLat: cur.refLat,
        };
        cameraRef.current = nextCam;
        targetCameraRef.current = nextCam;
        if (hoverKeyRef.current !== null) {
          hoverKeyRef.current = null;
          setHover(null);
        }
        return;
      }
    }

    const hit = hitTestAt(px, py);
    const nextKey = hit ? hit.key : null;
    if (nextKey !== hoverKeyRef.current) {
      hoverKeyRef.current = nextKey;
      setHover(hit);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!drag || drag.moved) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const hit = hitTestAt(e.clientX - rect.left, e.clientY - rect.top);
    if (hit?.kind === 'node' && hit.endpoint.kind === 'node' && hit.endpoint.nodeId !== undefined) {
      onSelectNode(hit.endpoint.nodeId);
    }
  };

  const handlePointerLeave = () => {
    if (!dragRef.current?.active) {
      hoverKeyRef.current = null;
      setHover(null);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* Top Slim HUD Bar */}
      <div
        style={{ borderColor: 'var(--border)' }}
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5 bg-[var(--bg-surface)]"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
            {selectedNode
              ? `聚焦节点 · ${selectedNode.name}${selectedNodeGeo ? ` (${selectedNodeGeo.name})` : ''}`
              : '全网实时流量航线'}
          </span>
          {unlocatedCount > 0 && (
            <span className="rounded-[2px] border border-[var(--border)] bg-[var(--bg-muted)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)]">
              {unlocatedCount} 台节点未定位，可点击左侧 Pin 标定
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => applyZoom(0.8)}
            title="缩小地图"
            aria-label="缩小地图"
            className="inline-flex h-7 w-7 items-center justify-center rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={() => applyZoom(1.25)}
            title="放大地图"
            aria-label="放大地图"
            className="inline-flex h-7 w-7 items-center justify-center rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={handleResetView}
            title="重置视角"
            className="inline-flex h-7 items-center gap-1 rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Crosshair className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>复位</span>
          </button>
          <button
            type="button"
            onClick={onToggleExpanded}
            className="inline-flex h-7 items-center gap-1 rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {isModal ? (
              <>
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>关闭</span>
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>展开大图</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Canvas Container */}
      <div
        ref={containerRef}
        className={`relative w-full overflow-hidden ${
          isModal ? 'min-h-[540px] flex-1' : 'min-h-[360px] h-[380px] lg:h-[440px]'
        }`}
      >
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          className="block h-full w-full touch-pan-y cursor-grab active:cursor-grabbing"
        />

        {/* Empty hint when no located nodes exist yet */}
        {endpoints.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
            <div
              style={{
                backgroundColor: 'var(--bg-surface-solid)',
                borderColor: 'var(--border)',
              }}
              className="rounded-[4px] border px-4 py-2.5 text-center text-[12px] text-[var(--text-secondary)] shadow-sm"
            >
              暂无已定位节点，可在左侧节点旁点击坐标图标手动标定城市
            </div>
          </div>
        )}

        {/* Crisp Carbon Hover Tooltip */}
        {hover && (
          <div
            style={{
              left: `${Math.max(10, Math.min(size.width - 235, hover.x + 12))}px`,
              top: `${Math.max(10, Math.min(size.height - 110, hover.y - 12))}px`,
              backgroundColor: 'var(--bg-surface-solid)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--shadow-dialog)',
            }}
            className="pointer-events-none absolute z-20 w-[224px] rounded-[3px] border px-2.5 py-2 text-[11.5px]"
          >
            {hover.kind === 'node' ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold text-[var(--text-primary)]">
                    {hover.endpoint.flag} {hover.endpoint.label}
                  </span>
                  <span
                    className="shrink-0 font-mono text-[10.5px]"
                    style={{
                      color:
                        hover.endpoint.kind === 'target'
                          ? 'var(--accent-text)'
                          : hover.endpoint.online
                            ? 'var(--ok)'
                            : 'var(--err)',
                    }}
                  >
                    {hover.endpoint.kind === 'target'
                      ? '目标'
                      : hover.endpoint.online
                        ? '在线'
                        : '离线'}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {hover.endpoint.cityName} · {hover.endpoint.enName}
                  {hover.endpoint.node ? ` · ${roleLabel(hover.endpoint.node.role)}` : ''}
                </div>
                <div className="font-mono text-[11px] tabular text-[var(--text-primary)]">
                  ↓ {formatRate(hover.endpoint.downloadBps)} · ↑{' '}
                  {formatRate(hover.endpoint.uploadBps)}
                </div>
                {hover.endpoint.node ? (
                  <div className="font-mono text-[10.5px] tabular text-[var(--text-secondary)]">
                    连接 {hover.endpoint.node.active_connections}
                    {hover.endpoint.node.online &&
                    hover.endpoint.node.cpu_usage !== null &&
                    hover.endpoint.node.mem_usage !== null
                      ? ` · CPU ${hover.endpoint.node.cpu_usage.toFixed(0)}% / MEM ${hover.endpoint.node.mem_usage.toFixed(0)}%`
                      : ''}
                  </div>
                ) : hover.endpoint.targetHosts && hover.endpoint.targetHosts.length > 0 ? (
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-secondary)]">
                    {hover.endpoint.targetHosts.slice(0, 2).join(', ')}
                    {hover.endpoint.targetHosts.length > 2
                      ? ` (+${hover.endpoint.targetHosts.length - 2})`
                      : ''}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-1">
                <div className="truncate font-semibold text-[var(--text-primary)]">
                  {hover.fromLabel} → {hover.toLabel}
                </div>
                <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                  {hover.arc.ruleNames.slice(0, 2).join('、')}
                  {hover.arc.ruleNames.length > 2 ? ` (+${hover.arc.ruleNames.length - 2})` : ''}
                </div>
                <div className="font-mono text-[11px] tabular text-[var(--text-primary)]">
                  ↓ {formatRate(hover.arc.downloadBps)} · ↑ {formatRate(hover.arc.uploadBps)}
                </div>
                <div className="font-mono text-[10.5px] tabular text-[var(--text-secondary)]">
                  延迟 {formatLatencyMs(hover.arc.displayMs)}
                  {hover.arc.lossPct >= 0.5 ? ` · 丢包 ${hover.arc.lossPct.toFixed(1)}%` : ''}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Slim Legend Bar */}
      <div
        style={{ borderColor: 'var(--border)' }}
        className="flex flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2 text-[11.5px] bg-[var(--bg-surface)]"
      >
        <div className="flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--ok)' }} />
            <span>&lt;60ms 正常</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--warn)' }} />
            <span>60–120ms 告警</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--err)' }} />
            <span>≥120ms 异常</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
            <span className="inline-block h-[2.5px] w-4 rounded-full bg-[var(--accent)]" />
            <span>线宽 = 实时吞吐</span>
          </span>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              if (isModal) onToggleExpanded();
              onNavigate('topology');
            }}
            className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
          >
            <GitBranch className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>链路拓扑 →</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (isModal) onToggleExpanded();
              onNavigate('flow');
            }}
            className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
          >
            <Radio className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>实时流量 →</span>
          </button>
        </div>
      </div>
    </div>
  );
}
