import type { ForwardRule, LoadBalanceStrategy, NodeView } from '../../api/types';
import type { LatencyStatus, ResolvedHopLatency } from '../../utils/latency';
import type { EgressStageKind } from '../../utils/ruleHops';

export type TopoColumnKey = 'entry' | 'exit' | EgressStageKind | 'target';

export type TopoCurveStyle = 'smooth' | 'orthogonal';

export type TopoCustomPositions = Record<string, { x: number; y: number }>;

export interface TopoNode {
  id: string; // "node:<id>" or "target:<key>"
  kind: 'node' | 'target';
  column: TopoColumnKey;
  title: string;
  subtitle: string;
  portSummary: string;
  nodeView?: NodeView;
  targetHost?: string;
  targetPort?: number;
  targetRuleIds?: number[];
  online: boolean;
  worstStatus: LatencyStatus;
  uploadBps: number;
  downloadBps: number;
}

export interface TopoEdgeRuleLatency {
  rule: ForwardRule;
  portLabel: string;
  latency: ResolvedHopLatency;
  uploadBps: number;
  downloadBps: number;
}

export interface TopoEdge {
  id: string; // "<sourceId>-><targetId>"
  sourceId: string;
  targetId: string;
  fromNodeId: number;
  toNodeId?: number;
  toTargetKey?: string;
  rules: ForwardRule[];
  primaryRule: ForwardRule;
  perRuleLatencies: TopoEdgeRuleLatency[];
  hopLatency: ResolvedHopLatency;
  uploadBps: number;
  downloadBps: number;
  portSummary: string;
  tone: 'accent' | 'ok';
  stageStrategy?: LoadBalanceStrategy;
}

export interface TopoRouteHop {
  edgeId: string;
  fromId: string;
  toId: string;
  fromTitle: string;
  toTitle: string;
  portLabel: string;
  latency: ResolvedHopLatency;
  stageStrategy?: LoadBalanceStrategy;
}

export interface TopoRoute {
  key: string;
  rule: ForwardRule;
  targetKey: string;
  targetLabel: string;
  nodeIds: string[];
  edgeIds: string[];
  hops: TopoRouteHop[];
  totalMs: number | null;
  knownHops: number;
  missingHops: number;
  inferredHops: number;
  hopCount: number;
  worstStatus: LatencyStatus;
  uploadBps: number;
  downloadBps: number;
}

export interface TopoModel {
  nodes: TopoNode[];
  nodeById: Map<string, TopoNode>;
  edges: TopoEdge[];
  edgeById: Map<string, TopoEdge>;
  routes: TopoRoute[];
  statusCounts: Record<LatencyStatus, number>;
}

export type TopoFocus =
  | { kind: 'node'; nodeId: string }
  | { kind: 'edge'; edgeId: string }
  | null;

export type TopoSelection =
  | { kind: 'node'; nodeId: string }
  | { kind: 'edge'; edgeId: string }
  | null;

export interface PlacedTopoNode extends TopoNode {
  x: number;
  y: number;
  width: number;
  height: number;
  colIndex: number;
}

export interface PlacedTopoPill {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  subText?: string;
  status: LatencyStatus;
  inferred: boolean;
}

export interface PlacedTopoEdge extends TopoEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  d: string;
  pill: PlacedTopoPill;
  isBypass: boolean;
}

export interface ComputedTopologyLayout {
  width: number;
  height: number;
  isCompact: boolean;
  columns: { key: TopoColumnKey; label: string; x: number; y: number; count: number }[];
  nodes: PlacedTopoNode[];
  edges: PlacedTopoEdge[];
}
