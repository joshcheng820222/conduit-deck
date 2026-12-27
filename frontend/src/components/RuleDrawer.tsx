import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Globe,
  Layers,
  Link2,
  List,
  Network,
  Plus,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  CreateRulePayload,
  ForwardRule,
  LandingProtocolKind,
  LoadBalanceStrategy,
  NodeRole,
  NodeView,
  Protocol,
  ProxyProtocolVersion,
  RuleGroup,
  RuleHopEndpoint,
  RuleHopStage,
  RuleMode,
  RulePrefill,
  RuleTarget,
} from '../api/types';
import { RULE_GROUP_OPTIONS, roleLabel } from '../utils/format';
import {
  countryTextFlag,
  getCountryMeta,
  getDedicatedLineCountryPresets,
  normalizeCountryCode,
  resolveNodeCountry,
} from '../utils/country';
import { CountryFlag, CountryLabel } from './CountryFlag';
import {
  LANDING_PROTOCOL_META,
  recommendedRuleProtocolForLanding,
} from '../utils/landingShare';
import {
  getCommonPairedExitIds,
  getPairedExitIdsForEntry,
} from '../utils/ixPairs';
import {
  getEgressStages,
  getEntryHops,
  getExitHops,
  lbStrategyLabel,
  MAX_EXTRA_EGRESS_STAGES,
  parseSemverSupportsSmart,
} from '../utils/ruleHops';
import {
  collectOccupiedPortsByNode,
  pickRandomFreePort,
} from '../utils/ruleCanvas';
import { RuleCanvasComposer } from './RuleCanvasComposer';
import { Badge, Drawer, OverlayPortal, StatusLed } from './ui';

interface RuleDrawerProps {
  open: boolean;
  editing: ForwardRule | null;
  prefill?: RulePrefill | null;
  nodes: NodeView[];
  rules?: ForwardRule[];
  onClose: () => void;
  onSaved: (rule: ForwardRule) => void;
  onOpenIxPairs?: (focusNodeId?: number | null) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

interface HopDraft {
  node_id: number;
  port: string;
  outbound_ip: string;
  enabled: boolean;
}

interface EgressStageDraft {
  nodes: HopDraft[];
  load_balance_strategy: LoadBalanceStrategy;
  proxy_protocol: boolean;
}

function isEntryRoleForMode(role: NodeRole, mode: RuleMode): boolean {
  if (mode === 'ix_chain') return role === 'entry';
  return role === 'relay' || role === 'overseas_direct';
}

function toHopDraft(ep: RuleHopEndpoint): HopDraft {
  return {
    node_id: ep.node_id,
    port: ep.port > 0 ? String(ep.port) : '',
    outbound_ip: ep.outbound_ip ?? '',
    enabled: ep.enabled ?? true,
  };
}

function OutboundIpPicker({
  label,
  hint,
  node,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  node: NodeView | undefined;
  value: string;
  onChange: (val: string) => void;
}) {
  const interfaces = node?.interfaces ?? [];
  return (
    <div>
      <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
        {label}
      </label>
      <input
        className="rd-input font-mono"
        placeholder="留空则使用系统默认路由"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {interfaces.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => onChange('')}
            style={{
              backgroundColor: value === '' ? 'var(--accent-soft)' : 'var(--bg-muted)',
              color: value === '' ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
              borderColor: value === '' ? 'var(--accent)' : 'var(--border)',
            }}
            className="rounded-[var(--r-xs)] border px-2 py-0.5 text-[11px] cursor-pointer"
          >
            默认路由
          </button>
          {interfaces.map((iface) => {
            const active = value.trim() === iface.ipv4;
            return (
              <button
                key={`${iface.name}-${iface.ipv4}`}
                type="button"
                onClick={() => onChange(iface.ipv4)}
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-muted)',
                  color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  borderColor: active ? 'var(--accent)' : 'var(--border)',
                }}
                className="rounded-[var(--r-xs)] border px-2 py-0.5 text-[11px] font-mono cursor-pointer"
              >
                {iface.name}: {iface.ipv4}
              </button>
            );
          })}
        </div>
      )}
      <p className="mt-1 text-[11px] text-[var(--text-muted)]">{hint}</p>
    </div>
  );
}

