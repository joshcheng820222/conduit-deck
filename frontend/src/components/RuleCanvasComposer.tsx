import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Dices,
  Globe,
  Link2,
  Plus,
  Search,
  Shuffle,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import type {
  ForwardRule,
  LandingProtocolKind,
  LoadBalanceStrategy,
  NodeView,
  Protocol,
  ProxyProtocolVersion,
  RuleGroup,
  RuleMode,
  RuleTarget,
} from '../api/types';
import { RULE_GROUP_OPTIONS, roleBadgeTone, roleLabel } from '../utils/format';
import {
  getDedicatedLineCountryPresets,
  resolveNodeCountry,
} from '../utils/country';
import {
  LANDING_PROTOCOL_META,
  recommendedRuleProtocolForLanding,
} from '../utils/landingShare';
import {
  MAX_EXTRA_EGRESS_STAGES,
  lbStrategyLabel,
} from '../utils/ruleHops';
import {
  collectOccupiedPortsByNode,
  computeEditingPortReleases,
  inferCanvasRuleModeBadge,
  pickRandomFreePort,
  type HopDraftLike,
} from '../utils/ruleCanvas';
import { CountryFlag, CountryLabel } from './CountryFlag';
import { Badge, StatusLed } from './ui';

export interface CanvasEgressStageDraft {
  nodes: HopDraftLike[];
  load_balance_strategy: LoadBalanceStrategy;
  proxy_protocol: boolean;
}

type SelectionTarget =
  | { stage: 'entry'; idx: number }
  | { stage: 'exit'; idx: number }
  | { stage: 'egress'; stageIdx: number; idx: number }
  | { stage: 'target'; idx: number }
  | null;

type DockRoleFilter = 'all' | 'entry' | 'exit' | 'egress' | 'relay_direct' | 'landing' | 'external';

interface DragPayload {
  kind: 'node' | 'external_target';
  nodeId?: number;
}

interface RuleCanvasComposerProps {
  editing: ForwardRule | null;
  nodes: NodeView[];
  rules: ForwardRule[];
  name: string;
  onNameChange: (v: string) => void;
  enabled: boolean;
  onEnabledChange: (v: boolean) => void;
  mode: RuleMode;
  onModeChange: (next: RuleMode) => void;
  skipIxExit: boolean;
  onToggleSkipIxExit: (next: boolean) => void;
  protocol: Protocol;
  onProtocolChange: (v: Protocol) => void;
  ruleGroup: RuleGroup;
  onRuleGroupChange: (v: RuleGroup) => void;
  targetCountry: string;
  onSelectCountryPreset: (code: string) => void;
  remark: string;
  onRemarkChange: (v: string) => void;
  entryHops: HopDraftLike[];
  onEntryHopsChange: (next: HopDraftLike[]) => void;
  exitHops: HopDraftLike[];
  onExitHopsChange: (next: HopDraftLike[]) => void;
  ixLbStrategy: LoadBalanceStrategy;
  onIxLbStrategyChange: (v: LoadBalanceStrategy) => void;
  ixProxyProtocol: boolean;
  onIxProxyProtocolChange: (v: boolean) => void;
  egressStages: CanvasEgressStageDraft[];
  onEgressStagesChange: (next: CanvasEgressStageDraft[]) => void;
  targets: RuleTarget[];
  onTargetsChange: (next: RuleTarget[]) => void;
  lbStrategy: LoadBalanceStrategy;
  onLbStrategyChange: (v: LoadBalanceStrategy) => void;
  ppSend: ProxyProtocolVersion;
  onPpSendChange: (v: ProxyProtocolVersion) => void;
  hasEntryRoleInRule: boolean;
  allowedPairedExitIds: Set<number>;
  primaryEntryIdForPairs: number | null;
  editingEntryIds: Set<number>;
  editingExitIds: Set<number>;
  outdatedSmartNodes: NodeView[];
  onOpenIxPairs?: (focusNodeId?: number | null) => void;
  onCanvasNotice?: (tone: 'ok' | 'err', msg: string) => void;
}

interface WirePath {
  key: string;
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
}

const PROTOCOL_OPTIONS: { value: Protocol; label: string }[] = [
  { value: 'tcp_udp', label: 'TCP + UDP' },
  { value: 'tcp', label: '仅 TCP' },
  { value: 'udp', label: '仅 UDP' },
];

const LB_OPTIONS: { value: LoadBalanceStrategy; label: string }[] = [
  { value: 'failover', label: '故障转移' },
  { value: 'round_robin', label: '轮询均衡' },
  { value: 'smart', label: '智能选路' },
  { value: 'first', label: '仅主节点' },
];