function HopEndpointList({
  hops,
  nodeMap,
  getOptionsForSlot,
  nodeLabel,
  portLabel,
  emptyOptionText,
  selectPromptText,
  outboundLabel,
  outboundHint,
  preferPrivateAddr,
  showRoleLabel,
  addLabel,
  onChange,
  onAdd,
  canAdd,
}: {
  hops: HopDraft[];
  nodeMap: Map<number, NodeView>;
  getOptionsForSlot: (slotIndex: number, currentNodeId: number) => NodeView[];
  nodeLabel: string;
  portLabel: string;
  emptyOptionText: string;
  selectPromptText: string;
  outboundLabel: string;
  outboundHint: string;
  preferPrivateAddr?: boolean;
  showRoleLabel?: boolean;
  addLabel: string;
  onChange: (next: HopDraft[]) => void;
  onAdd: () => void;
  canAdd: boolean;
}) {
  return (
    <div className="space-y-2.5">
      {hops.map((hop, idx) => {
        const node = nodeMap.get(hop.node_id);
        const options = getOptionsForSlot(idx, hop.node_id);
        const addrHint = node
          ? (preferPrivateAddr
              ? node.private_ip || node.public_ip
              : node.public_ip || node.private_ip) || '未配置地址'
          : null;
        return (
          <div
            key={idx}
            style={{
              backgroundColor: 'var(--bg-muted)',
              borderColor: 'var(--border)',
            }}
            className={`space-y-2.5 rounded-[var(--r-sm)] border p-3 ${
              hop.enabled ? '' : 'opacity-70'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[11.5px] font-mono text-[var(--text-secondary)]">
                <span className="font-semibold text-[var(--text-primary)]">
                  #{idx + 1}
                </span>
                {addrHint && <span>{addrHint}</span>}
              </div>
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={hop.enabled}
                    onChange={(e) =>
                      onChange(
                        hops.map((item, i) =>
                          i === idx ? { ...item, enabled: e.target.checked } : item,
                        ),
                      )
                    }
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                  启用
                </label>
                {hops.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onChange(hops.filter((_, i) => i !== idx))}
                    aria-label="移除该节点"
                    className="inline-flex items-center gap-1 rounded-[var(--r-xs)] px-1.5 py-0.5 text-[11.5px] text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--err)] cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    移除
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div className="col-span-2">
                <label className="block text-[11.5px] font-medium text-[var(--text-secondary)] mb-1">
                  {nodeLabel}
                </label>
                <select
                  className="rd-input"
                  value={hop.node_id}
                  onChange={(e) => {
                    const nextId = Number(e.target.value);
                    onChange(
                      hops.map((item, i) =>
                        i === idx
                          ? { ...item, node_id: nextId, outbound_ip: '' }
                          : item,
                      ),
                    );
                  }}
                >
                  {options.length === 0 ? (
                    <option value={0}>{emptyOptionText}</option>
                  ) : (
                    <>
                      {!hop.node_id && <option value={0}>{selectPromptText}</option>}
                      {options.map((n) => {
                        const cMeta = getCountryMeta(resolveNodeCountry(n));
                        return (
                          <option key={n.id} value={n.id}>
                            {cMeta ? `${countryTextFlag(cMeta.code)} ` : ''}
                            {showRoleLabel ? `[${roleLabel(n.role)}] ` : ''}
                            {n.name} (
                            {(preferPrivateAddr
                              ? n.private_ip || n.public_ip
                              : n.public_ip || n.private_ip) || '无地址'}{' '}
                            · {n.online ? '在线' : '离线'})
                          </option>
                        );
                      })}
                    </>
                  )}
                </select>
              </div>
              <div>
                <label className="block text-[11.5px] font-medium text-[var(--text-secondary)] mb-1">
                  {portLabel}
                </label>
                <input
                  className="rd-input font-mono"
                  placeholder="自动分配"
                  value={hop.port}
                  onChange={(e) =>
                    onChange(
                      hops.map((item, i) =>
                        i === idx ? { ...item, port: e.target.value } : item,
                      ),
                    )
                  }
                />
              </div>
            </div>

            <OutboundIpPicker
              label={outboundLabel}
              hint={outboundHint}
              node={node}
              value={hop.outbound_ip}
              onChange={(val) =>
                onChange(
                  hops.map((item, i) =>
                    i === idx ? { ...item, outbound_ip: val } : item,
                  ),
                )
              }
            />
          </div>
        );
      })}

      <div className="flex items-center justify-between pt-0.5">
        <button
          type="button"
          onClick={onAdd}
          disabled={!canAdd}
          className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline disabled:opacity-45 disabled:no-underline cursor-pointer disabled:cursor-not-allowed"
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={2} />
          {addLabel}
        </button>
        {!canAdd && (
          <span className="text-[11px] text-[var(--text-muted)]">
            无更多可用未占用节点
          </span>
        )}
      </div>
    </div>
  );
}

export function RuleDrawer({
  open,
  editing,
  prefill = null,
  nodes,
  rules = [],
  onClose,
  onSaved,
  onOpenIxPairs,
  onNotify,
}: RuleDrawerProps) {
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const rulesRef = useRef(rules);
  rulesRef.current = rules;

  const [editorView, setEditorView] = useState<'canvas' | 'form'>(() => {
    const saved = localStorage.getItem('rd_rule_editor_view');
    return saved === 'form' ? 'form' : 'canvas';
  });

  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [mode, setMode] = useState<RuleMode>('ix_chain');
  const [skipIxExit, setSkipIxExit] = useState(false);
  const [protocol, setProtocol] = useState<Protocol>('tcp');
  const [entryHops, setEntryHops] = useState<HopDraft[]>([
    { node_id: 0, port: '', outbound_ip: '', enabled: true },
  ]);
  const [exitHops, setExitHops] = useState<HopDraft[]>([]);
  const [ixLbStrategy, setIxLbStrategy] = useState<LoadBalanceStrategy>('failover');
  const [ixProxyProtocol, setIxProxyProtocol] = useState(false);
  const [egressStages, setEgressStages] = useState<EgressStageDraft[]>([]);
  const [targets, setTargets] = useState<RuleTarget[]>([
    { host: '', port: 443, enabled: true },
  ]);
  const [lbStrategy, setLbStrategy] = useState<LoadBalanceStrategy>('failover');
  const [ppSend, setPpSend] = useState<ProxyProtocolVersion>('off');
  const [ruleGroup, setRuleGroup] = useState<RuleGroup>('other');
  const [targetCountry, setTargetCountry] = useState<string>('');
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const countryPresets = useMemo(() => getDedicatedLineCountryPresets(nodes), [nodes]);

  const sortNodesWithPreferredCountry = (
    list: NodeView[],
    preferredCountry: string,
  ): NodeView[] => {
    if (!preferredCountry) return list;
    return [...list].sort((a, b) => {
      const aMatch = resolveNodeCountry(a) === preferredCountry ? 0 : 1;
      const bMatch = resolveNodeCountry(b) === preferredCountry ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return Number(b.online) - Number(a.online);
    });
  };

  useEffect(() => {
    if (!open) return;
    const latestNodes = nodesRef.current;
    const initCountry = editing ? '' : normalizeCountryCode(prefill?.target_country ?? '');
    setTargetCountry(initCountry);

    const entryNodes = sortNodesWithPreferredCountry(
      latestNodes.filter((n) => n.role === 'entry'),
      'CN',
    );
    const exitNodes = sortNodesWithPreferredCountry(
      latestNodes.filter((n) => n.role === 'exit'),
      initCountry,
    );
    const relayNodes = latestNodes.filter(
      (n) => n.role === 'relay' || n.role === 'overseas_direct',
    );
    const egressNodes = sortNodesWithPreferredCountry(
      latestNodes.filter((n) => n.role === 'egress' || n.role === 'landing'),
      initCountry,
    );
    setError(null);
    if (editing) {
      const latestNodeMap = new Map(latestNodes.map((n) => [n.id, n]));
      setName(editing.name);
      setEnabled(editing.enabled);
      setProtocol(editing.protocol);
      const edEntry = getEntryHops(editing).map(toHopDraft);
      const resolvedEdEntry =
        edEntry.length > 0
          ? edEntry
          : [{ node_id: editing.entry_node_id, port: String(editing.listen_port), outbound_ip: editing.entry_outbound_ip ?? '', enabled: true }];
      setEntryHops(resolvedEdEntry);
      const isExternalIxEntry =
        editing.mode === 'direct' &&
        resolvedEdEntry.some((h) => latestNodeMap.get(h.node_id)?.role === 'entry');
      if (isExternalIxEntry) {
        setMode('ix_chain');
        setSkipIxExit(true);
        setExitHops([]);
      } else {
        setMode(editing.mode);
        setSkipIxExit(false);
        if (editing.mode === 'ix_chain') {
          const edExit = getExitHops(editing).map(toHopDraft);
          setExitHops(
            edExit.length > 0
              ? edExit
              : [{ node_id: exitNodes[0]?.id ?? 0, port: '', outbound_ip: '', enabled: true }],
          );
        } else {
          setExitHops([]);
        }
      }
      setIxLbStrategy(editing.ix_load_balance_strategy ?? 'failover');
      setIxProxyProtocol(Boolean(editing.ix_proxy_protocol));
      setEgressStages(
        getEgressStages(editing)
          .slice(0, MAX_EXTRA_EGRESS_STAGES)
          .map((st) => ({
            nodes:
              st.nodes.length > 0
                ? st.nodes.map(toHopDraft)
                : [{ node_id: 0, port: '', outbound_ip: '', enabled: true }],
            load_balance_strategy: st.load_balance_strategy ?? 'failover',
            proxy_protocol: Boolean(st.proxy_protocol),
          })),
      );
      setTargets(
        editing.targets.length > 0
          ? editing.targets
          : [{ host: '', port: 443, enabled: true }],
      );
      setLbStrategy(editing.load_balance_strategy);
      setPpSend(editing.proxy_protocol_send);
      setRuleGroup(editing.rule_group || 'other');
      setRemark(editing.remark);
    } else {
      const latestNodeMap = new Map(latestNodes.map((n) => [n.id, n]));
      const occupiedMap = collectOccupiedPortsByNode(rulesRef.current);
      const draftAllocatedByNode = new Map<number, Set<number>>();
      const allocRandPort = (nodeId: number): string => {
        if (!nodeId || nodeId <= 0) return '';
        let used = draftAllocatedByNode.get(nodeId);
        if (!used) {
          used = new Set<number>();
          draftAllocatedByNode.set(nodeId, used);
        }
        const p = pickRandomFreePort(latestNodeMap.get(nodeId), occupiedMap, used);
        used.add(p);
        return String(p);
      };

      const hasPrefillIntent = Boolean(
        prefill &&
          (prefill.entry_node_id ||
            prefill.exit_node_id ||
            prefill.egress_node_id ||
            (prefill.targets && prefill.targets.length > 0) ||
            prefill.target_country ||
            prefill.name),
      );
      const startBlankCanvas = editorView === 'canvas' && !hasPrefillIntent;
      const canIx = entryNodes.length > 0 && exitNodes.length > 0;
      const defaultMode: RuleMode = prefill?.mode ?? (canIx ? 'ix_chain' : 'direct');
      const pairedFirstEntry = entryNodes.find(
        (n) => getPairedExitIdsForEntry(latestNodeMap, n.id).size > 0,
      );
      const defaultEntry =
        prefill?.entry_node_id ??
        (defaultMode === 'ix_chain'
          ? (pairedFirstEntry?.id ?? entryNodes[0]?.id ?? 0)
          : (relayNodes[0]?.id ?? 0));
      const allowedExitIdsForDefault = getPairedExitIdsForEntry(latestNodeMap, defaultEntry);
      const prefillExitValid =
        prefill?.exit_node_id !== undefined &&
        prefill.exit_node_id > 0 &&
        allowedExitIdsForDefault.has(prefill.exit_node_id);
      const defaultExit = prefillExitValid
        ? prefill!.exit_node_id!
        : (exitNodes.find(
            (n) => n.id !== defaultEntry && allowedExitIdsForDefault.has(n.id),
          )?.id ?? 0);
      const defaultEgress =
        prefill?.egress_node_id ??
        (egressNodes.find((n) => n.id !== defaultEntry && n.id !== defaultExit)?.id ?? 0);
      setName(prefill?.name ?? '');
      setEnabled(true);
      setMode(defaultMode);
      setSkipIxExit(false);
      setProtocol(prefill?.protocol ?? 'tcp');
      setEntryHops(
        startBlankCanvas
          ? []
          : [
              {
                node_id: defaultEntry,
                port: allocRandPort(defaultEntry),
                outbound_ip: prefill?.entry_outbound_ip ?? '',
                enabled: true,
              },
            ],
      );
      setExitHops(
        startBlankCanvas
          ? []
          : defaultMode === 'ix_chain'
            ? [
                {
                  node_id: defaultExit,
                  port: allocRandPort(defaultExit),
                  outbound_ip: prefill?.exit_outbound_ip ?? '',
                  enabled: true,
                },
              ]
            : [],
      );
      setIxLbStrategy('failover');
      setIxProxyProtocol(false);
      setEgressStages(
        prefill?.use_egress_hop
          ? [
              {
                nodes: [
                  {
                    node_id: defaultEgress,
                    port: allocRandPort(defaultEgress),
                    outbound_ip: prefill?.egress_outbound_ip ?? '',
                    enabled: true,
                  },
                ],
                load_balance_strategy: 'failover',
                proxy_protocol: false,
              },
            ]
          : [],
      );
      setTargets(
        prefill?.targets && prefill.targets.length > 0
          ? prefill.targets
          : startBlankCanvas
            ? []
            : [{ host: '', port: 443, enabled: true }],
      );
      setLbStrategy('failover');
      setPpSend('off');
      setRuleGroup(
        prefill?.rule_group ??
          (prefill?.use_egress_hop ? 'with_landing' : 'dedicated_only'),
      );
      setRemark('');
      if (initCountry && !prefill?.name) {
        const cMeta = getCountryMeta(initCountry);
        if (cMeta) setName(`${cMeta.name}专线`);
      }
      if (initCountry && (!prefill?.targets || prefill.targets.length === 0)) {
        const countryProtocolCandidates = sortNodesWithPreferredCountry(
          latestNodes.filter(
            (n) =>
              (n.role === 'landing' || (n.landing_protocols ?? []).some((p) => p.installed)) &&
              (n.landing_protocols ?? []).some((p) => p.installed) &&
              resolveNodeCountry(n) === initCountry,
          ),
          initCountry,
        );
        const matchedLanding =
          countryProtocolCandidates.find((n) => n.role === 'landing') ??
          countryProtocolCandidates[0];
        const firstLp =
          matchedLanding?.landing_protocols?.find((p) => p.installed && p.running) ??
          matchedLanding?.landing_protocols?.find((p) => p.installed);
        const lHost = matchedLanding
          ? matchedLanding.public_ip.trim() || matchedLanding.private_ip.trim()
          : '';
        if (matchedLanding && firstLp && lHost) {
          setTargets([
            {
              host: lHost,
              port: firstLp.port,
              enabled: true,
              landing_node_id: matchedLanding.id,
              landing_protocol: firstLp.protocol,
            },
          ]);
          setRuleGroup('with_landing');
          setProtocol(prefill?.protocol ?? recommendedRuleProtocolForLanding(firstLp.protocol));
        }
      }
    }
  }, [open, editing, prefill]);

  const editingEntryIds = useMemo(
    () => new Set(editing ? getEntryHops(editing).map((h) => h.node_id) : []),
    [editing],
  );
  const editingExitIds = useMemo(
    () => new Set(editing ? getExitHops(editing).map((h) => h.node_id) : []),
    [editing],
  );
  const editingEgressIds = useMemo(
    () =>
      new Set(
        editing
          ? getEgressStages(editing).flatMap((st) => st.nodes.map((n) => n.node_id))
          : [],
      ),
    [editing],
  );

  // Collect all node_ids currently chosen in any stage except the specified slot
  const getOtherSelectedNodeIds = (
    stageKey: string,
    slotIndex: number,
  ): Set<number> => {
    const used = new Set<number>();
    entryHops.forEach((h, i) => {
      if ((stageKey !== 'entry' || i !== slotIndex) && h.node_id > 0) {
        used.add(h.node_id);
      }
    });
    if (mode === 'ix_chain' && !skipIxExit) {
      exitHops.forEach((h, i) => {
        if ((stageKey !== 'exit' || i !== slotIndex) && h.node_id > 0) {
          used.add(h.node_id);
        }
      });
    }
    egressStages.forEach((st, sIdx) => {
      st.nodes.forEach((h, i) => {
        if ((stageKey !== `egress-${sIdx}` || i !== slotIndex) && h.node_id > 0) {
          used.add(h.node_id);
        }
      });
    });
    return used;
  };

  const getEntryOptions = (slotIndex: number, currentNodeId: number): NodeView[] => {
    const used = getOtherSelectedNodeIds('entry', slotIndex);
    const filtered = nodes.filter(
      (n) =>
        (!used.has(n.id) || n.id === currentNodeId) &&
        (isEntryRoleForMode(n.role, mode) ||
          (editing !== null &&
            (editing.mode === mode || (mode === 'ix_chain' && editing.mode === 'direct')) &&
            editingEntryIds.has(n.id))),
    );
    return mode === 'ix_chain' ? sortNodesWithPreferredCountry(filtered, 'CN') : filtered;
  };

  const activeEntryIdsForPairing = useMemo(() => {
    const enabledIds = entryHops
      .filter((h) => h.enabled && h.node_id > 0)
      .map((h) => h.node_id);
    return enabledIds.length > 0
      ? enabledIds
      : entryHops.filter((h) => h.node_id > 0).map((h) => h.node_id);
  }, [entryHops]);

  const hasEntryRoleInRule = useMemo(
    () =>
      activeEntryIdsForPairing.some((id) => nodeMap.get(id)?.role === 'entry'),
    [activeEntryIdsForPairing, nodeMap],
  );

  const allowedPairedExitIds = useMemo(
    () => getCommonPairedExitIds(nodeMap, activeEntryIdsForPairing),
    [nodeMap, activeEntryIdsForPairing],
  );

  const primaryEntryIdForPairs = useMemo(
    () =>
      activeEntryIdsForPairing.find((id) => nodeMap.get(id)?.role === 'entry') ?? null,
    [activeEntryIdsForPairing, nodeMap],
  );

  const syncExitHopsWithEntries = (nextEntries: HopDraft[]) => {
    if (mode !== 'ix_chain' || skipIxExit) return;
    const activeIds = (() => {
      const enabledIds = nextEntries
        .filter((h) => h.enabled && h.node_id > 0)
        .map((h) => h.node_id);
      return enabledIds.length > 0
        ? enabledIds
        : nextEntries.filter((h) => h.node_id > 0).map((h) => h.node_id);
    })();
    if (!activeIds.some((id) => nodeMap.get(id)?.role === 'entry')) return;

    const allowed = getCommonPairedExitIds(nodeMap, activeIds);
    const entrySet = new Set(nextEntries.map((h) => h.node_id).filter((id) => id > 0));
    const egressSet = new Set(
      egressStages.flatMap((st) => st.nodes.map((h) => h.node_id)).filter((id) => id > 0),
    );
    const sortedAllowedExits = sortNodesWithPreferredCountry(
      nodes.filter(
        (n) =>
          n.role === 'exit' &&
          allowed.has(n.id) &&
          !entrySet.has(n.id) &&
          !egressSet.has(n.id),
      ),
      targetCountry,
    );

    setExitHops((prev) => {
      const chosen = new Set<number>();
      let changed = false;
      const next = prev.map((hop) => {
        if (
          hop.node_id > 0 &&
          allowed.has(hop.node_id) &&
          !entrySet.has(hop.node_id) &&
          !egressSet.has(hop.node_id) &&
          !chosen.has(hop.node_id)
        ) {
          chosen.add(hop.node_id);
          return hop;
        }
        changed = true;
        const replacement = sortedAllowedExits.find((n) => !chosen.has(n.id));
        if (replacement) {
          chosen.add(replacement.id);
          return { ...hop, node_id: replacement.id, outbound_ip: '' };
        }
        return { ...hop, node_id: 0, outbound_ip: '' };
      });
      return changed ? next : prev;
    });
  };

  const handleEntryHopsChange = (nextEntries: HopDraft[]) => {
    setEntryHops(nextEntries);
    syncExitHopsWithEntries(nextEntries);
  };

  // When user saves new pairings in IxPairsDrawer while RuleDrawer stays open,
  // automatically fill an empty IX exit slot if a paired exit just became available.
  useEffect(() => {
    if (!open || mode !== 'ix_chain' || skipIxExit || !hasEntryRoleInRule) return;
    if (allowedPairedExitIds.size === 0) return;
    if (!exitHops.some((h) => h.node_id === 0)) return;
    syncExitHopsWithEntries(entryHops);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, skipIxExit, allowedPairedExitIds]);

  const handleToggleSkipIxExit = (nextSkip: boolean) => {
    setSkipIxExit(nextSkip);
    setError(null);
    if (nextSkip) {
      setExitHops([]);
      return;
    }
    if (editorView === 'canvas') {
      setExitHops([]);
      return;
    }
    const used = new Set<number>([
      ...entryHops.map((h) => h.node_id).filter((id) => id > 0),
      ...egressStages.flatMap((st) => st.nodes.map((h) => h.node_id)).filter((id) => id > 0),
    ]);
    const sorted = sortNodesWithPreferredCountry(
      nodes.filter(
        (n) =>
          n.role === 'exit' &&
          !used.has(n.id) &&
          (!hasEntryRoleInRule || allowedPairedExitIds.has(n.id)),
      ),
      targetCountry,
    );
    setExitHops([
      {
        node_id: sorted[0]?.id ?? 0,
        port: '',
        outbound_ip: '',
        enabled: true,
      },
    ]);
  };

  const getExitOptions = (slotIndex: number, currentNodeId: number): NodeView[] => {
    const used = getOtherSelectedNodeIds('exit', slotIndex);
    const filtered = nodes.filter((n) => {
      if (used.has(n.id) && n.id !== currentNodeId) return false;
      const isLegacyPreserved =
        editing !== null &&
        editing.mode === 'ix_chain' &&
        n.id === currentNodeId &&
        editingExitIds.has(n.id);
      if (isLegacyPreserved) return true;
      if (n.role !== 'exit') return false;
      if (mode === 'ix_chain' && hasEntryRoleInRule) {
        return allowedPairedExitIds.has(n.id);
      }
      return true;
    });
    return sortNodesWithPreferredCountry(filtered, targetCountry);
  };

  const getEgressOptions = (
    stageIdx: number,
    slotIndex: number,
    currentNodeId: number,
  ): NodeView[] => {
    const used = getOtherSelectedNodeIds(`egress-${stageIdx}`, slotIndex);
    const filtered = nodes.filter(
      (n) =>
        (!used.has(n.id) || n.id === currentNodeId) &&
        (n.role === 'egress' ||
          n.role === 'landing' ||
          (editing !== null && editingEgressIds.has(n.id))),
    );
    return sortNodesWithPreferredCountry(filtered, targetCountry);
  };

  const landingCandidates = useMemo(() => {
    const list = nodes.filter(
      (n) => n.role === 'landing' || (n.landing_protocols ?? []).some((p) => p.installed),
    );
    return sortNodesWithPreferredCountry(list, targetCountry);
  }, [nodes, targetCountry]);

  const handleSelectCountryPreset = (nextCode: string) => {
    setTargetCountry(nextCode);
    if (editing) return;

    const prevMeta = getCountryMeta(targetCountry);
    const nextMeta = getCountryMeta(nextCode);
    if (
      nextMeta &&
      (!name.trim() || (prevMeta && name.trim() === `${prevMeta.name}专线`))
    ) {
      setName(`${nextMeta.name}专线`);
    }

    if (nextCode) {
      const entryPool = sortNodesWithPreferredCountry(
        nodes.filter((n) => n.role === 'entry'),
        'CN',
      );
      const exitPool = sortNodesWithPreferredCountry(
        nodes.filter((n) => n.role === 'exit'),
        nextCode,
      );
      const currentEntryId = entryHops[0]?.node_id ?? 0;
      let resolvedEntryId = currentEntryId;
      if (mode === 'ix_chain' && entryPool.length > 0 && currentEntryId === 0) {
        const entryWithCountryExit = entryPool.find((en) => {
          const paired = getPairedExitIdsForEntry(nodeMap, en.id);
          return exitPool.some((ex) => paired.has(ex.id) && resolveNodeCountry(ex) === nextCode);
        });
        const picked =
          entryWithCountryExit ??
          entryPool.find((en) => getPairedExitIdsForEntry(nodeMap, en.id).size > 0) ??
          entryPool[0];
        resolvedEntryId = picked.id;
        setEntryHops([
          { node_id: picked.id, port: '', outbound_ip: '', enabled: true },
        ]);
      }
      const allowedForCountry = getPairedExitIdsForEntry(nodeMap, resolvedEntryId);
      const matchedExit = exitPool.find(
        (n) => resolveNodeCountry(n) === nextCode && allowedForCountry.has(n.id),
      );
      if (mode === 'ix_chain' && matchedExit) {
        setExitHops([
          { node_id: matchedExit.id, port: '', outbound_ip: '', enabled: true },
        ]);
      }

      const canAutoFillTarget =
        targets.length === 1 && !targets[0].host.trim() && !targets[0].landing_node_id;
      if (canAutoFillTarget) {
        const countryProtocolCandidates = nodes.filter(
          (n) =>
            (n.role === 'landing' || (n.landing_protocols ?? []).some((p) => p.installed)) &&
            resolveNodeCountry(n) === nextCode &&
            (n.landing_protocols ?? []).some((p) => p.installed),
        );
        const matchedLanding =
          countryProtocolCandidates.find((n) => n.role === 'landing') ??
          countryProtocolCandidates[0];
        const firstLp =
          matchedLanding?.landing_protocols?.find((p) => p.installed && p.running) ??
          matchedLanding?.landing_protocols?.find((p) => p.installed);
        const host = matchedLanding
          ? matchedLanding.public_ip.trim() || matchedLanding.private_ip.trim()
          : '';
        if (matchedLanding && firstLp && host) {
          setTargets([
            {
              host,
              port: firstLp.port,
              enabled: true,
              landing_node_id: matchedLanding.id,
              landing_protocol: firstLp.protocol,
            },
          ]);
          setRuleGroup('with_landing');
          setProtocol(recommendedRuleProtocolForLanding(firstLp.protocol));
        }
      }
    }
  };

  const handlePickLandingProtocol = (
    landingNode: NodeView,
    proto: LandingProtocolKind,
    port: number,
  ) => {
    const host = landingNode.public_ip.trim() || landingNode.private_ip.trim();
    if (!host) {
      setError(`节点「${landingNode.name}」未填写公网 IP 或内网 IP`);
      return;
    }
    const nextTarget: RuleTarget = {
      host,
      port,
      enabled: true,
      landing_node_id: landingNode.id,
      landing_protocol: proto,
    };
    setTargets((prev) => {
      const existingIdx = prev.findIndex(
        (t) => t.landing_node_id === landingNode.id && t.landing_protocol === proto,
      );
      if (existingIdx >= 0) {
        return prev.map((t, i) => (i === existingIdx ? nextTarget : t));
      }
      const blankIdx = prev.findIndex((t) => !t.host.trim());
      if (blankIdx >= 0) {
        return prev.map((t, i) => (i === blankIdx ? nextTarget : t));
      }
      return [...prev, nextTarget];
    });
    setRuleGroup('with_landing');
    setProtocol(recommendedRuleProtocolForLanding(proto));
  };

  const nextAvailableEntryNodeId = useMemo(() => {
    const used = getOtherSelectedNodeIds('entry', -1);
    const filtered = nodes.filter(
      (n) =>
        !used.has(n.id) &&
        (isEntryRoleForMode(n.role, mode) ||
          (editing !== null && editing.mode === mode && editingEntryIds.has(n.id))),
    );
    const pool = mode === 'ix_chain' ? sortNodesWithPreferredCountry(filtered, 'CN') : filtered;
    return pool[0]?.id ?? 0;
  }, [nodes, editing, mode, editingEntryIds, entryHops, exitHops, egressStages]);

  const nextAvailableExitNodeId = useMemo(() => {
    const used = getOtherSelectedNodeIds('exit', -1);
    const filtered = nodes.filter(
      (n) =>
        !used.has(n.id) &&
        n.role === 'exit' &&
        (!hasEntryRoleInRule || allowedPairedExitIds.has(n.id)),
    );
    const pool = sortNodesWithPreferredCountry(filtered, targetCountry);
    return pool[0]?.id ?? 0;
  }, [nodes, hasEntryRoleInRule, allowedPairedExitIds, entryHops, exitHops, egressStages, targetCountry]);

  const nextAvailableEgressNodeId = useMemo(() => {
    const used = getOtherSelectedNodeIds('egress-new', -1);
    const pool = sortNodesWithPreferredCountry(nodes, targetCountry);
    return (
      pool.find(
        (n) =>
          !used.has(n.id) &&
          (n.role === 'egress' ||
            n.role === 'landing' ||
            (editing !== null && editingEgressIds.has(n.id))),
      )?.id ?? 0
    );
  }, [nodes, editing, editingEgressIds, entryHops, exitHops, egressStages, targetCountry]);

  const handleModeChange = (nextMode: RuleMode) => {
    setMode(nextMode);
    if (nextMode !== 'ix_chain') {
      setSkipIxExit(false);
    }
    const downstreamIds = new Set<number>(
      egressStages.flatMap((st) => st.nodes.map((h) => h.node_id)).filter((id) => id > 0),
    );
    const validEntryPool = nodes.filter(
      (n) =>
        !downstreamIds.has(n.id) &&
        (isEntryRoleForMode(n.role, nextMode) ||
          (editing !== null && editing.mode === nextMode && editingEntryIds.has(n.id))),
    );
    const validEntrySet = new Set(validEntryPool.map((n) => n.id));
    const filteredEntries = entryHops.filter((h) => validEntrySet.has(h.node_id));
    const nextEntries: HopDraft[] =
      filteredEntries.length > 0
        ? filteredEntries
        : editorView === 'canvas'
          ? []
          : [
              {
                node_id: validEntryPool[0]?.id ?? 0,
                port: '',
                outbound_ip: '',
                enabled: true,
              },
            ];
    setEntryHops(nextEntries);

    if (nextMode === 'ix_chain' && !skipIxExit) {
      const usedNow = new Set([
        ...nextEntries.map((h) => h.node_id),
        ...downstreamIds,
      ]);
      const nextActiveEntryIds = nextEntries
        .filter((h) => h.node_id > 0)
        .map((h) => h.node_id);
      const nextHasEntryRole = nextActiveEntryIds.some(
        (id) => nodeMap.get(id)?.role === 'entry',
      );
      const nextAllowed = getCommonPairedExitIds(nodeMap, nextActiveEntryIds);
      const validExitPool = nodes.filter(
        (n) =>
          !usedNow.has(n.id) &&
          n.role === 'exit' &&
          (!nextHasEntryRole || nextAllowed.has(n.id)),
      );
      const validExitSet = new Set(validExitPool.map((n) => n.id));
      const keptExits = exitHops.filter((h) => validExitSet.has(h.node_id));
      setExitHops(
        keptExits.length > 0
          ? keptExits
          : editorView === 'canvas'
            ? []
            : [
                {
                  node_id: validExitPool[0]?.id ?? 0,
                  port: '',
                  outbound_ip: '',
                  enabled: true,
                },
              ],
      );
    } else {
      setExitHops([]);
    }
  };

  const handleAddEgressStage = () => {
    if (egressStages.length >= MAX_EXTRA_EGRESS_STAGES) return;
    const nodeId = nextAvailableEgressNodeId;
    setEgressStages((prev) => [
      ...prev,
      {
        nodes: [
          {
            node_id: nodeId,
            port: '',
            outbound_ip: '',
            enabled: true,
          },
        ],
        load_balance_strategy: 'failover',
        proxy_protocol: false,
      },
    ]);
    if (!editing && egressStages.length === 0) {
      if (targets.length === 1 && !targets[0].host.trim()) {
        setTargets([{ host: '127.0.0.1', port: 62525, enabled: true }]);
      }
      if (ruleGroup === 'dedicated_only') {
        setRuleGroup('with_landing');
      }
    }
  };

  const parseHopList = (
    drafts: HopDraft[],
    stageLabel: string,
  ): { ok: true; hops: RuleHopEndpoint[] } | { ok: false; err: string } => {
    if (drafts.length === 0) {
      return { ok: false, err: `${stageLabel}至少需要配置一个节点` };
    }
    const hops: RuleHopEndpoint[] = [];
    for (let i = 0; i < drafts.length; i++) {
      const d = drafts[i];
      if (!d.node_id) {
        return { ok: false, err: `请选择${stageLabel}节点 #${i + 1}` };
      }
      const trimmedPort = d.port.trim();
      let portNum = 0;
      if (trimmedPort !== '') {
        const parsed = Number(trimmedPort);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
          return {
            ok: false,
            err: `${stageLabel}节点 #${i + 1} 的端口必须留空（自动分配）或填写 1–65535`,
          };
        }
        portNum = parsed;
      }
      hops.push({
        node_id: d.node_id,
        port: portNum,
        outbound_ip: d.outbound_ip.trim() || null,
        enabled: d.enabled,
      });
    }
    if (!hops.some((h) => h.enabled)) {
      return { ok: false, err: `${stageLabel}至少需要启用一个节点` };
    }
    return { ok: true, hops };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError('请填写规则名称');
      return;
    }

    const parsedEntry = parseHopList(entryHops, '入口段');
    if (!parsedEntry.ok) {
      setError(parsedEntry.err);
      return;
    }

    const usesManagedIxExit = mode === 'ix_chain' && !skipIxExit;
    const submitMode: RuleMode = usesManagedIxExit ? 'ix_chain' : 'direct';

    let cleanExitHops: RuleHopEndpoint[] = [];
    if (usesManagedIxExit) {
      const parsedExit = parseHopList(exitHops, 'IX 出口段');
      if (!parsedExit.ok) {
        setError(parsedExit.err);
        return;
      }
      cleanExitHops = parsedExit.hops;

      const enabledEntryIds = parsedEntry.hops
        .filter((h) => h.enabled)
        .map((h) => h.node_id);
      if (enabledEntryIds.some((id) => nodeMap.get(id)?.role === 'entry')) {
        const strictAllowed = getCommonPairedExitIds(nodeMap, enabledEntryIds);
        const isEditingUnchangedEntries =
          editing !== null &&
          editing.mode === 'ix_chain' &&
          enabledEntryIds.every((id) => editingEntryIds.has(id));
        for (const xh of cleanExitHops) {
          if (!xh.enabled) continue;
          const legacyPreserved =
            isEditingUnchangedEntries && editingExitIds.has(xh.node_id);
          if (!strictAllowed.has(xh.node_id) && !legacyPreserved) {
            const xName = nodeMap.get(xh.node_id)?.name ?? `#${xh.node_id}`;
            setError(
              `IX 出口「${xName}」未与当前所选前置入口配对，请先在「节点管理 → IX 配对管理」中完成配对`,
            );
            return;
          }
        }
      }
    }

    if (egressStages.length > MAX_EXTRA_EGRESS_STAGES) {
      setError(`追加出口阶段最多支持 ${MAX_EXTRA_EGRESS_STAGES} 级`);
      return;
    }

    const cleanEgressStages: RuleHopStage[] = [];
    for (let i = 0; i < egressStages.length; i++) {
      const st = egressStages[i];
      const parsedStage = parseHopList(st.nodes, `出口阶段 ${i + 1}`);
      if (!parsedStage.ok) {
        setError(parsedStage.err);
        return;
      }
      cleanEgressStages.push({
        nodes: parsedStage.hops,
        load_balance_strategy: st.load_balance_strategy,
        proxy_protocol: protocol !== 'udp' ? st.proxy_protocol : false,
      });
    }

    // Check cross-rule duplicate node_id
    const seenNodeIds = new Set<number>();
    const allDraftHops = [
      ...parsedEntry.hops,
      ...cleanExitHops,
      ...cleanEgressStages.flatMap((st) => st.nodes),
    ];
    for (const h of allDraftHops) {
      if (seenNodeIds.has(h.node_id)) {
        const dupName = nodeMap.get(h.node_id)?.name ?? `#${h.node_id}`;
        setError(`同一条规则内不允许重复使用相同节点：${dupName}`);
        return;
      }
      seenNodeIds.add(h.node_id);
    }

    const cleanTargets: RuleTarget[] = targets.map((t) => ({
      host: t.host.trim(),
      port: Number(t.port),
      enabled: t.enabled,
      landing_node_id: t.landing_node_id ?? null,
      landing_protocol: t.landing_protocol ?? null,
    }));
    if (cleanTargets.some((t) => !t.host || !Number.isInteger(t.port) || t.port < 1 || t.port > 65535)) {
      setError('请检查目标主机与端口是否填写完整（端口 1–65535）');
      return;
    }
    if (!cleanTargets.some((t) => t.enabled)) {
      setError('至少需要启用一个目标');
      return;
    }

    const primaryEntry =
      parsedEntry.hops.find((h) => h.enabled) ?? parsedEntry.hops[0];
    const primaryExit =
      cleanExitHops.find((h) => h.enabled) ?? cleanExitHops[0] ?? null;
    const firstEgressStage = cleanEgressStages[0] ?? null;
    const primaryEgress =
      firstEgressStage?.nodes.find((h) => h.enabled) ??
      firstEgressStage?.nodes[0] ??
      null;

    const payload: CreateRulePayload = {
      name: name.trim(),
      enabled,
      mode: submitMode,
      protocol,
      entry_node_id: primaryEntry.node_id,
      listen_port: primaryEntry.port > 0 ? primaryEntry.port : null,
      entry_outbound_ip: primaryEntry.outbound_ip ?? null,
      exit_node_id: usesManagedIxExit && primaryExit ? primaryExit.node_id : null,
      ix_port:
        usesManagedIxExit && primaryExit && primaryExit.port > 0
          ? primaryExit.port
          : null,
      exit_outbound_ip:
        usesManagedIxExit && primaryExit ? primaryExit.outbound_ip ?? null : null,
      egress_node_id: primaryEgress ? primaryEgress.node_id : null,
      egress_port: primaryEgress && primaryEgress.port > 0 ? primaryEgress.port : null,
      egress_outbound_ip: primaryEgress ? primaryEgress.outbound_ip ?? null : null,
      egress_proxy_protocol:
        firstEgressStage && protocol !== 'udp' ? firstEgressStage.proxy_protocol : false,
      entry_hops: parsedEntry.hops,
      exit_hops: usesManagedIxExit ? cleanExitHops : [],
      ix_load_balance_strategy: usesManagedIxExit ? ixLbStrategy : 'first',
      egress_stages: cleanEgressStages,
      targets: cleanTargets,
      load_balance_strategy: lbStrategy,
      proxy_protocol_send: protocol === 'udp' ? 'off' : ppSend,
      ix_proxy_protocol: usesManagedIxExit && protocol !== 'udp' ? ixProxyProtocol : false,
      rule_group: ruleGroup,
      remark: remark.trim(),
    };

    setSaving(true);
    try {
      const saved = editing
        ? await api.updateRule(editing.id, payload)
        : await api.createRule(payload);
      onSaved(saved);
      onNotify('ok', editing ? '转发规则已更新并推送到节点' : '转发规则已创建并下发');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const outdatedForHops = (hops: HopDraft[]): NodeView[] => {
    const out: NodeView[] = [];
    const seen = new Set<number>();
    for (const h of hops) {
      if (!h.enabled || h.node_id <= 0 || seen.has(h.node_id)) continue;
      seen.add(h.node_id);
      const n = nodeMap.get(h.node_id);
      if (n && !parseSemverSupportsSmart(n.node_version)) {
        out.push(n);
      }
    }
    return out;
  };

  const outdatedSmartNodes = useMemo(() => {
    const map = new Map<number, NodeView>();
    const addFrom = (hops: HopDraft[]) => {
      for (const n of outdatedForHops(hops)) {
        map.set(n.id, n);
      }
    };
    const hasManagedIx = mode === 'ix_chain' && !skipIxExit;
    if (hasManagedIx && ixLbStrategy === 'smart') {
      addFrom(entryHops);
    }
    egressStages.forEach((st, idx) => {
      if (st.load_balance_strategy === 'smart') {
        const upstream =
          idx === 0
            ? hasManagedIx
              ? exitHops
              : entryHops
            : egressStages[idx - 1].nodes;
        addFrom(upstream);
      }
    });
    if (lbStrategy === 'smart') {
      const upstream =
        egressStages.length > 0
          ? egressStages[egressStages.length - 1].nodes
          : hasManagedIx
            ? exitHops
            : entryHops;
      addFrom(upstream);
    }
    return Array.from(map.values());
  }, [mode, skipIxExit, ixLbStrategy, entryHops, exitHops, egressStages, lbStrategy, nodeMap]);

  // Live chain preview items
  const chainPreviewSegments = useMemo(() => {
    const segs: { label: string; detail: string }[] = [];
    const eNames = entryHops
      .map((h) => nodeMap.get(h.node_id)?.name || '未选择')
      .join(' / ');
    segs.push({
      label: mode === 'ix_chain' ? `前置入口 ×${entryHops.length}` : `入口 ×${entryHops.length}`,
      detail: entryHops.length > 1 ? `${eNames} · 并行监听` : eNames,
    });
    if (mode === 'ix_chain' && !skipIxExit) {
      const xNames = exitHops
        .map((h) => nodeMap.get(h.node_id)?.name || '未选择')
        .join(' / ');
      const pp = protocol !== 'udp' && ixProxyProtocol ? ' · PPv2' : '';
      segs.push({
        label: `IX 中继 ×${exitHops.length}`,
        detail: `${xNames}${exitHops.length > 1 ? ` · ${lbStrategyLabel(ixLbStrategy)}` : ''}${pp}`,
      });
    }
    egressStages.forEach((st, idx) => {
      const gNames = st.nodes
        .map((h) => nodeMap.get(h.node_id)?.name || '未选择')
        .join(' / ');
      const pp = protocol !== 'udp' && st.proxy_protocol ? ' · PPv2' : '';
      segs.push({
        label: `出口 ${idx + 1} ×${st.nodes.length}`,
        detail: `${gNames}${st.nodes.length > 1 ? ` · ${lbStrategyLabel(st.load_balance_strategy)}` : ''}${pp}`,
      });
    });
    const enabledTargetsCount = targets.filter((t) => t.enabled).length;
    segs.push({
      label:
        mode === 'ix_chain' && skipIxExit
          ? `外部 IX / 目标 ×${enabledTargetsCount}`
          : `最终目标 ×${enabledTargetsCount}`,
      detail: `${lbStrategyLabel(lbStrategy)}${protocol !== 'udp' && ppSend !== 'off' ? ` · PP ${ppSend}` : ''}`,
    });
    return segs;
  }, [entryHops, exitHops, skipIxExit, ixLbStrategy, ixProxyProtocol, egressStages, targets, lbStrategy, ppSend, protocol, mode, nodeMap]);

  useEffect(() => {
    if (!open || editorView !== 'canvas') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, editorView, onClose]);

  const switchEditorView = (next: 'canvas' | 'form') => {
    setEditorView(next);
    localStorage.setItem('rd_rule_editor_view', next);
    if (next === 'form') {
      if (entryHops.length === 0) {
        setEntryHops([{ node_id: 0, port: '', outbound_ip: '', enabled: true }]);
      }
      if (mode === 'ix_chain' && !skipIxExit && exitHops.length === 0) {
        setExitHops([{ node_id: 0, port: '', outbound_ip: '', enabled: true }]);
      }
      if (targets.length === 0) {
        setTargets([{ host: '', port: 443, enabled: true }]);
      }
    }
  };

  if (open && editorView === 'canvas') {
    return (
      <OverlayPortal>
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-5"
          role="dialog"
          aria-modal="true"
          aria-label={editing ? `编辑规则 · ${editing.name}` : '新建转发规则'}
        >
        <div className="fixed inset-0 rd-scrim" onClick={onClose} />
        <div className="rd-dialog relative z-10 flex max-h-[93vh] w-full max-w-[1380px] flex-col overflow-hidden">
          {/* Workspace Masthead */}
          <div
            style={{ borderColor: 'var(--border)' }}
            className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5"
          >
            <div className="min-w-0">
              <div className="rd-kicker mb-1 text-[9.5px]">
                <StatusLed tone="accent" />
                <span>RULE PIPELINE COMPOSER</span>
              </div>
              <h2 className="truncate text-[16.5px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {editing ? `编辑规则 · ${editing.name}` : '新建转发规则'}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="rd-seg" role="tablist" aria-label="规则编辑模式切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected
                  data-active={true}
                  onClick={() => switchEditorView('canvas')}
                  className="rd-seg-btn"
                >
                  <Network className="h-3.5 w-3.5" strokeWidth={1.75} />
                  画布拖拽编排
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={false}
                  data-active={false}
                  onClick={() => switchEditorView('form')}
                  className="rd-seg-btn"
                >
                  <List className="h-3.5 w-3.5" strokeWidth={1.75} />
                  传统表单
                </button>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="关闭窗口"
                title="关闭 (Esc)"
                className="rd-btn-icon"
              >
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          </div>

          {/* Scrollable Canvas Body */}
          <form
            id="rule-canvas-form"
            onSubmit={handleSubmit}
            className="flex-1 overflow-y-auto p-3.5 sm:p-4 space-y-3"
          >
            {error && (
              <div
                style={{
                  backgroundColor: 'var(--err-soft)',
                  color: 'var(--err-soft-fg)',
                  borderColor: 'color-mix(in srgb, var(--err) 40%, transparent)',
                }}
                className="flex items-center gap-2 rounded-[var(--r-md)] border px-3.5 py-2 text-[12.5px]"
              >
                <StatusLed tone="err" />
                <span>{error}</span>
              </div>
            )}

            <RuleCanvasComposer
              editing={editing}
              nodes={nodes}
              rules={rules}
              name={name}
              onNameChange={setName}
              enabled={enabled}
              onEnabledChange={setEnabled}
              mode={mode}
              onModeChange={handleModeChange}
              skipIxExit={skipIxExit}
              onToggleSkipIxExit={handleToggleSkipIxExit}
              protocol={protocol}
              onProtocolChange={setProtocol}
              ruleGroup={ruleGroup}
              onRuleGroupChange={setRuleGroup}
              targetCountry={targetCountry}
              onSelectCountryPreset={handleSelectCountryPreset}
              remark={remark}
              onRemarkChange={setRemark}
              entryHops={entryHops}
              onEntryHopsChange={handleEntryHopsChange}
              exitHops={exitHops}
              onExitHopsChange={setExitHops}
              ixLbStrategy={ixLbStrategy}
              onIxLbStrategyChange={setIxLbStrategy}
              ixProxyProtocol={ixProxyProtocol}
              onIxProxyProtocolChange={setIxProxyProtocol}
              egressStages={egressStages}
              onEgressStagesChange={setEgressStages}
              targets={targets}
              onTargetsChange={setTargets}
              lbStrategy={lbStrategy}
              onLbStrategyChange={setLbStrategy}
              ppSend={ppSend}
              onPpSendChange={setPpSend}
              hasEntryRoleInRule={hasEntryRoleInRule}
              allowedPairedExitIds={allowedPairedExitIds}
              primaryEntryIdForPairs={primaryEntryIdForPairs}
              editingEntryIds={editingEntryIds}
              editingExitIds={editingExitIds}
              outdatedSmartNodes={outdatedSmartNodes}
              onOpenIxPairs={onOpenIxPairs}
              onCanvasNotice={onNotify}
            />
          </form>

          {/* Workspace Footer */}
          <div
            style={{
              borderColor: 'var(--border)',
              background: 'color-mix(in srgb, var(--bg-surface-solid) 94%, var(--bg-canvas))',
            }}
            className="flex flex-wrap items-center justify-between gap-2.5 border-t px-5 py-3"
          >
            <span className="text-[11.5px] text-[var(--text-muted)]">
              拖入画布默认自动分配节点范围内随机空闲端口，点选节点卡片可随时手工修改
            </span>
            <div className="flex items-center gap-2.5">
              <button type="button" className="rd-btn-secondary" onClick={onClose}>
                取消
              </button>
              <button
                type="submit"
                form="rule-canvas-form"
                className="rd-btn-primary"
                disabled={saving}
              >
                {saving ? '下发中...' : editing ? '保存并同步节点' : '创建并下发'}
              </button>
            </div>
          </div>
        </div>
      </div>
      </OverlayPortal>
    );
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={editing ? `编辑规则 · ${editing.name}` : '新建转发规则'}
      subtitle={`支持多入口并行、多节点负载均衡与自动熔断切换（最多追加 ${MAX_EXTRA_EGRESS_STAGES} 级出口）`}
      footer={
        <>
          <button type="button" className="rd-btn-secondary" onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            form="rule-form"
            className="rd-btn-primary"
            disabled={saving}
          >
            {saving ? '下发中...' : editing ? '保存并同步节点' : '创建并下发'}
          </button>
        </>
      }
    >
      <form id="rule-form" onSubmit={handleSubmit} className="space-y-5">
        <div className="flex items-center justify-between gap-2 rounded-[var(--r-md)] border border-[var(--border)] bg-[var(--bg-muted)] px-3 py-2">
          <span className="text-[12px] text-[var(--text-secondary)]">
            编排方式（草稿数据实时双向同步）
          </span>
          <div className="rd-seg" role="tablist" aria-label="规则编辑模式切换">
            <button
              type="button"
              role="tab"
              aria-selected={false}
              data-active={false}
              onClick={() => switchEditorView('canvas')}
              className="rd-seg-btn !h-6 !px-2 !text-[11.5px]"
            >
              <Network className="h-3 w-3" strokeWidth={1.75} />
              画布拖拽
            </button>
            <button
              type="button"
              role="tab"
              aria-selected
              data-active={true}
              onClick={() => switchEditorView('form')}
              className="rd-seg-btn !h-6 !px-2 !text-[11.5px]"
            >
              <List className="h-3 w-3" strokeWidth={1.75} />
              传统表单
            </button>
          </div>
        </div>
        {error && (
          <div
            style={{
              backgroundColor: 'var(--err-soft)',
              color: 'var(--err-soft-fg)',
              borderColor: 'var(--err)',
            }}
            className="rounded-[var(--r-sm)] border px-3 py-2 text-[13px]"
          >
            {error}
          </div>
        )}

        <div>
          <label className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
            <Globe className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} />
            专线目标国家 / 地区（按国家优先匹配 IX 出口与落地节点，仍支持跨区中转）
          </label>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => handleSelectCountryPreset('')}
              style={{
                backgroundColor: targetCountry === '' ? 'var(--accent-soft)' : 'var(--bg-surface)',
                borderColor: targetCountry === '' ? 'var(--accent)' : 'var(--border)',
                color: targetCountry === '' ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
              }}
              className="rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer"
            >
              全部国家
            </button>
            {countryPresets.map((preset) => {
              const active = targetCountry === preset.code;
              return (
                <button
                  key={preset.code}
                  type="button"
                  onClick={() => handleSelectCountryPreset(preset.code)}
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
                    color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  }}
                  className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer"
                >
                  <CountryFlag code={preset.code} flag={preset.flag} />
                  <span>{preset.name}专线</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
            转发拓扑
          </label>
          <div className="grid grid-cols-2 gap-2.5">
            {(
              [
                {
                  val: 'ix_chain',
                  title: 'IX 专线双跳',
                  desc: '前置入口经内网专线到 IX 节点，再直连或套多级出口',
                },
                {
                  val: 'direct',
                  title: '直连 / 通用起跳',
                  desc: '通用节点或海外直连机直连最终目标，或经多级出口负载均衡转发',
                },
              ] as const
            ).map((opt) => {
              const active = mode === opt.val;
              return (
                <button
                  key={opt.val}
                  type="button"
                  onClick={() => handleModeChange(opt.val)}
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
                    color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  }}
                  className="rounded-[var(--r-sm)] border px-3 py-2 text-left transition-colors cursor-pointer"
                >
                  <div className="text-[13px] font-medium">{opt.title}</div>
                  <div className="mt-0.5 text-[11.5px] opacity-85">{opt.desc}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Live Carbon Chain Summary */}
        <div
          style={{
            backgroundColor: 'var(--bg-muted)',
            borderColor: 'var(--border)',
            borderLeftColor: 'var(--accent)',
          }}
          className="rounded-[var(--r-xs)] border border-l-[3px] px-3 py-2.5"
        >
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
            <span>转发链路预览</span>
            <span className="font-mono text-[10.5px] text-[var(--accent-text)]">
              {chainPreviewSegments.length - 1} 跳节点 → 落地目标
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
            {chainPreviewSegments.map((seg, i) => (
              <React.Fragment key={seg.label + i}>
                {i > 0 && (
                  <ArrowRight
                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                    strokeWidth={1.75}
                  />
                )}
                <div
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border)',
                  }}
                  className="rounded-[var(--r-xs)] border px-2 py-1"
                >
                  <div className="font-medium text-[var(--text-primary)]">
                    {seg.label}
                  </div>
                  <div className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    {seg.detail}
                  </div>
                </div>
              </React.Fragment>
            ))}
          </div>
        </div>

        {outdatedSmartNodes.length > 0 && (
          <div
            style={{
              backgroundColor: 'var(--warn-soft)',
              borderColor: 'var(--border)',
              borderLeftColor: 'var(--warn)',
              color: 'var(--warn-soft-fg)',
            }}
            className="flex items-start gap-2.5 rounded-[var(--r-xs)] border border-l-[3px] px-3 py-2.5 text-[12px]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
            <div className="space-y-1">
              <div className="font-semibold">
                部分上游转发节点版本低于 v1.3.0，暂不支持「智能选路 (Smart)」
              </div>
              <div className="font-mono text-[11.5px]">
                受影响节点：
                {outdatedSmartNodes
                  .map((n) => `${n.name} (${n.node_version ? `v${n.node_version.replace(/^[vV]/, '')}` : '版本未知'})`)
                  .join('、')}
              </div>
              <div className="text-[11.5px] opacity-90">
                可放心保存：面板会自动为旧版节点降级下发「故障转移 (Failover)」保障兼容；前往「节点管理」将上述节点升级至 v1.3.0+ 后会自动推送并激活最低延迟智能选路。
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              规则名称
            </label>
            <input
              className="rd-input"
              placeholder="例如 HKIX-SG-Landing"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              传输协议
            </label>
            <select
              className="rd-input"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value as Protocol)}
            >
              <option value="tcp">TCP</option>
              <option value="udp">UDP</option>
              <option value="tcp_udp">TCP + UDP</option>
            </select>
          </div>
        </div>

        {/* Stage 1: Entry Hops (Parallel Listeners) */}
        <div
          style={{ borderColor: 'var(--border)', borderLeftColor: 'var(--accent)' }}
          className="space-y-3 rounded-[var(--r-sm)] border border-l-[3px] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                {mode === 'ix_chain'
                  ? '入口段（前置节点 · 支持多入口并行）'
                  : '入口段（通用 / 海外直连机 · 支持多入口并行）'}
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                所有已启用的入口节点将同时监听，规则流量按入口聚合计量（下游节点不重复计算）。
              </div>
            </div>
            {entryHops.length > 1 && (
              <span
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-soft-fg)',
                }}
                className="rounded-[var(--r-xs)] px-2 py-0.5 text-[11px] font-mono font-medium"
              >
                {entryHops.length} 节点并行
              </span>
            )}
          </div>

          <HopEndpointList
            hops={entryHops}
            nodeMap={nodeMap}
            getOptionsForSlot={getEntryOptions}
            nodeLabel="入口节点"
            portLabel="入口监听端口"
            emptyOptionText={
              mode === 'ix_chain'
                ? '暂无可用「前置入口」节点'
                : '暂无可用「通用节点 / 海外直连机」'
            }
            selectPromptText="请选择入口节点"
            showRoleLabel={mode === 'direct'}
            outboundLabel="入口出站绑定 IP（可选）"
            outboundHint={
              mode === 'ix_chain'
                ? '前置机有多网卡时可指定拨号 IX 专线使用的源 IPv4。'
                : '从指定网卡 IP 发起对下一跳的连接。'
            }
            addLabel="添加并行入口节点"
            onChange={handleEntryHopsChange}
            onAdd={() => {
              if (!nextAvailableEntryNodeId) return;
              const next = [
                ...entryHops,
                { node_id: nextAvailableEntryNodeId, port: '', outbound_ip: '', enabled: true },
              ];
              handleEntryHopsChange(next);
            }}
            canAdd={nextAvailableEntryNodeId > 0}
          />
        </div>

        {/* Stage 2: IX Exit Hops */}
        {mode === 'ix_chain' && (
          <div
            style={{
              borderColor: 'var(--border)',
              borderLeftColor: skipIxExit ? 'var(--border-strong)' : 'var(--accent)',
            }}
            className="space-y-3 rounded-[var(--r-sm)] border border-l-[3px] p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                  IX 出口段（{skipIxExit ? '已跳过 · 直连外部 IX' : '支持多节点负载均衡 / 熔断切换'}）
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                  {skipIxExit
                    ? '对方直接提供 IX 出口 IP 与端口时，无需选择自管 IX 出口节点，请在下方目标区直接填写。'
                    : '入口节点将按所选策略把流量分发到以下已配对的 IX 节点内网/公网中继端口。'}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <label
                  style={{
                    backgroundColor: skipIxExit ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    borderColor: skipIxExit ? 'var(--accent)' : 'var(--border)',
                    color: skipIxExit ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  }}
                  className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] border px-2 py-0.5 text-[11.5px] font-medium cursor-pointer select-none"
                >
                  <input
                    type="checkbox"
                    checked={skipIxExit}
                    onChange={(e) => handleToggleSkipIxExit(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                  <span>跳过 IX 出口（对方直给 IP:端口）</span>
                </label>
                {!skipIxExit && hasEntryRoleInRule && (
                  <Badge tone={allowedPairedExitIds.size > 0 ? 'accent' : 'warn'}>
                    <Link2 className="h-2.5 w-2.5" strokeWidth={2} />
                    {allowedPairedExitIds.size > 0
                      ? `已配对可选 ${allowedPairedExitIds.size} 台`
                      : '无已配对 IX 出口'}
                  </Badge>
                )}
                {!skipIxExit && onOpenIxPairs && (
                  <button
                    type="button"
                    onClick={() => onOpenIxPairs(primaryEntryIdForPairs)}
                    className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                  >
                    <Link2 className="h-3 w-3" strokeWidth={1.75} />
                    配置配对
                  </button>
                )}
                {!skipIxExit && exitHops.length > 1 && (
                  <span
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent-soft-fg)',
                    }}
                    className="rounded-[var(--r-xs)] px-2 py-0.5 text-[11px] font-mono font-medium"
                  >
                    {exitHops.length} 节点 · {lbStrategyLabel(ixLbStrategy)}
                  </span>
                )}
              </div>
            </div>

            {skipIxExit ? (
              <div
                style={{
                  backgroundColor: 'var(--bg-muted)',
                  borderColor: 'var(--border)',
                }}
                className="rounded-[var(--r-sm)] border px-3 py-2 text-[12px] text-[var(--text-secondary)]"
              >
                已启用 <strong>外部 IX 出口直转</strong>：前置入口将跳过自管 IX 出口节点与配对限制，直接把流量转发到下方填写的外部 IX IP 与端口（支持多个外部 IX 地址做故障转移 / 轮询 / 智能选路）。
              </div>
            ) : (
              <>

            {hasEntryRoleInRule && allowedPairedExitIds.size === 0 && (
              <div
                style={{
                  backgroundColor: 'var(--warn-soft)',
                  color: 'var(--warn-soft-fg)',
                }}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-sm)] px-3 py-2 text-[12px]"
              >
                <span className="flex items-start gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" strokeWidth={1.9} />
                  <span>
                    {activeEntryIdsForPairing.filter((id) => nodeMap.get(id)?.role === 'entry').length > 1
                      ? '当前所选多个并行前置入口没有共同配对的 IX 出口，请先在「IX 配对管理」中调整配对。'
                      : '当前所选前置入口尚未配对任何 IX 出口（严格模式禁止选择未配对出口），请先配置 IX 配对。'}
                  </span>
                </span>
                {onOpenIxPairs && (
                  <button
                    type="button"
                    onClick={() => onOpenIxPairs(primaryEntryIdForPairs)}
                    className="shrink-0 rounded-[var(--r-xs)] border border-current/25 px-2 py-0.5 text-[11.5px] font-medium hover:bg-black/5 cursor-pointer"
                  >
                    前往配对
                  </button>
                )}
              </div>
            )}

            {editing !== null &&
              editing.mode === 'ix_chain' &&
              hasEntryRoleInRule &&
              exitHops.some(
                (h) =>
                  h.enabled &&
                  h.node_id > 0 &&
                  !allowedPairedExitIds.has(h.node_id) &&
                  editingExitIds.has(h.node_id),
              ) && (
                <div
                  style={{
                    backgroundColor: 'var(--warn-soft)',
                    color: 'var(--warn-soft-fg)',
                  }}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-sm)] px-3 py-2 text-[12px]"
                >
                  <span className="flex items-start gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" strokeWidth={1.9} />
                    <span>
                      当前历史规则使用的 IX 出口尚未与所选前置入口配对（已保留原值避免影响编辑，建议补充配对）。
                    </span>
                  </span>
                  {onOpenIxPairs && (
                    <button
                      type="button"
                      onClick={() => onOpenIxPairs(primaryEntryIdForPairs)}
                      className="shrink-0 rounded-[var(--r-xs)] border border-current/25 px-2 py-0.5 text-[11.5px] font-medium hover:bg-black/5 cursor-pointer"
                    >
                      去补充配对
                    </button>
                  )}
                </div>
              )}

            <HopEndpointList
              hops={exitHops}
              nodeMap={nodeMap}
              getOptionsForSlot={getExitOptions}
              nodeLabel="IX 出口节点"
              portLabel="IX 中继端口"
              emptyOptionText={
                hasEntryRoleInRule
                  ? '当前前置入口暂无已配对的「IX 出口」'
                  : '暂无可用「IX 出口」节点'
              }
              selectPromptText="请选择 IX 出口节点"
              outboundLabel="IX 出口绑定源 IP（可选）"
              outboundHint="选择该规则在 IX 节点走哪个网卡/公网 IPv4 出站，适合多线 BGP 分流。"
              preferPrivateAddr
              addLabel="添加备选 IX 节点"
              onChange={setExitHops}
              onAdd={() => {
                if (!nextAvailableExitNodeId) return;
                setExitHops((prev) => [
                  ...prev,
                  { node_id: nextAvailableExitNodeId, port: '', outbound_ip: '', enabled: true },
                ]);
              }}
              canAdd={nextAvailableExitNodeId > 0}
            />

            <div className="grid grid-cols-1 gap-3 pt-1">
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  入口 → IX 多节点调度策略
                </label>
                <select
                  className="rd-input"
                  value={ixLbStrategy}
                  onChange={(e) => setIxLbStrategy(e.target.value as LoadBalanceStrategy)}
                >
                  <option value="first">仅主节点（仅使用第 1 个已启用节点）</option>
                  <option value="failover">故障转移（连续 3 次失败自动熔断 30s 切换）</option>
                  <option value="round_robin">轮询均衡（Round-Robin）</option>
                  <option value="smart">智能选路 · 最低延迟（自动测速择优）</option>
                </select>
                {ixLbStrategy === 'smart' && outdatedForHops(entryHops).length > 0 && (
                  <p className="mt-1 text-[11.5px] text-[var(--warn-soft-fg)]">
                    提示：{outdatedForHops(entryHops).map((n) => n.name).join('、')} 低于 v1.3.0，将先以故障转移运行直至节点升级。
                  </p>
                )}
              </div>
            </div>

            {protocol !== 'udp' && (
              <label className="flex items-start gap-2.5 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ixProxyProtocol}
                  onChange={(e) => setIxProxyProtocol(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                />
                <span>
                  <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                    前置 → IX 内网自动启用 PROXY protocol v2
                  </span>
                  <span className="block text-[11.5px] text-[var(--text-muted)]">
                    IX 节点将自动把全部已启用入口节点的出站 IP/内网 IP/公网 IP 加入信任白名单。
                  </span>
                </span>
              </label>
            )}
              </>
            )}
          </div>
        )}

        {/* Optional Extra Egress Stages (0..=MAX_EXTRA_EGRESS_STAGES) */}
        <div
          style={{ borderColor: egressStages.length > 0 ? 'var(--ok)' : 'var(--border)' }}
          className="space-y-3 rounded-[var(--r-sm)] border p-4 transition-colors"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                追加出口阶段（0–{MAX_EXTRA_EGRESS_STAGES} 级落地中转 · 可选）
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {egressStages.length === 0
                  ? `可按顺序追加 1–${MAX_EXTRA_EGRESS_STAGES} 级「出口」落地阶段，每级独立配置多节点负载均衡与 PP v2。`
                  : `当前已串联 ${egressStages.length} 级出口阶段（最多 ${MAX_EXTRA_EGRESS_STAGES} 级）。`}
              </div>
            </div>
            <button
              type="button"
              onClick={handleAddEgressStage}
              disabled={egressStages.length >= MAX_EXTRA_EGRESS_STAGES}
              className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-muted)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-text)] hover:border-[var(--accent)] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              {egressStages.length < MAX_EXTRA_EGRESS_STAGES
                ? egressStages.length === 0
                  ? '添加出口跳 1'
                  : `追加出口跳 ${egressStages.length + 1}`
                : `已达 ${MAX_EXTRA_EGRESS_STAGES} 级上限`}
            </button>
          </div>

          {egressStages.length > 0 && (
            <div
              className={
                egressStages.length > 2
                  ? 'space-y-3 max-h-[540px] overflow-y-auto pr-1'
                  : 'space-y-3'
              }
            >
              {egressStages.map((stage, stageIdx) => {
                const canAddToStage = nextAvailableEgressNodeId > 0;
                const prevStageLabel =
                  stageIdx === 0
                    ? mode === 'ix_chain'
                      ? 'IX 出口段'
                      : '入口段'
                    : `出口跳 ${stageIdx}`;
                const stageUpstreamHops =
                  stageIdx === 0
                    ? mode === 'ix_chain'
                      ? exitHops
                      : entryHops
                    : egressStages[stageIdx - 1].nodes;
                const stageOutdatedNodes =
                  stage.load_balance_strategy === 'smart'
                    ? outdatedForHops(stageUpstreamHops)
                    : [];
                return (
                  <div
                    key={stageIdx}
                    style={{
                      borderColor: 'var(--border)',
                      borderLeftColor: 'var(--ok)',
                      backgroundColor: 'var(--bg-surface)',
                    }}
                    className="space-y-3 rounded-[var(--r-sm)] border border-l-[3px] p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                          出口跳 {stageIdx + 1}
                        </span>
                        {stage.nodes.length > 1 && (
                          <span
                            style={{
                              backgroundColor: 'var(--ok-soft)',
                              color: 'var(--ok-soft-fg)',
                            }}
                            className="rounded-[var(--r-xs)] px-1.5 py-0.5 text-[10.5px] font-mono font-medium"
                          >
                            {stage.nodes.length} 节点 · {lbStrategyLabel(stage.load_balance_strategy)}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setEgressStages((prev) => prev.filter((_, i) => i !== stageIdx))
                        }
                        className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--err)] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                        移除本阶段
                      </button>
                    </div>

                    <HopEndpointList
                      hops={stage.nodes}
                      nodeMap={nodeMap}
                      getOptionsForSlot={(slotIdx, curId) =>
                        getEgressOptions(stageIdx, slotIdx, curId)
                      }
                      nodeLabel="出口节点"
                      portLabel="出口中继端口"
                      emptyOptionText="暂无可用「出口」角色节点"
                      selectPromptText="请选择出口节点"
                      outboundLabel="出口节点绑定源 IP（可选）"
                      outboundHint="向外连接下一跳或落地目标时使用的源 IPv4；连 127.0.0.1 时自动跳过。"
                      addLabel="添加同级负载出口节点"
                      onChange={(nextNodes) =>
                        setEgressStages((prev) =>
                          prev.map((st, i) =>
                            i === stageIdx ? { ...st, nodes: nextNodes } : st,
                          ),
                        )
                      }
                      onAdd={() => {
                        if (!nextAvailableEgressNodeId) return;
                        setEgressStages((prev) =>
                          prev.map((st, i) =>
                            i === stageIdx
                              ? {
                                  ...st,
                                  nodes: [
                                    ...st.nodes,
                                    {
                                      node_id: nextAvailableEgressNodeId,
                                      port: '',
                                      outbound_ip: '',
                                      enabled: true,
                                    },
                                  ],
                                }
                              : st,
                          ),
                        );
                      }}
                      canAdd={canAddToStage}
                    />

                    <div>
                      <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                        {prevStageLabel} → 出口跳 {stageIdx + 1} 调度策略
                      </label>
                      <select
                        className="rd-input"
                        value={stage.load_balance_strategy}
                        onChange={(e) => {
                          const val = e.target.value as LoadBalanceStrategy;
                          setEgressStages((prev) =>
                            prev.map((st, i) =>
                              i === stageIdx ? { ...st, load_balance_strategy: val } : st,
                            ),
                          );
                        }}
                      >
                        <option value="first">仅主节点（仅第 1 个已启用节点）</option>
                        <option value="failover">故障转移（连续 3 次失败自动熔断 30s 切换）</option>
                        <option value="round_robin">轮询均衡（Round-Robin）</option>
                        <option value="smart">智能选路 · 最低延迟（自动测速择优）</option>
                      </select>
                      {stageOutdatedNodes.length > 0 && (
                        <p className="mt-1 text-[11.5px] text-[var(--warn-soft-fg)]">
                          提示：{stageOutdatedNodes.map((n) => n.name).join('、')} 低于 v1.3.0，将先以故障转移运行直至节点升级。
                        </p>
                      )}
                    </div>

                    {protocol !== 'udp' && (
                      <label className="flex items-start gap-2.5 pt-0.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={stage.proxy_protocol}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setEgressStages((prev) =>
                              prev.map((st, i) =>
                                i === stageIdx ? { ...st, proxy_protocol: checked } : st,
                              ),
                            );
                          }}
                          className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                        />
                        <span>
                          <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                            {prevStageLabel} → 出口跳 {stageIdx + 1} 启用 PROXY protocol v2
                          </span>
                          <span className="block text-[11.5px] text-[var(--text-muted)]">
                            开启后本阶段全部节点自动将上一跳所有节点的出站/公私网 IP 加入信任白名单。
                          </span>
                        </span>
                      </label>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Final Targets */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="space-y-3 rounded-[var(--r-sm)] border p-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-[var(--text-primary)]">
              {mode === 'ix_chain' && skipIxExit
                ? '外部 IX 出口 / 落地目标（填写对方提供的 IP 与端口）'
                : '最终落地目标'}
            </span>
            <button
              type="button"
              onClick={() =>
                setTargets((prev) => [...prev, { host: '', port: 443, enabled: true }])
              }
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              添加目标
            </button>
          </div>

          {landingCandidates.length > 0 && (
            <div
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border)',
              }}
              className="rounded-[var(--r-sm)] border p-2.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2 text-[11.5px]">
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.75} />
                  从已配置「落地 / 直连」节点一键选用协议（同步 IP 与端口）
                </span>
                <span className="text-[var(--text-muted)]">点击协议即填入并切换为带落地规则</span>
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
                {landingCandidates.map((ln) => {
                  const lnCountry = resolveNodeCountry(ln);
                  const installed = (ln.landing_protocols ?? []).filter((p) => p.installed);
                  return (
                    <div
                      key={ln.id}
                      style={{ borderColor: 'var(--border)' }}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-xs)] border bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px]"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)] truncate">
                          {lnCountry && (
                            <>
                              <CountryLabel code={lnCountry} />
                              <span>·</span>
                            </>
                          )}
                          <span>{ln.name}</span>
                        </span>
                        {ln.role !== 'landing' && (
                          <Badge tone="info">{roleLabel(ln.role)}</Badge>
                        )}
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          {ln.public_ip || ln.private_ip || '未填 IP'}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {installed.length > 0 ? (
                          installed.map((lp) => {
                            const selected = targets.some(
                              (t) =>
                                t.landing_node_id === ln.id && t.landing_protocol === lp.protocol,
                            );
                            return (
                              <button
                                key={lp.protocol}
                                type="button"
                                onClick={() =>
                                  handlePickLandingProtocol(ln, lp.protocol, lp.port)
                                }
                                style={{
                                  backgroundColor: selected
                                    ? 'var(--accent-soft)'
                                    : 'var(--bg-surface)',
                                  borderColor: selected
                                    ? 'var(--accent)'
                                    : lp.running
                                      ? 'var(--ok)'
                                      : 'var(--border)',
                                  color: selected
                                    ? 'var(--accent-soft-fg)'
                                    : 'var(--text-primary)',
                                }}
                                className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border px-2 py-0.5 font-mono text-[11px] cursor-pointer hover:opacity-90"
                              >
                                <span
                                  className="h-1.5 w-1.5 rounded-full"
                                  style={{
                                    backgroundColor: lp.running
                                      ? 'var(--ok)'
                                      : 'var(--warn)',
                                  }}
                                />
                                {LANDING_PROTOCOL_META[lp.protocol].shortLabel}:{lp.port}
                              </button>
                            );
                          })
                        ) : (
                          <span className="text-[11px] text-[var(--text-muted)]">
                            尚未部署协议（请先在节点页配置落地协议）
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-2">
            {targets.map((target, idx) => {
              const linkedNode = target.landing_node_id
                ? nodeMap.get(target.landing_node_id)
                : undefined;
              const linkedCountry = linkedNode ? resolveNodeCountry(linkedNode) : '';
              return (
                <div key={idx} className="space-y-1">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={target.enabled}
                      onChange={(e) =>
                        setTargets((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, enabled: e.target.checked } : item,
                          ),
                        )
                      }
                      title="启用此目标"
                      className="h-4 w-4 accent-[var(--accent)]"
                    />
                    <input
                      className="rd-input font-mono min-w-0 flex-1"
                      placeholder="目标 IP 或域名"
                      value={target.host}
                      onChange={(e) =>
                        setTargets((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  host: e.target.value,
                                  landing_node_id: null,
                                  landing_protocol: null,
                                }
                              : item,
                          ),
                        )
                      }
                    />
                    <input
                      type="number"
                      className="rd-input font-mono w-24 shrink-0"
                      placeholder="端口"
                      value={target.port || ''}
                      onChange={(e) =>
                        setTargets((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, port: Number(e.target.value) } : item,
                          ),
                        )
                      }
                    />
                    {targets.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setTargets((prev) => prev.filter((_, i) => i !== idx))
                        }
                        aria-label="移除目标"
                        className="rounded-[var(--r-sm)] p-2 text-[var(--text-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--err)] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    )}
                  </div>
                  {target.landing_node_id && (
                    <div className="flex items-center gap-2 pl-6 text-[11px]">
                      <Badge tone="accent" className="font-mono">
                        <span>已关联落地：</span>
                        {linkedCountry && <CountryLabel code={linkedCountry} />}
                        <span>
                          {linkedNode?.name ?? `节点 #${target.landing_node_id}`}
                          {target.landing_protocol
                            ? ` · ${LANDING_PROTOCOL_META[target.landing_protocol].shortLabel}`
                            : ''}
                        </span>
                      </Badge>
                      <button
                        type="button"
                        onClick={() =>
                          setTargets((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    landing_node_id: null,
                                    landing_protocol: null,
                                  }
                                : item,
                            ),
                          )
                        }
                        className="inline-flex items-center gap-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <Unlink className="h-3 w-3" />
                        解除关联
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                多目标调度策略
              </label>
              <select
                className="rd-input"
                value={lbStrategy}
                onChange={(e) => setLbStrategy(e.target.value as LoadBalanceStrategy)}
              >
                <option value="first">主目标（仅第一个）</option>
                <option value="failover">故障转移（自动熔断切换）</option>
                <option value="round_robin">轮询均衡</option>
                <option value="smart">智能选路 · 最低延迟</option>
              </select>
              {lbStrategy === 'smart' &&
                outdatedForHops(
                  egressStages.length > 0
                    ? egressStages[egressStages.length - 1].nodes
                    : mode === 'ix_chain'
                      ? exitHops
                      : entryHops,
                ).length > 0 && (
                  <p className="mt-1 text-[11.5px] text-[var(--warn-soft-fg)]">
                    提示：
                    {outdatedForHops(
                      egressStages.length > 0
                        ? egressStages[egressStages.length - 1].nodes
                        : mode === 'ix_chain'
                          ? exitHops
                          : entryHops,
                    )
                      .map((n) => n.name)
                      .join('、')}{' '}
                    低于 v1.3.0，将先以故障转移运行直至节点升级。
                  </p>
                )}
            </div>
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                向落地端发送 PROXY protocol
              </label>
              <select
                className="rd-input"
                value={protocol === 'udp' ? 'off' : ppSend}
                disabled={protocol === 'udp'}
                onChange={(e) => setPpSend(e.target.value as ProxyProtocolVersion)}
              >
                <option value="off">关闭</option>
                <option value="v1">v1 (文本头)</option>
                <option value="v2">v2 (二进制头)</option>
              </select>
            </div>
          </div>
        </div>

        <div>
          <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
            规则分组
          </label>
          <div className="flex flex-wrap gap-1.5">
            {RULE_GROUP_OPTIONS.map((opt) => {
              const active = ruleGroup === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setRuleGroup(opt.value)}
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
                    color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                  }}
                  className="rounded-[var(--r-sm)] border px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer"
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="flex-1">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              备注
            </label>
            <input
              className="rd-input"
              placeholder="可选：用途说明"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 pt-5 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span className="text-[13px] font-medium text-[var(--text-primary)]">
              立即启用
            </span>
          </label>
        </div>
      </form>
    </Drawer>
  );
}