export function RuleCanvasComposer({
  editing,
  nodes,
  rules,
  name,
  onNameChange,
  enabled,
  onEnabledChange,
  mode,
  onModeChange,
  skipIxExit,
  onToggleSkipIxExit,
  protocol,
  onProtocolChange,
  ruleGroup,
  onRuleGroupChange,
  targetCountry,
  onSelectCountryPreset,
  remark,
  onRemarkChange,
  entryHops,
  onEntryHopsChange,
  exitHops,
  onExitHopsChange,
  ixLbStrategy,
  onIxLbStrategyChange,
  ixProxyProtocol,
  onIxProxyProtocolChange,
  egressStages,
  onEgressStagesChange,
  targets,
  onTargetsChange,
  lbStrategy,
  onLbStrategyChange,
  ppSend,
  onPpSendChange,
  hasEntryRoleInRule,
  allowedPairedExitIds,
  primaryEntryIdForPairs,
  editingEntryIds,
  editingExitIds,
  outdatedSmartNodes,
  onOpenIxPairs,
  onCanvasNotice,
}: RuleCanvasComposerProps) {
  const [dockQuery, setDockQuery] = useState('');
  const [dockRole, setDockRole] = useState<DockRoleFilter>('all');
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);
  const [selected, setSelected] = useState<SelectionTarget>(null);
  const [inlineHint, setInlineHint] = useState<string | null>(null);
  const [wires, setWires] = useState<{ w: number; h: number; items: WirePath[] }>({
    w: 800,
    h: 360,
    items: [],
  });

  const boardRef = useRef<HTMLDivElement | null>(null);
  const dragPayloadRef = useRef<DragPayload | null>(null);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const countryPresets = useMemo(() => getDedicatedLineCountryPresets(nodes), [nodes]);

  const occupiedByNode = useMemo(
    () => collectOccupiedPortsByNode(rules, editing?.id ?? null),
    [rules, editing],
  );

  // Clean arrays of actual placed hops (ignoring empty placeholder slots with node_id === 0)
  const placedEntryHops = useMemo(
    () => entryHops.map((h, idx) => ({ hop: h, idx })).filter((x) => x.hop.node_id > 0),
    [entryHops],
  );
  const placedExitHops = useMemo(
    () => exitHops.map((h, idx) => ({ hop: h, idx })).filter((x) => x.hop.node_id > 0),
    [exitHops],
  );
  const placedTargets = useMemo(
    () =>
      targets
        .map((t, idx) => ({ target: t, idx }))
        .filter((x) => x.target.host.trim() !== '' || Boolean(x.target.landing_node_id)),
    [targets],
  );

  const usedNodeIdsOnCanvas = useMemo(() => {
    const s = new Set<number>();
    placedEntryHops.forEach((x) => s.add(x.hop.node_id));
    if (mode === 'ix_chain' && !skipIxExit) {
      placedExitHops.forEach((x) => s.add(x.hop.node_id));
    }
    egressStages.forEach((st) =>
      st.nodes.forEach((h) => {
        if (h.node_id > 0) s.add(h.node_id);
      }),
    );
    return s;
  }, [placedEntryHops, placedExitHops, egressStages, mode, skipIxExit]);

  const draftUsedPortsForNode = useCallback(
    (nodeId: number): Set<number> => {
      const used = new Set<number>();
      const push = (h: HopDraftLike) => {
        if (h.node_id !== nodeId) return;
        const p = Number(h.port.trim());
        if (Number.isInteger(p) && p >= 1 && p <= 65535) used.add(p);
      };
      entryHops.forEach(push);
      exitHops.forEach(push);
      egressStages.forEach((st) => st.nodes.forEach(push));
      return used;
    },
    [entryHops, exitHops, egressStages],
  );

  const allocatePortForNode = useCallback(
    (nodeId: number): string => {
      const node = nodeMap.get(nodeId);
      const draftUsed = draftUsedPortsForNode(nodeId);
      return String(pickRandomFreePort(node, occupiedByNode, draftUsed));
    },
    [nodeMap, occupiedByNode, draftUsedPortsForNode],
  );

  const flashHint = useCallback(
    (msg: string, tone: 'ok' | 'err' = 'ok') => {
      setInlineHint(msg);
      if (tone === 'err' && onCanvasNotice) {
        onCanvasNotice('err', msg);
      }
      window.setTimeout(() => {
        setInlineHint((prev) => (prev === msg ? null : prev));
      }, 2800);
    },
    [onCanvasNotice],
  );

  const portReleases = useMemo(
    () =>
      computeEditingPortReleases(
        editing,
        entryHops,
        exitHops,
        egressStages,
        skipIxExit,
        nodeMap,
      ),
    [editing, entryHops, exitHops, egressStages, skipIxExit, nodeMap],
  );

  const portReleaseByNodeId = useMemo(() => {
    const map = new Map<number, number[]>();
    for (const rel of portReleases) {
      if (rel.reason !== 'port_changed') continue;
      const arr = map.get(rel.node_id) ?? [];
      arr.push(rel.port);
      map.set(rel.node_id, arr);
    }
    return map;
  }, [portReleases]);

  // Select first placed hop automatically when opening an existing rule
  useEffect(() => {
    if (selected) return;
    if (placedEntryHops.length > 0) {
      setSelected({ stage: 'entry', idx: placedEntryHops[0].idx });
    }
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  // Recompute SVG Bezier wires whenever layout or stage items change
  const recomputeWires = useCallback(() => {
    const board = boardRef.current;
    if (!board) return;
    const bRect = board.getBoundingClientRect();
    const scrollLeft = board.scrollLeft;
    const scrollTop = board.scrollTop;

    const stageKeys: string[] = ['entry'];
    if (mode === 'ix_chain' && !skipIxExit) stageKeys.push('exit');
    egressStages.forEach((_, idx) => stageKeys.push(`egress-${idx}`));
    stageKeys.push('target');

    const activeKeys = stageKeys.filter((k) => {
      const cards = board.querySelectorAll(`[data-wire-stage="${k}"]`);
      return cards.length > 0;
    });

    const items: WirePath[] = [];
    for (let s = 0; s < activeKeys.length - 1; s++) {
      const fromKey = activeKeys[s];
      const toKey = activeKeys[s + 1];
      const fromCards = Array.from(board.querySelectorAll(`[data-wire-stage="${fromKey}"]`));
      const toCards = Array.from(board.querySelectorAll(`[data-wire-stage="${toKey}"]`));
      const stroke = fromKey === 'entry' ? 'var(--accent)' : 'var(--ok)';

      fromCards.forEach((fc, fi) => {
        const fr = fc.getBoundingClientRect();
        const x1 = fr.right - bRect.left + scrollLeft;
        const y1 = fr.top + fr.height / 2 - bRect.top + scrollTop;
        toCards.forEach((tc, ti) => {
          const tr = tc.getBoundingClientRect();
          const x2 = tr.left - bRect.left + scrollLeft;
          const y2 = tr.top + tr.height / 2 - bRect.top + scrollTop;
          const dx = Math.max(26, (x2 - x1) * 0.48);
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          items.push({
            key: `${fromKey}-${fi}-${toKey}-${ti}`,
            d,
            x1,
            y1,
            x2,
            y2,
            stroke,
          });
        });
      });
    }

    setWires({
      w: Math.max(board.scrollWidth, board.clientWidth, 640),
      h: Math.max(board.scrollHeight, board.clientHeight, 320),
      items,
    });
  }, [mode, skipIxExit, egressStages]);

  useLayoutEffect(() => {
    const id = requestAnimationFrame(recomputeWires);
    return () => cancelAnimationFrame(id);
  }, [recomputeWires, entryHops, exitHops, egressStages, targets, selected]);

  useEffect(() => {
    const board = boardRef.current;
    if (!board || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => requestAnimationFrame(recomputeWires));
    ro.observe(board);
    return () => ro.disconnect();
  }, [recomputeWires]);

  // Add a managed node into a target stage (or infer the best stage by role)
  const addNodeToStage = useCallback(
    (nodeId: number, explicitStage?: string) => {
      const node = nodeMap.get(nodeId);
      if (!node) return;

      // Resolve stage if not explicitly dropped onto a column
      let stage = explicitStage;
      if (!stage) {
        if (node.role === 'entry') stage = 'entry';
        else if (node.role === 'exit') stage = 'exit';
        else if (node.role === 'egress') stage = egressStages.length > 0 ? 'egress-0' : 'egress-new';
        else if (node.role === 'landing') stage = 'target';
        else if (node.role === 'relay' || node.role === 'overseas_direct') stage = 'entry';
        else stage = 'target';
      }

      if (stage === 'target') {
        const host = node.public_ip.trim() || node.private_ip.trim();
        if (!host) {
          flashHint(`节点「${node.name}」未配置公网或内网 IP，无法作为目标`, 'err');
          return;
        }
        const firstLp =
          node.landing_protocols?.find((p) => p.installed && p.running) ??
          node.landing_protocols?.find((p) => p.installed);
        const port = firstLp?.port ?? 443;
        const newTarget: RuleTarget = {
          host,
          port,
          enabled: true,
          landing_node_id: node.id,
          landing_protocol: firstLp?.protocol ?? null,
        };
        const cleanExisting = targets.filter(
          (t) => t.host.trim() !== '' || Boolean(t.landing_node_id),
        );
        const dupIdx = cleanExisting.findIndex(
          (t) => t.host === newTarget.host && t.port === newTarget.port,
        );
        if (dupIdx >= 0) {
          setSelected({ stage: 'target', idx: dupIdx });
          flashHint(`${node.name}:${port} 已在目标列中`);
          return;
        }
        const nextTargets = [...cleanExisting, newTarget];
        onTargetsChange(nextTargets);
        setSelected({ stage: 'target', idx: nextTargets.length - 1 });
        if (firstLp) {
          onRuleGroupChange('with_landing');
          onProtocolChange(recommendedRuleProtocolForLanding(firstLp.protocol));
          flashHint(
            `已添加落地「${node.name}」并自动匹配 ${LANDING_PROTOCOL_META[firstLp.protocol].label} :${port}`,
          );
        } else {
          flashHint(`已添加目标「${node.name}」(${host}:${port})`);
        }
        return;
      }

      // Forwarding hop stages: prevent duplicate node across forwarding hops
      if (usedNodeIdsOnCanvas.has(nodeId)) {
        flashHint(`「${node.name}」已在当前规则链路中，同一规则不可重复使用同一节点`, 'err');
        return;
      }

      if (stage === 'entry') {
        // Auto-align mode if user drags an entry vs relay/overseas_direct onto Stage 1
        if (node.role === 'entry' && mode !== 'ix_chain') {
          onModeChange('ix_chain');
        } else if ((node.role === 'relay' || node.role === 'overseas_direct') && mode !== 'direct') {
          if (placedEntryHops.length === 0) {
            onModeChange('direct');
          } else {
            flashHint('当前为 IX 专线模式，前置入口需选择「前置入口」角色节点，或先切换到直连起跳模式', 'err');
            return;
          }
        } else if (node.role !== 'entry' && node.role !== 'relay' && node.role !== 'overseas_direct') {
          flashHint(`「${node.name}」(${roleLabel(node.role)}) 不适合作为入口起跳节点`, 'err');
          return;
        }

        const randPort = allocatePortForNode(nodeId);
        const cleanExisting = entryHops.filter((h) => h.node_id > 0);
        const nextEntries = [
          ...cleanExisting,
          { node_id: nodeId, port: randPort, outbound_ip: '', enabled: true },
        ];
        onEntryHopsChange(nextEntries);
        setSelected({ stage: 'entry', idx: nextEntries.length - 1 });
        flashHint(`已加入入口「${node.name}」，自动分配随机空闲端口 :${randPort}`);
        return;
      }

      if (stage === 'exit') {
        if (node.role !== 'exit') {
          flashHint(`「${node.name}」不是 IX 出口角色，请拖入对应列`, 'err');
          return;
        }
        if (mode !== 'ix_chain') {
          onModeChange('ix_chain');
        }
        if (skipIxExit) {
          onToggleSkipIxExit(false);
        }
        const isLegacyPreserved =
          editing !== null &&
          editing.mode === 'ix_chain' &&
          editingExitIds.has(nodeId) &&
          placedEntryHops.every((x) => editingEntryIds.has(x.hop.node_id));
        if (hasEntryRoleInRule && !allowedPairedExitIds.has(nodeId) && !isLegacyPreserved) {
          flashHint(
            `「${node.name}」未与当前前置入口配对，请先在「IX 配对管理」中配对后再拖入`,
            'err',
          );
          return;
        }

        const randPort = allocatePortForNode(nodeId);
        const cleanExisting = exitHops.filter((h) => h.node_id > 0);
        const nextExits = [
          ...cleanExisting,
          { node_id: nodeId, port: randPort, outbound_ip: '', enabled: true },
        ];
        onExitHopsChange(nextExits);
        setSelected({ stage: 'exit', idx: nextExits.length - 1 });
        flashHint(`已加入 IX 出口「${node.name}」，自动分配随机空闲端口 :${randPort}`);
        return;
      }

      if (stage === 'egress-new' || stage.startsWith('egress-')) {
        if (node.role !== 'egress' && node.role !== 'landing') {
          flashHint(`独立出口中转列仅支持「出口」或「落地」角色节点`, 'err');
          return;
        }
        const randPort = allocatePortForNode(nodeId);
        if (stage === 'egress-new') {
          if (egressStages.length >= MAX_EXTRA_EGRESS_STAGES) {
            flashHint(`最多支持追加 ${MAX_EXTRA_EGRESS_STAGES} 级出口阶段`, 'err');
            return;
          }
          const nextStages: CanvasEgressStageDraft[] = [
            ...egressStages,
            {
              nodes: [{ node_id: nodeId, port: randPort, outbound_ip: '', enabled: true }],
              load_balance_strategy: 'failover',
              proxy_protocol: false,
            },
          ];
          onEgressStagesChange(nextStages);
          setSelected({ stage: 'egress', stageIdx: nextStages.length - 1, idx: 0 });
          flashHint(`已新增出口阶段「${node.name}」，随机空闲端口 :${randPort}`);
          return;
        }
        const stageIdx = Number(stage.slice('egress-'.length));
        if (!Number.isInteger(stageIdx) || !egressStages[stageIdx]) return;
        const nextStages = egressStages.map((st, idx) => {
          if (idx !== stageIdx) return st;
          const cleanNodes = st.nodes.filter((h) => h.node_id > 0);
          return {
            ...st,
            nodes: [
              ...cleanNodes,
              { node_id: nodeId, port: randPort, outbound_ip: '', enabled: true },
            ],
          };
        });
        const newIdx = nextStages[stageIdx].nodes.length - 1;
        onEgressStagesChange(nextStages);
        setSelected({ stage: 'egress', stageIdx, idx: newIdx });
        flashHint(`已加入出口阶段 ${stageIdx + 1}「${node.name}」，随机空闲端口 :${randPort}`);
      }
    },
    [
      nodeMap,
      egressStages,
      targets,
      usedNodeIdsOnCanvas,
      mode,
      skipIxExit,
      placedEntryHops,
      entryHops,
      exitHops,
      hasEntryRoleInRule,
      allowedPairedExitIds,
      editing,
      editingEntryIds,
      editingExitIds,
      allocatePortForNode,
      onTargetsChange,
      onRuleGroupChange,
      onProtocolChange,
      onModeChange,
      onToggleSkipIxExit,
      onEntryHopsChange,
      onExitHopsChange,
      onEgressStagesChange,
      flashHint,
    ],
  );

  const addExternalTarget = useCallback(() => {
    const cleanExisting = targets.filter(
      (t) => t.host.trim() !== '' || Boolean(t.landing_node_id),
    );
    const nextTargets: RuleTarget[] = [
      ...cleanExisting,
      { host: '', port: 443, enabled: true, landing_node_id: null, landing_protocol: null },
    ];
    onTargetsChange(nextTargets);
    setSelected({ stage: 'target', idx: nextTargets.length - 1 });
    flashHint('已添加自定义外部目标，请在右侧检视器填写 IP / 域名与端口');
  }, [targets, onTargetsChange, flashHint]);

  const handleRerollAllPorts = () => {
    const draftUsedByNode = new Map<number, Set<number>>();
    const nextPort = (nodeId: number): string => {
      const node = nodeMap.get(nodeId);
      let used = draftUsedByNode.get(nodeId);
      if (!used) {
        used = new Set<number>();
        draftUsedByNode.set(nodeId, used);
      }
      const p = pickRandomFreePort(node, occupiedByNode, used);
      used.add(p);
      return String(p);
    };

    onEntryHopsChange(
      entryHops.map((h) => (h.node_id > 0 ? { ...h, port: nextPort(h.node_id) } : h)),
    );
    if (mode === 'ix_chain' && !skipIxExit) {
      onExitHopsChange(
        exitHops.map((h) => (h.node_id > 0 ? { ...h, port: nextPort(h.node_id) } : h)),
      );
    }
    if (egressStages.length > 0) {
      onEgressStagesChange(
        egressStages.map((st) => ({
          ...st,
          nodes: st.nodes.map((h) => (h.node_id > 0 ? { ...h, port: nextPort(h.node_id) } : h)),
        })),
      );
    }
    flashHint('已为画布中全部转发节点重新随机分配空闲端口');
  };

  const handleClearCanvas = () => {
    onEntryHopsChange([]);
    onExitHopsChange([]);
    onEgressStagesChange([]);
    onTargetsChange([]);
    setSelected(null);
    flashHint('已清空画布节点，可从左侧重新拖入');
  };

  // Drag handlers
  const handleDragStartNode = (e: React.DragEvent, nodeId: number) => {
    const payload: DragPayload = { kind: 'node', nodeId };
    dragPayloadRef.current = payload;
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('application/json', JSON.stringify(payload));
    e.dataTransfer.setData('text/plain', String(nodeId));
  };

  const handleDragStartExternal = (e: React.DragEvent) => {
    const payload: DragPayload = { kind: 'external_target' };
    dragPayloadRef.current = payload;
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('application/json', JSON.stringify(payload));
    e.dataTransfer.setData('text/plain', 'external_target');
  };

  const handleDropOnStage = (e: React.DragEvent, stageKey: string) => {
    e.preventDefault();
    setDragOverCol(null);
    let payload = dragPayloadRef.current;
    if (!payload) {
      try {
        const raw = e.dataTransfer.getData('application/json');
        if (raw) payload = JSON.parse(raw) as DragPayload;
      } catch {
        const fallback = e.dataTransfer.getData('text/plain');
        if (fallback === 'external_target') payload = { kind: 'external_target' };
        else if (Number(fallback) > 0) payload = { kind: 'node', nodeId: Number(fallback) };
      }
    }
    dragPayloadRef.current = null;
    if (!payload) return;
    if (payload.kind === 'external_target') {
      addExternalTarget();
    } else if (payload.nodeId) {
      addNodeToStage(payload.nodeId, stageKey);
    }
  };

  // Filtered dock nodes
  const filteredDockNodes = useMemo(() => {
    const q = dockQuery.trim().toLowerCase();
    const list = nodes.filter((n) => {
      if (dockRole === 'external') return false;
      if (dockRole === 'entry' && n.role !== 'entry') return false;
      if (dockRole === 'exit' && n.role !== 'exit') return false;
      if (dockRole === 'egress' && n.role !== 'egress') return false;
      if (dockRole === 'relay_direct' && n.role !== 'relay' && n.role !== 'overseas_direct') {
        return false;
      }
      if (
        dockRole === 'landing' &&
        n.role !== 'landing' &&
        !(n.landing_protocols ?? []).some((p) => p.installed)
      ) {
        return false;
      }
      if (q) {
        const hay = `${n.name} ${n.region} ${n.public_ip} ${n.private_ip} ${roleLabel(n.role)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Sort: paired IX exits first when entry is placed, then online first, then preferred country, then name
    return [...list].sort((a, b) => {
      if (hasEntryRoleInRule && a.role === 'exit' && b.role === 'exit') {
        const ap = allowedPairedExitIds.has(a.id) ? 0 : 1;
        const bp = allowedPairedExitIds.has(b.id) ? 0 : 1;
        if (ap !== bp) return ap - bp;
      }
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (targetCountry) {
        const ac = resolveNodeCountry(a) === targetCountry ? 0 : 1;
        const bc = resolveNodeCountry(b) === targetCountry ? 0 : 1;
        if (ac !== bc) return ac - bc;
      }
      return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
    });
  }, [nodes, dockRole, dockQuery, hasEntryRoleInRule, allowedPairedExitIds, targetCountry]);

  const modeBadge = inferCanvasRuleModeBadge(
    mode,
    skipIxExit,
    placedExitHops.length,
    egressStages.length,
  );

  // Build concise pipeline text summary for bottom bar
  const pipelineSummary = useMemo(() => {
    const parts: string[] = [];
    if (placedEntryHops.length > 0) {
      parts.push(
        placedEntryHops
          .map(({ hop }) => `${nodeMap.get(hop.node_id)?.name ?? `#${hop.node_id}`}:${hop.port || 'auto'}`)
          .join(' + '),
      );
    }
    if (mode === 'ix_chain' && !skipIxExit && placedExitHops.length > 0) {
      parts.push(
        placedExitHops
          .map(({ hop }) => `${nodeMap.get(hop.node_id)?.name ?? `#${hop.node_id}`}:${hop.port || 'auto'}`)
          .join(' | '),
      );
    }
    egressStages.forEach((st) => {
      const valid = st.nodes.filter((h) => h.node_id > 0);
      if (valid.length > 0) {
        parts.push(
          valid
            .map((h) => `${nodeMap.get(h.node_id)?.name ?? `#${h.node_id}`}:${h.port || 'auto'}`)
            .join(' | '),
        );
      }
    });
    if (placedTargets.length > 0) {
      parts.push(
        placedTargets
          .map(({ target }) => `${target.host || '未填目标'}:${target.port}`)
          .join(' | '),
      );
    }
    return parts.join('  →  ');
  }, [placedEntryHops, placedExitHops, egressStages, placedTargets, mode, skipIxExit, nodeMap]);

  // Helper to update selected hop in place
  const updateHop = (
    sel: Extract<SelectionTarget, { stage: 'entry' | 'exit' | 'egress' }>,
    patch: Partial<HopDraftLike>,
  ) => {
    if (sel.stage === 'entry') {
      onEntryHopsChange(entryHops.map((h, i) => (i === sel.idx ? { ...h, ...patch } : h)));
    } else if (sel.stage === 'exit') {
      onExitHopsChange(exitHops.map((h, i) => (i === sel.idx ? { ...h, ...patch } : h)));
    } else {
      onEgressStagesChange(
        egressStages.map((st, sIdx) =>
          sIdx === sel.stageIdx
            ? {
                ...st,
                nodes: st.nodes.map((h, i) => (i === sel.idx ? { ...h, ...patch } : h)),
              }
            : st,
        ),
      );
    }
  };

  const removeHop = (
    sel: Extract<SelectionTarget, { stage: 'entry' | 'exit' | 'egress' }>,
    e?: React.MouseEvent,
  ) => {
    if (e) e.stopPropagation();
    if (sel.stage === 'entry') {
      onEntryHopsChange(entryHops.filter((_, i) => i !== sel.idx));
    } else if (sel.stage === 'exit') {
      onExitHopsChange(exitHops.filter((_, i) => i !== sel.idx));
    } else {
      const next = egressStages
        .map((st, sIdx) =>
          sIdx === sel.stageIdx
            ? { ...st, nodes: st.nodes.filter((_, i) => i !== sel.idx) }
            : st,
        )
        .filter((st) => st.nodes.length > 0);
      onEgressStagesChange(next);
    }
    setSelected(null);
  };

  const removeTargetAt = (idx: number, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    onTargetsChange(targets.filter((_, i) => i !== idx));
    if (selected?.stage === 'target' && selected.idx === idx) {
      setSelected(null);
    }
  };

  const renderInspector = () => {
    if (!selected) {
      return (
        <div className="space-y-4">
          <div className="rd-well p-3.5 text-center space-y-1.5">
            <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
              点选画布中的任意节点进行精细配置
            </div>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
              拖入画布时已自动为节点随机分配空闲端口；点选卡片后可手动修改端口、绑定多网卡源 IP、切换落地机协议或开启 PROXY protocol v2。
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                规则备注
              </label>
              <textarea
                rows={3}
                className="rd-input !h-auto text-[12px]"
                placeholder="可选：记录用途、运营商线路或对接方信息..."
                value={remark}
                onChange={(e) => onRemarkChange(e.target.value)}
              />
            </div>

            {outdatedSmartNodes.length > 0 && (
              <div
                style={{
                  backgroundColor: 'var(--warn-soft)',
                  borderColor: 'color-mix(in srgb, var(--warn) 38%, transparent)',
                  color: 'var(--warn-soft-fg)',
                }}
                className="rounded-[var(--r-md)] border p-2.5 text-[11.5px] leading-relaxed"
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>智能选路需升级上游节点</span>
                </div>
                <p className="mt-1 opacity-90">
                  {outdatedSmartNodes.map((n) => n.name).join('、')} 版本较旧，暂不支持 Smart 自动择优，将回退为故障转移。
                </p>
              </div>
            )}
          </div>
        </div>
      );
    }

    if (selected.stage === 'target') {
      const target = targets[selected.idx];
      if (!target) return null;
      const landingNode = target.landing_node_id
        ? nodeMap.get(target.landing_node_id)
        : nodes.find(
            (n) =>
              (n.public_ip.trim() && n.public_ip.trim() === target.host.trim()) ||
              (n.private_ip.trim() && n.private_ip.trim() === target.host.trim()),
          );
      const installedProtos = (landingNode?.landing_protocols ?? []).filter((p) => p.installed);

      const updateTarget = (patch: Partial<RuleTarget>) => {
        onTargetsChange(targets.map((t, i) => (i === selected.idx ? { ...t, ...patch } : t)));
      };

      return (
        <div className="flex h-full flex-col gap-3.5">
          <div>
            <div className="flex items-center gap-2">
              <StatusLed tone={target.enabled ? 'ok' : 'idle'} />
              <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                {landingNode ? landingNode.name : '外部目标 / 对方 IX'}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
              {landingNode ? `${roleLabel(landingNode.role)} · ${landingNode.public_ip || landingNode.private_ip}` : '自定义外部地址'}
            </div>
          </div>

          {landingNode && installedProtos.length > 0 && (
            <div>
              <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                一键选用落地机已装协议
              </label>
              <div className="flex flex-wrap gap-1.5">
                {installedProtos.map((lp) => {
                  const active =
                    target.landing_protocol === lp.protocol && target.port === lp.port;
                  return (
                    <button
                      key={`${lp.protocol}-${lp.port}`}
                      type="button"
                      onClick={() => {
                        updateTarget({
                          port: lp.port,
                          landing_node_id: landingNode.id,
                          landing_protocol: lp.protocol as LandingProtocolKind,
                        });
                        onProtocolChange(recommendedRuleProtocolForLanding(lp.protocol));
                        onRuleGroupChange('with_landing');
                      }}
                      style={{
                        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-muted)',
                        borderColor: active ? 'var(--accent)' : 'var(--border)',
                        color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                      }}
                      className="rounded-[var(--r-sm)] border px-2 py-1 font-mono text-[11px] font-medium cursor-pointer"
                    >
                      {LANDING_PROTOCOL_META[lp.protocol].label} :{lp.port}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              目标 Host / IP {mode === 'ix_chain' && skipIxExit ? '（对方 IX IP）' : ''}
            </label>
            <input
              className="rd-input h-8 font-mono text-[12px]"
              placeholder="如 198.51.100.200 或 domain.example"
              value={target.host}
              onChange={(e) =>
                updateTarget({
                  host: e.target.value,
                  landing_node_id: landingNode && e.target.value.trim() === (landingNode.public_ip.trim() || landingNode.private_ip.trim()) ? landingNode.id : null,
                })
              }
            />
          </div>

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              目标端口 (1–65535)
            </label>
            <input
              type="number"
              min={1}
              max={65535}
              className="rd-input h-8 font-mono text-[12px]"
              value={target.port || ''}
              onChange={(e) => updateTarget({ port: Number(e.target.value) || 0 })}
            />
          </div>

          {protocol !== 'udp' && (
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                向最终目标发送 PROXY protocol
              </label>
              <select
                className="rd-input h-8 text-[12px]"
                value={ppSend}
                onChange={(e) => onPpSendChange(e.target.value as ProxyProtocolVersion)}
              >
                <option value="off">关闭 (默认)</option>
                <option value="v1">PROXY protocol v1</option>
                <option value="v2">PROXY protocol v2</option>
              </select>
            </div>
          )}

          <label className="rd-well flex items-center justify-between px-3 py-2 text-[12px] cursor-pointer">
            <span className="text-[var(--text-primary)]">启用此目标</span>
            <input
              type="checkbox"
              checked={target.enabled}
              onChange={(e) => updateTarget({ enabled: e.target.checked })}
              className="h-3.5 w-3.5"
            />
          </label>

          <div className="mt-auto border-t border-[var(--border)] pt-3">
            <button
              type="button"
              onClick={() => removeTargetAt(selected.idx)}
              className="rd-btn-danger h-8 w-full text-[12px]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              从画布移除此目标
            </button>
          </div>
        </div>
      );
    }

    // Selected forwarding hop (entry / exit / egress)
    const hop =
      selected.stage === 'entry'
        ? entryHops[selected.idx]
        : selected.stage === 'exit'
          ? exitHops[selected.idx]
          : egressStages[selected.stageIdx]?.nodes[selected.idx];
    if (!hop) return null;
    const node = nodeMap.get(hop.node_id);
    const interfaces = node?.interfaces ?? [];
    const currentEgressStage =
      selected.stage === 'egress' ? egressStages[selected.stageIdx] : null;

    return (
      <div className="flex h-full flex-col gap-3.5">
        <div>
          <div className="flex items-center gap-2">
            <StatusLed tone={node?.online ? 'ok' : 'err'} />
            <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
              {node?.name ?? `节点 #${hop.node_id}`}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
            {node && <Badge tone={roleBadgeTone(node.role)}>{roleLabel(node.role)}</Badge>}
            <span>{node?.public_ip || node?.private_ip || '—'}</span>
          </div>
        </div>

        {/* Port editor with random dice + manual override */}
        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <label className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              {selected.stage === 'entry' ? '入口监听端口' : '本跳接收端口'}
            </label>
            <button
              type="button"
              onClick={() => updateHop(selected, { port: allocatePortForNode(hop.node_id) })}
              className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--accent-text)] hover:border-[var(--accent)] cursor-pointer"
              title="在节点允许的端口范围内随机分配一个未占用端口"
            >
              <Dices className="h-3 w-3" />
              随机端口
            </button>
          </div>
          <input
            type="number"
            min={1}
            max={65535}
            className="rd-input h-8 font-mono text-[12.5px]"
            placeholder="留空则由面板自动分配"
            value={hop.port}
            onChange={(e) => updateHop(selected, { port: e.target.value })}
          />
          <div className="mt-1 flex items-center justify-between font-mono text-[10.5px] text-[var(--text-muted)]">
            <span>可用范围: {node?.port_range || '10000-60000'}</span>
            {hop.port && (
              <button
                type="button"
                onClick={() => updateHop(selected, { port: '' })}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                清空改自动
              </button>
            )}
          </div>
        </div>

        {/* Outbound bind IPv4 */}
        <div>
          <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
            出站绑定源 IPv4（多网卡选路）
          </label>
          <input
            className="rd-input h-8 font-mono text-[12px]"
            placeholder="留空则使用系统默认路由"
            value={hop.outbound_ip}
            onChange={(e) => updateHop(selected, { outbound_ip: e.target.value })}
          />
          {interfaces.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              <button
                type="button"
                onClick={() => updateHop(selected, { outbound_ip: '' })}
                style={{
                  backgroundColor: hop.outbound_ip === '' ? 'var(--accent-soft)' : 'var(--bg-muted)',
                  borderColor: hop.outbound_ip === '' ? 'var(--accent)' : 'var(--border)',
                  color: hop.outbound_ip === '' ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                }}
                className="rounded-[var(--r-xs)] border px-1.5 py-0.5 text-[10.5px] cursor-pointer"
              >
                默认路由
              </button>
              {interfaces.map((iface) => {
                const active = hop.outbound_ip.trim() === iface.ipv4;
                return (
                  <button
                    key={`${iface.name}-${iface.ipv4}`}
                    type="button"
                    onClick={() => updateHop(selected, { outbound_ip: iface.ipv4 })}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-muted)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                    }}
                    className="rounded-[var(--r-xs)] border px-1.5 py-0.5 font-mono text-[10.5px] cursor-pointer"
                  >
                    {iface.name}: {iface.ipv4}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Stage-level PROXY protocol v2 */}
        {protocol !== 'udp' && selected.stage === 'exit' && (
          <label className="rd-well flex items-center justify-between gap-2 px-3 py-2 text-[12px] cursor-pointer">
            <div>
              <div className="font-medium text-[var(--text-primary)]">IX 段 PROXY protocol v2</div>
              <div className="text-[10.5px] text-[var(--text-muted)]">向 IX 出口透传真实源 IP</div>
            </div>
            <input
              type="checkbox"
              checked={ixProxyProtocol}
              onChange={(e) => onIxProxyProtocolChange(e.target.checked)}
              className="h-3.5 w-3.5"
            />
          </label>
        )}

        {protocol !== 'udp' && selected.stage === 'egress' && currentEgressStage && (
          <label className="rd-well flex items-center justify-between gap-2 px-3 py-2 text-[12px] cursor-pointer">
            <div>
              <div className="font-medium text-[var(--text-primary)]">
                出口段 {selected.stageIdx + 1} PROXY protocol v2
              </div>
              <div className="text-[10.5px] text-[var(--text-muted)]">向上游透传真实源 IP</div>
            </div>
            <input
              type="checkbox"
              checked={currentEgressStage.proxy_protocol}
              onChange={(e) =>
                onEgressStagesChange(
                  egressStages.map((st, idx) =>
                    idx === selected.stageIdx
                      ? { ...st, proxy_protocol: e.target.checked }
                      : st,
                  ),
                )
              }
              className="h-3.5 w-3.5"
            />
          </label>
        )}

        <label className="rd-well flex items-center justify-between px-3 py-2 text-[12px] cursor-pointer">
          <span className="text-[var(--text-primary)]">启用此节点</span>
          <input
            type="checkbox"
            checked={hop.enabled}
            onChange={(e) => updateHop(selected, { enabled: e.target.checked })}
            className="h-3.5 w-3.5"
          />
        </label>

        <div className="mt-auto border-t border-[var(--border)] pt-3">
          <button
            type="button"
            onClick={() => removeHop(selected)}
            className="rd-btn-danger h-8 w-full text-[12px]"
          >
            <Trash2 className="h-3.5 w-3.5" />
            从画布移除此节点
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col overflow-hidden rounded-[var(--r-lg)] border border-[var(--border)] bg-[var(--bg-canvas)]">
      {/* Top Rule Metadata Bar */}
      <div
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-surface-solid)' }}
        className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5"
      >
        <input
          className="rd-input h-8 w-full sm:w-52 text-[12.5px] font-medium"
          placeholder="填写规则名称（如 香港 IX 专线）"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
        />

        <select
          aria-label="转发协议"
          className="rd-input h-8 w-auto min-w-[106px] text-[12px]"
          value={protocol}
          onChange={(e) => onProtocolChange(e.target.value as Protocol)}
        >
          {PROTOCOL_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          aria-label="规则分组"
          className="rd-input h-8 w-auto min-w-[118px] text-[12px]"
          value={ruleGroup}
          onChange={(e) => onRuleGroupChange(e.target.value as RuleGroup)}
        >
          {RULE_GROUP_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        {countryPresets.length > 0 && (
          <div className="inline-flex items-center gap-1">
            <Globe className="h-3.5 w-3.5 text-[var(--text-muted)] hidden sm:block" />
            <select
              aria-label="目标国家偏好"
              className="rd-input h-8 w-auto min-w-[108px] text-[12px]"
              value={targetCountry}
              onChange={(e) => onSelectCountryPreset(e.target.value)}
            >
              <option value="">全部国家</option>
              {countryPresets.map((p) => (
                <option key={p.code} value={p.code}>
                  {p.name}专线
                </option>
              ))}
            </select>
          </div>
        )}

        <label className="rd-well inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px] text-[var(--text-secondary)] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => onEnabledChange(e.target.checked)}
            className="h-3.5 w-3.5"
          />
          <span>启用</span>
        </label>

        <Badge tone={modeBadge.tone} className="font-mono">
          {modeBadge.label}
        </Badge>

        {mode === 'ix_chain' && !skipIxExit && hasEntryRoleInRule && (
          <div className="inline-flex items-center gap-1.5">
            <Badge tone={allowedPairedExitIds.size > 0 ? 'ok' : 'warn'} className="font-mono">
              {allowedPairedExitIds.size > 0
                ? `配对 IX 出口 ${allowedPairedExitIds.size} 台`
                : '当前前置暂无配对 IX'}
            </Badge>
            {onOpenIxPairs && (
              <button
                type="button"
                onClick={() => onOpenIxPairs(primaryEntryIdForPairs)}
                className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[var(--border)] bg-[var(--bg-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-text)] hover:border-[var(--accent)] cursor-pointer"
              >
                <Link2 className="h-3 w-3" />
                配对管理
              </button>
            )}
          </div>
        )}
      </div>

      {/* 3-Column Interactive Studio */}
      <div className="grid grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)_272px] min-h-[480px]">
        {/* Left: Node Rack Dock */}
        <aside
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-surface-solid)' }}
          className="flex flex-col border-b lg:border-b-0 lg:border-r"
        >
          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex items-center justify-between border-b px-3 py-2"
          >
            <span className="rd-kicker text-[9.5px]">
              <StatusLed tone="ok" className="!h-[5px] !w-[5px]" />
              NODE RACK
            </span>
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {filteredDockNodes.length} 台可用
            </span>
          </div>

          <div
            style={{ borderColor: 'var(--border)' }}
            className="space-y-2 border-b p-2.5"
          >
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                strokeWidth={1.75}
              />
              <input
                className="rd-input h-7 pl-8 text-[11.5px]"
                placeholder="搜索节点 / 地区 / IP..."
                value={dockQuery}
                onChange={(e) => setDockQuery(e.target.value)}
              />
            </div>

            <div className="flex flex-wrap gap-1">
              {(
                [
                  { key: 'all', label: '全部' },
                  { key: 'entry', label: '前置入口' },
                  { key: 'exit', label: 'IX 出口' },
                  { key: 'egress', label: '独立出口' },
                  { key: 'relay_direct', label: '通用/直连' },
                  { key: 'landing', label: '落地' },
                  { key: 'external', label: '外部目标' },
                ] as { key: DockRoleFilter; label: string }[]
              ).map((item) => {
                const active = dockRole === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setDockRole(item.key)}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-muted)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                    }}
                    className="rounded-[var(--r-xs)] border px-1.5 py-0.5 text-[10.5px] font-medium cursor-pointer"
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5 max-h-[340px] lg:max-h-[450px]">
            {/* Special Draggable External Target / Partner IX IP Card */}
            {(dockRole === 'all' || dockRole === 'external') && (
              <div
                draggable
                onDragStart={handleDragStartExternal}
                style={{
                  borderColor: 'color-mix(in srgb, var(--warn) 38%, var(--border))',
                  backgroundColor: 'var(--warn-soft)',
                }}
                className="group rounded-[var(--r-md)] border border-dashed px-2.5 py-2 cursor-grab active:cursor-grabbing transition-colors hover:border-[var(--warn)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <StatusLed tone="warn" className="!h-[6px] !w-[6px]" />
                    <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                      外部目标 / 对方 IX IP
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={addExternalTarget}
                    title="添加到目标列"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface-solid)] text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent-text)] cursor-pointer"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </div>
                <div className="mt-1 font-mono text-[10px] text-[var(--warn-soft-fg)]">
                  拖入目标列手填 IP:Port 或合作方 IX
                </div>
              </div>
            )}

            {filteredDockNodes.map((n) => {
              const isUsed = usedNodeIdsOnCanvas.has(n.id);
              const isPairedExit =
                hasEntryRoleInRule && n.role === 'exit' && allowedPairedExitIds.has(n.id);
              const isUnpairedExit =
                hasEntryRoleInRule && n.role === 'exit' && !allowedPairedExitIds.has(n.id);
              const country = resolveNodeCountry(n);
              const installedCount = (n.landing_protocols ?? []).filter((p) => p.installed).length;

              return (
                <div
                  key={n.id}
                  draggable
                  onDragStart={(e) => handleDragStartNode(e, n.id)}
                  style={{
                    borderColor: isPairedExit
                      ? 'color-mix(in srgb, var(--ok) 42%, var(--border))'
                      : 'var(--border)',
                    opacity: isUnpairedExit ? 0.52 : 1,
                  }}
                  className="rd-panel group px-2.5 py-2 cursor-grab active:cursor-grabbing transition-all hover:border-[var(--border-strong)]"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <StatusLed
                        tone={n.online ? 'ok' : 'idle'}
                        className="!h-[6px] !w-[6px]"
                      />
                      <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                        {n.name}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => addNodeToStage(n.id)}
                      title="点击加入对应阶段"
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-well)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent-text)] cursor-pointer"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>

                  <div className="mt-1 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1 truncate">
                      {country && <CountryFlag code={country} />}
                      <span>{roleLabel(n.role)}</span>
                      {installedCount > 0 && (
                        <span className="text-[var(--accent-text)]">· {installedCount}协议</span>
                      )}
                    </span>
                    {isUsed ? (
                      <span className="text-[var(--accent-text)]">已在画布</span>
                    ) : isPairedExit ? (
                      <span className="font-medium text-[var(--ok)]">已配对 ✓</span>
                    ) : isUnpairedExit ? (
                      <span>未配对</span>
                    ) : (
                      <span>{n.port_range}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        {/* Center: Interactive Pipeline Canvas */}
        <main
          className="relative flex min-w-0 flex-col"
          style={{
            backgroundImage:
              'radial-gradient(color-mix(in srgb, var(--border-strong) 45%, transparent) 0.9px, transparent 1px)',
            backgroundSize: '16px 16px',
          }}
        >
          {/* Canvas Toolbar */}
          <div
            style={{
              borderColor: 'var(--border)',
              backgroundColor: 'color-mix(in srgb, var(--bg-surface-solid) 86%, transparent)',
            }}
            className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 backdrop-blur-md"
          >
            <div className="flex flex-wrap items-center gap-2">
              <div className="rd-seg">
                <button
                  type="button"
                  data-active={mode === 'ix_chain'}
                  onClick={() => onModeChange('ix_chain')}
                  className="rd-seg-btn !h-6 !px-2 !text-[11px]"
                >
                  IX 专线
                </button>
                <button
                  type="button"
                  data-active={mode === 'direct'}
                  onClick={() => onModeChange('direct')}
                  className="rd-seg-btn !h-6 !px-2 !text-[11px]"
                >
                  直连起跳
                </button>
              </div>

              {mode === 'ix_chain' && (
                <button
                  type="button"
                  onClick={() => onToggleSkipIxExit(!skipIxExit)}
                  style={
                    skipIxExit
                      ? {
                          borderColor: 'var(--warn)',
                          backgroundColor: 'var(--warn-soft)',
                          color: 'var(--warn-soft-fg)',
                        }
                      : undefined
                  }
                  className="rd-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  <Unlink className="h-3 w-3" />
                  {skipIxExit ? '恢复自有 IX 出口' : '跳过 IX 出口'}
                </button>
              )}

              {egressStages.length < MAX_EXTRA_EGRESS_STAGES && (
                <button
                  type="button"
                  onClick={() =>
                    onEgressStagesChange([
                      ...egressStages,
                      { nodes: [], load_balance_strategy: 'failover', proxy_protocol: false },
                    ])
                  }
                  className="rd-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  <Plus className="h-3 w-3" />
                  添加出口跳
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleRerollAllPorts}
                title="为画布中全部转发节点重新随机分配空闲端口"
                className="rd-btn-secondary h-7 px-2 text-[11.5px]"
              >
                <Shuffle className="h-3 w-3" />
                重随机端口
              </button>
              <button
                type="button"
                onClick={handleClearCanvas}
                className="rd-btn-ghost h-7 px-2 text-[11.5px]"
              >
                清空
              </button>
            </div>
          </div>

          {/* Stage Columns + Live SVG Wires */}
          <div ref={boardRef} className="relative flex-1 overflow-x-auto p-4">
            <svg
              width={wires.w}
              height={wires.h}
              viewBox={`0 0 ${wires.w} ${wires.h}`}
              className="pointer-events-none absolute inset-0 z-[1]"
              aria-hidden="true"
            >
              {wires.items.map((w) => (
                <g key={w.key}>
                  <path
                    d={w.d}
                    fill="none"
                    stroke={w.stroke}
                    strokeOpacity={0.2}
                    strokeWidth={4}
                  />
                  <path
                    d={w.d}
                    fill="none"
                    stroke={w.stroke}
                    strokeOpacity={0.85}
                    strokeWidth={1.75}
                    strokeDasharray="7 7"
                    className="rd-flow-dash"
                  />
                  <circle cx={w.x1} cy={w.y1} r={3} fill={w.stroke} />
                  <circle cx={w.x2} cy={w.y2} r={3} fill={w.stroke} />
                </g>
              ))}
            </svg>

            <div className="relative z-[2] flex min-h-[340px] items-stretch gap-8">
              {/* Stage 1: Entry */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverCol('entry');
                }}
                onDragLeave={() => setDragOverCol((p) => (p === 'entry' ? null : p))}
                onDrop={(e) => handleDropOnStage(e, 'entry')}
                style={{
                  borderColor:
                    dragOverCol === 'entry' ? 'var(--accent)' : 'var(--border)',
                  boxShadow:
                    dragOverCol === 'entry' ? '0 0 0 2px var(--accent-soft)' : undefined,
                }}
                className="rd-surface flex min-w-[178px] flex-1 flex-col overflow-hidden transition-all"
              >
                <div
                  style={{ borderColor: 'var(--border)' }}
                  className="border-b px-3 py-2 space-y-0.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="rd-kicker text-[9px]">STAGE 01</span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      {placedEntryHops.length} 台
                    </span>
                  </div>
                  <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {mode === 'ix_chain' ? '前置入口' : '入口起跳节点'}
                  </div>
                </div>

                <div className="flex flex-1 flex-col gap-2 p-2.5">
                  {placedEntryHops.map(({ hop, idx }) => {
                    const node = nodeMap.get(hop.node_id);
                    const isSel = selected?.stage === 'entry' && selected.idx === idx;
                    const releasedPorts = portReleaseByNodeId.get(hop.node_id);
                    return (
                      <div
                        key={`entry-${hop.node_id}-${idx}`}
                        data-wire-stage="entry"
                        onClick={() => setSelected({ stage: 'entry', idx })}
                        style={{
                          borderColor: isSel ? 'var(--accent)' : 'var(--border-strong)',
                          boxShadow: isSel ? '0 0 0 2px var(--accent-soft)' : undefined,
                          opacity: hop.enabled ? 1 : 0.55,
                        }}
                        className="rd-panel relative cursor-pointer p-2.5 transition-all"
                      >
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: 'var(--accent)' }}
                          className="absolute bottom-2 left-0 top-2 w-[3px] rounded-r-full"
                        />
                        <div className="flex items-center justify-between gap-1 pl-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <StatusLed
                              tone={node?.online ? 'ok' : 'err'}
                              className="!h-[6px] !w-[6px]"
                            />
                            <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                              {node?.name ?? `#${hop.node_id}`}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => removeHop({ stage: 'entry', idx }, e)}
                            aria-label="移除节点"
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>

                        <div className="rd-well mt-2 flex items-center justify-between gap-1 px-2 py-1 font-mono text-[11.5px]">
                          <span className="font-semibold text-[var(--accent-text)]">
                            :{hop.port || 'auto'}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              updateHop(
                                { stage: 'entry', idx },
                                { port: allocatePortForNode(hop.node_id) },
                              );
                            }}
                            title="随机切换空闲端口"
                            className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--accent-text)] cursor-pointer"
                          >
                            <Dices className="h-3 w-3" />
                          </button>
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center gap-1 font-mono text-[10px] text-[var(--text-muted)] pl-1">
                          {node && resolveNodeCountry(node) && (
                            <CountryLabel code={resolveNodeCountry(node)} />
                          )}
                          {hop.outbound_ip && (
                            <span className="text-[var(--accent-text)]">源 {hop.outbound_ip}</span>
                          )}
                        </div>

                        {releasedPorts && releasedPorts.length > 0 && (
                          <div className="mt-1.5 rounded-[var(--r-xs)] border border-[var(--warn)]/35 bg-[var(--warn-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--warn-soft-fg)]">
                            旧端口 :{releasedPorts.join(', :')} 保存自动释放
                          </div>
                        )}
                      </div>
                    );
                  })}

                  <div className="rounded-[var(--r-md)] border border-dashed border-[var(--border-strong)] bg-[var(--bg-well)]/60 px-2.5 py-4 text-center text-[11px] text-[var(--text-muted)]">
                    {placedEntryHops.length === 0
                      ? mode === 'ix_chain'
                        ? '从左侧拖入「前置入口」节点'
                        : '从左侧拖入「通用 / 海外直连」节点'
                      : '+ 拖入更多节点并行监听'}
                  </div>
                </div>
              </div>

              {/* Stage 2: IX Exit (only in ix_chain mode) */}
              {mode === 'ix_chain' && (
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverCol('exit');
                  }}
                  onDragLeave={() => setDragOverCol((p) => (p === 'exit' ? null : p))}
                  onDrop={(e) => handleDropOnStage(e, 'exit')}
                  style={{
                    borderColor: skipIxExit
                      ? 'color-mix(in srgb, var(--warn) 42%, var(--border))'
                      : dragOverCol === 'exit'
                        ? 'var(--accent)'
                        : 'var(--border)',
                    boxShadow:
                      dragOverCol === 'exit' ? '0 0 0 2px var(--accent-soft)' : undefined,
                  }}
                  className={`rd-surface flex min-w-[178px] flex-1 flex-col overflow-hidden transition-all ${
                    skipIxExit ? 'border-dashed opacity-85' : ''
                  }`}
                >
                  <div
                    style={{ borderColor: 'var(--border)' }}
                    className="border-b px-3 py-2 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="rd-kicker text-[9px]">STAGE 02</span>
                      {placedExitHops.length >= 2 && !skipIxExit ? (
                        <select
                          aria-label="IX 出口负载均衡策略"
                          className="rd-input !h-5 w-auto !px-1.5 !pr-5 text-[10px]"
                          value={ixLbStrategy}
                          onChange={(e) =>
                            onIxLbStrategyChange(e.target.value as LoadBalanceStrategy)
                          }
                        >
                          {LB_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {skipIxExit ? '已跳过' : `${placedExitHops.length} 台`}
                        </span>
                      )}
                    </div>
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      IX 出口
                    </div>
                  </div>

                  <div className="flex flex-1 flex-col gap-2 p-2.5">
                    {skipIxExit ? (
                      <div
                        style={{
                          borderColor: 'color-mix(in srgb, var(--warn) 40%, transparent)',
                          backgroundColor: 'var(--warn-soft)',
                          color: 'var(--warn-soft-fg)',
                        }}
                        className="flex flex-1 flex-col items-center justify-center rounded-[var(--r-md)] border border-dashed p-3 text-center"
                      >
                        <div className="text-[12px] font-semibold">已跳过自有 IX 出口</div>
                        <p className="mt-1 text-[11px] opacity-85">
                          前置入口将直接转发到右侧填写的「对方 IX IP / 外部目标」
                        </p>
                        <button
                          type="button"
                          onClick={() => onToggleSkipIxExit(false)}
                          className="rd-btn-secondary mt-3 h-7 px-2.5 text-[11px]"
                        >
                          恢复 IX 出口阶段
                        </button>
                      </div>
                    ) : (
                      <>
                        {placedExitHops.map(({ hop, idx }) => {
                          const node = nodeMap.get(hop.node_id);
                          const isSel = selected?.stage === 'exit' && selected.idx === idx;
                          const releasedPorts = portReleaseByNodeId.get(hop.node_id);
                          return (
                            <div
                              key={`exit-${hop.node_id}-${idx}`}
                              data-wire-stage="exit"
                              onClick={() => setSelected({ stage: 'exit', idx })}
                              style={{
                                borderColor: isSel ? 'var(--accent)' : 'var(--border-strong)',
                                boxShadow: isSel ? '0 0 0 2px var(--accent-soft)' : undefined,
                                opacity: hop.enabled ? 1 : 0.55,
                              }}
                              className="rd-panel relative cursor-pointer p-2.5 transition-all"
                            >
                              <span
                                aria-hidden="true"
                                style={{ backgroundColor: 'var(--ok)' }}
                                className="absolute bottom-2 left-0 top-2 w-[3px] rounded-r-full"
                              />
                              <div className="flex items-center justify-between gap-1 pl-1">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <StatusLed
                                    tone={node?.online ? 'ok' : 'err'}
                                    className="!h-[6px] !w-[6px]"
                                  />
                                  <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                                    {node?.name ?? `#${hop.node_id}`}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={(e) => removeHop({ stage: 'exit', idx }, e)}
                                  aria-label="移除节点"
                                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>

                              <div className="rd-well mt-2 flex items-center justify-between gap-1 px-2 py-1 font-mono text-[11.5px]">
                                <span className="font-semibold text-[var(--ok)]">
                                  :{hop.port || 'auto'}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    updateHop(
                                      { stage: 'exit', idx },
                                      { port: allocatePortForNode(hop.node_id) },
                                    );
                                  }}
                                  title="随机切换空闲端口"
                                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--ok)] cursor-pointer"
                                >
                                  <Dices className="h-3 w-3" />
                                </button>
                              </div>

                              <div className="mt-1.5 flex flex-wrap items-center gap-1 font-mono text-[10px] text-[var(--text-muted)] pl-1">
                                {node?.private_ip && <span>IX {node.private_ip}</span>}
                                {ixProxyProtocol && protocol !== 'udp' && (
                                  <span className="text-[var(--ok)]">PPv2</span>
                                )}
                              </div>

                              {releasedPorts && releasedPorts.length > 0 && (
                                <div className="mt-1.5 rounded-[var(--r-xs)] border border-[var(--warn)]/35 bg-[var(--warn-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--warn-soft-fg)]">
                                  旧端口 :{releasedPorts.join(', :')} 保存自动释放
                                </div>
                              )}
                            </div>
                          );
                        })}

                        <div className="rounded-[var(--r-md)] border border-dashed border-[var(--border-strong)] bg-[var(--bg-well)]/60 px-2.5 py-4 text-center text-[11px] text-[var(--text-muted)]">
                          {placedExitHops.length === 0
                            ? '拖入已配对的「IX 出口」节点'
                            : '+ 拖入更多 IX 出口容灾/均衡'}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* Optional Stage 3..N: Egress Stages */}
              {egressStages.map((st, sIdx) => {
                const colKey = `egress-${sIdx}`;
                const placedStageNodes = st.nodes
                  .map((h, idx) => ({ hop: h, idx }))
                  .filter((x) => x.hop.node_id > 0);
                const stageNum = (mode === 'ix_chain' ? 3 : 2) + sIdx;

                return (
                  <div
                    key={colKey}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOverCol(colKey);
                    }}
                    onDragLeave={() => setDragOverCol((p) => (p === colKey ? null : p))}
                    onDrop={(e) => handleDropOnStage(e, colKey)}
                    style={{
                      borderColor:
                        dragOverCol === colKey ? 'var(--accent)' : 'var(--border)',
                      boxShadow:
                        dragOverCol === colKey ? '0 0 0 2px var(--accent-soft)' : undefined,
                    }}
                    className="rd-surface flex min-w-[178px] flex-1 flex-col overflow-hidden transition-all"
                  >
                    <div
                      style={{ borderColor: 'var(--border)' }}
                      className="border-b px-3 py-2 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="rd-kicker text-[9px]">STAGE 0{stageNum}</span>
                        <div className="flex items-center gap-1">
                          {placedStageNodes.length >= 2 && (
                            <select
                              aria-label={`出口阶段 ${sIdx + 1} 负载均衡`}
                              className="rd-input !h-5 w-auto !px-1.5 !pr-5 text-[10px]"
                              value={st.load_balance_strategy}
                              onChange={(e) =>
                                onEgressStagesChange(
                                  egressStages.map((item, i) =>
                                    i === sIdx
                                      ? {
                                          ...item,
                                          load_balance_strategy: e.target
                                            .value as LoadBalanceStrategy,
                                        }
                                      : item,
                                  ),
                                )
                              }
                            >
                              {LB_OPTIONS.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              onEgressStagesChange(egressStages.filter((_, i) => i !== sIdx));
                              if (selected?.stage === 'egress' && selected.stageIdx === sIdx) {
                                setSelected(null);
                              }
                            }}
                            title="移除此出口阶段"
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                      <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                        独立出口中转 {sIdx + 1}
                      </div>
                    </div>

                    <div className="flex flex-1 flex-col gap-2 p-2.5">
                      {placedStageNodes.map(({ hop, idx }) => {
                        const node = nodeMap.get(hop.node_id);
                        const isSel =
                          selected?.stage === 'egress' &&
                          selected.stageIdx === sIdx &&
                          selected.idx === idx;
                        const releasedPorts = portReleaseByNodeId.get(hop.node_id);
                        return (
                          <div
                            key={`${colKey}-${hop.node_id}-${idx}`}
                            data-wire-stage={colKey}
                            onClick={() => setSelected({ stage: 'egress', stageIdx: sIdx, idx })}
                            style={{
                              borderColor: isSel ? 'var(--accent)' : 'var(--border-strong)',
                              boxShadow: isSel ? '0 0 0 2px var(--accent-soft)' : undefined,
                              opacity: hop.enabled ? 1 : 0.55,
                            }}
                            className="rd-panel relative cursor-pointer p-2.5 transition-all"
                          >
                            <span
                              aria-hidden="true"
                              style={{ backgroundColor: 'var(--info)' }}
                              className="absolute bottom-2 left-0 top-2 w-[3px] rounded-r-full"
                            />
                            <div className="flex items-center justify-between gap-1 pl-1">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <StatusLed
                                  tone={node?.online ? 'ok' : 'err'}
                                  className="!h-[6px] !w-[6px]"
                                />
                                <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                                  {node?.name ?? `#${hop.node_id}`}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={(e) =>
                                  removeHop({ stage: 'egress', stageIdx: sIdx, idx }, e)
                                }
                                aria-label="移除节点"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </div>

                            <div className="rd-well mt-2 flex items-center justify-between gap-1 px-2 py-1 font-mono text-[11.5px]">
                              <span className="font-semibold text-[var(--info-soft-fg)]">
                                :{hop.port || 'auto'}
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  updateHop(
                                    { stage: 'egress', stageIdx: sIdx, idx },
                                    { port: allocatePortForNode(hop.node_id) },
                                  );
                                }}
                                title="随机切换空闲端口"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--accent-text)] cursor-pointer"
                              >
                                <Dices className="h-3 w-3" />
                              </button>
                            </div>

                            {releasedPorts && releasedPorts.length > 0 && (
                              <div className="mt-1.5 rounded-[var(--r-xs)] border border-[var(--warn)]/35 bg-[var(--warn-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--warn-soft-fg)]">
                                旧端口 :{releasedPorts.join(', :')} 保存自动释放
                              </div>
                            )}
                          </div>
                        );
                      })}

                      <div className="rounded-[var(--r-md)] border border-dashed border-[var(--border-strong)] bg-[var(--bg-well)]/60 px-2.5 py-4 text-center text-[11px] text-[var(--text-muted)]">
                        {placedStageNodes.length === 0
                          ? '拖入「独立出口」或「落地」节点'
                          : '+ 拖入更多节点负载均衡'}
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Final Stage: Targets */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverCol('target');
                }}
                onDragLeave={() => setDragOverCol((p) => (p === 'target' ? null : p))}
                onDrop={(e) => handleDropOnStage(e, 'target')}
                style={{
                  borderColor:
                    dragOverCol === 'target' ? 'var(--accent)' : 'var(--border)',
                  boxShadow:
                    dragOverCol === 'target' ? '0 0 0 2px var(--accent-soft)' : undefined,
                }}
                className="rd-surface flex min-w-[184px] flex-1 flex-col overflow-hidden transition-all"
              >
                <div
                  style={{ borderColor: 'var(--border)' }}
                  className="border-b px-3 py-2 space-y-1"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="rd-kicker text-[9px]">
                      STAGE 0{(mode === 'ix_chain' ? 3 : 2) + egressStages.length}
                    </span>
                    {placedTargets.length >= 2 ? (
                      <select
                        aria-label="目标负载均衡策略"
                        className="rd-input !h-5 w-auto !px-1.5 !pr-5 text-[10px]"
                        value={lbStrategy}
                        onChange={(e) =>
                          onLbStrategyChange(e.target.value as LoadBalanceStrategy)
                        }
                      >
                        {LB_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {placedTargets.length} 个
                      </span>
                    )}
                  </div>
                  <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {mode === 'ix_chain' && skipIxExit ? '对方 IX / 外部目标' : '落地 / 最终目标'}
                  </div>
                </div>

                <div className="flex flex-1 flex-col gap-2 p-2.5">
                  {placedTargets.map(({ target, idx }) => {
                    const landingNode = target.landing_node_id
                      ? nodeMap.get(target.landing_node_id)
                      : undefined;
                    const isSel = selected?.stage === 'target' && selected.idx === idx;
                    const protoBadge = target.landing_protocol
                      ? LANDING_PROTOCOL_META[target.landing_protocol]?.label
                      : null;

                    return (
                      <div
                        key={`target-${idx}`}
                        data-wire-stage="target"
                        onClick={() => setSelected({ stage: 'target', idx })}
                        style={{
                          borderColor: isSel ? 'var(--accent)' : 'var(--border-strong)',
                          boxShadow: isSel ? '0 0 0 2px var(--accent-soft)' : undefined,
                          opacity: target.enabled ? 1 : 0.55,
                        }}
                        className="rd-panel relative cursor-pointer p-2.5 transition-all"
                      >
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: 'var(--warn)' }}
                          className="absolute bottom-2 left-0 top-2 w-[3px] rounded-r-full"
                        />
                        <div className="flex items-center justify-between gap-1 pl-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <StatusLed
                              tone={target.enabled ? 'warn' : 'idle'}
                              className="!h-[6px] !w-[6px]"
                            />
                            <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                              {landingNode ? landingNode.name : '外部目标'}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => removeTargetAt(idx, e)}
                            aria-label="移除目标"
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>

                        <div className="rd-well mt-2 flex items-center justify-between gap-1 px-2 py-1 font-mono text-[11px]">
                          <span className="truncate font-semibold text-[var(--text-primary)]">
                            {target.host || '点击右侧填 IP'}:{target.port}
                          </span>
                          {protoBadge && (
                            <span className="shrink-0 text-[9.5px] text-[var(--accent-text)]">
                              {protoBadge}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  <button
                    type="button"
                    onClick={addExternalTarget}
                    className="rounded-[var(--r-md)] border border-dashed border-[var(--border-strong)] bg-[var(--bg-well)]/60 px-2.5 py-4 text-center text-[11px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                  >
                    {placedTargets.length === 0
                      ? '拖入「落地机」或点此手填外部 IP:Port'
                      : '+ 添加更多目标（多活/容灾）'}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Inline floating hint toast */}
          {inlineHint && (
            <div
              style={{
                backgroundColor: 'var(--bg-surface-solid)',
                borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border-strong))',
                boxShadow: 'var(--shadow-floating)',
              }}
              className="pointer-events-none absolute bottom-12 left-1/2 z-20 -translate-x-1/2 rounded-[var(--r-md)] border px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)]"
            >
              {inlineHint}
            </div>
          )}

          {/* Bottom Summary & Port-Release Diff Strip */}
          <div
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-surface-solid)' }}
            className="flex flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2"
          >
            <div className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
              {pipelineSummary || '从左侧拖拽节点到画布列，或点击节点上的 + 快速编排'}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {editing && portReleases.length > 0 ? (
                <Badge tone="warn" className="font-mono">
                  保存将自动释放:{' '}
                  {portReleases
                    .map((r) => `${r.node_name}:${r.port}`)
                    .slice(0, 3)
                    .join(', ')}
                  {portReleases.length > 3 ? ` +${portReleases.length - 3}` : ''}
                </Badge>
              ) : (
                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  LB: {lbStrategyLabel(lbStrategy)} · 拖入即随机分配空闲端口
                </span>
              )}
            </div>
          </div>
        </main>

        {/* Right: Precision Inspector */}
        <aside
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-surface-solid)' }}
          className="flex flex-col border-t lg:border-l lg:border-t-0"
        >
          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex items-center justify-between border-b px-3.5 py-2"
          >
            <span className="rd-kicker text-[9.5px]">
              <StatusLed tone="accent" className="!h-[5px] !w-[5px]" />
              INSPECTOR
            </span>
            <span className="font-mono text-[10px] text-[var(--text-muted)]">
              {selected
                ? selected.stage === 'egress'
                  ? `EGRESS ${selected.stageIdx + 1}`
                  : selected.stage.toUpperCase()
                : 'RULE'}
            </span>
          </div>
          <div className="flex-1 overflow-y-auto p-3.5">{renderInspector()}</div>
        </aside>
      </div>
    </div>
  );
}
