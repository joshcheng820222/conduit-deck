import { useMemo, useState } from 'react';
import { GitBranch, List, Network, Plus, RotateCcw } from 'lucide-react';
import type {
  ForwardRule,
  HopLatencyReport,
  LiveTrafficResponse,
  NodeView,
} from '../api/types';
import { TopologyAuditList } from '../components/topology/TopologyAuditList';
import { TopologyCanvas } from '../components/topology/TopologyCanvas';
import { TopologyInspectorDrawer } from '../components/topology/TopologyInspectorDrawer';
import { buildTopologyModel } from '../components/topology/layout';
import type { TopoSelection } from '../components/topology/types';
import { EmptyState } from '../components/ui';
import { getEgressStages, getEntryHops } from '../utils/ruleHops';

type TopologyViewMode = 'canvas' | 'list';

interface TopologyPageProps {
  nodes: NodeView[];
  rules: ForwardRule[];
  hopLatencies?: HopLatencyReport[];
  live?: LiveTrafficResponse | null;
  onEditRule: (rule: ForwardRule) => void;
  onEditNode?: (node: NodeView) => void;
  onCreateRule: () => void;
}

export function TopologyPage({
  nodes,
  rules,
  hopLatencies = [],
  live = null,
  onEditRule,
  onEditNode = () => {},
  onCreateRule,
}: TopologyPageProps) {
  const [viewMode, setViewMode] = useState<TopologyViewMode>('canvas');
  const [entryFilter, setEntryFilter] = useState<number | null>(null);
  const [egressOrTargetFilter, setEgressOrTargetFilter] = useState<string | null>(null);
  const [selection, setSelection] = useState<TopoSelection>(null);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const entryChipOptions = useMemo(() => {
    const idSet = new Set<number>();
    for (const r of rules) {
      for (const h of getEntryHops(r)) {
        idSet.add(h.node_id);
      }
    }
    const ids = Array.from(idSet).sort((a, b) => a - b);
    return ids.map((id) => ({
      id,
      label: nodeMap.get(id)?.name ?? `节点 #${id}`,
    }));
  }, [rules, nodeMap]);

  const egressTargetChipOptions = useMemo(() => {
    const map = new Map<string, { key: string; label: string; kind: 'egress' | 'target' }>();
    for (const r of rules) {
      for (const st of getEgressStages(r)) {
        for (const ep of st.nodes) {
          const key = `egress:${ep.node_id}`;
          if (!map.has(key)) {
            map.set(key, {
              key,
              label: `出口 · ${nodeMap.get(ep.node_id)?.name ?? `#${ep.node_id}`}`,
              kind: 'egress',
            });
          }
        }
      }
      for (const t of r.targets) {
        if (!t.enabled) continue;
        const key = `target:${t.host}`;
        if (!map.has(key)) {
          map.set(key, {
            key,
            label: t.host,
            kind: 'target',
          });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'egress' ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
  }, [rules, nodeMap]);

  const filteredRulesForList = useMemo(() => {
    return rules.filter((r) => {
      if (
        entryFilter !== null &&
        !getEntryHops(r).some((h) => h.node_id === entryFilter)
      ) {
        return false;
      }
      if (egressOrTargetFilter) {
        if (egressOrTargetFilter.startsWith('egress:')) {
          const wantId = Number(egressOrTargetFilter.slice('egress:'.length));
          const hasEgress = getEgressStages(r).some((st) =>
            st.nodes.some((ep) => ep.node_id === wantId),
          );
          if (!hasEgress) return false;
        } else if (egressOrTargetFilter.startsWith('target:')) {
          const wantHost = egressOrTargetFilter.slice('target:'.length);
          if (!r.targets.some((t) => t.enabled && t.host === wantHost)) return false;
        }
      }
      return true;
    });
  }, [rules, entryFilter, egressOrTargetFilter]);

  const model = useMemo(
    () =>
      buildTopologyModel(nodes, rules, hopLatencies, live, {
        entryNodeId: entryFilter,
        egressOrTargetKey: egressOrTargetFilter,
      }),
    [nodes, rules, hopLatencies, live, entryFilter, egressOrTargetFilter],
  );

  if (rules.length === 0) {
    return (
      <div className="space-y-5">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            链路拓扑
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            审计前置入口节点、IX 专线内网跳、逐规则出站源 IP 与落地目标映射
          </p>
        </div>
        <EmptyState
          icon={<GitBranch className="h-5 w-5" strokeWidth={1.75} />}
          title="尚无专线链路可展示"
          description="创建第一条 IX 专线双跳或单跳直连规则后，这里会自动绘出完整转发路径。"
          action={
            nodes.length > 0 ? (
              <button type="button" className="rd-btn-primary" onClick={onCreateRule}>
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                新建规则
              </button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const hasFilters = entryFilter !== null || egressOrTargetFilter !== null;
  const filterSignature = `${entryFilter ?? 'all'}|${egressOrTargetFilter ?? 'all'}`;

  return (
    <div className="space-y-4">
      {/* Header & Status Strip + Dual View Switcher */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            链路拓扑
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            多跳实时延迟拓扑画布、全链路追踪、历史 RTT 走势与规则路径审计
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Hop Latency Status Strip */}
          <div
            style={{
              borderColor: 'var(--border)',
              backgroundColor: 'var(--bg-surface)',
            }}
            className="flex flex-wrap items-center gap-2.5 rounded-[var(--r-sm)] border px-3 py-1.5 font-mono text-[11.5px] tabular"
          >
            <span className="inline-flex items-center gap-1.5 text-[var(--text-primary)]">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--ok)' }} />
              正常 {model.statusCounts.good}
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--text-primary)]">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--warn)' }} />
              告警 {model.statusCounts.warn}
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--text-primary)]">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--err)' }} />
              异常 {model.statusCounts.bad}
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--text-muted)' }}
              />
              未知 {model.statusCounts.unknown}
            </span>
          </div>

          {/* Dual-View Switcher */}
          <div
            style={{
              backgroundColor: 'var(--bg-muted)',
              borderColor: 'var(--border)',
            }}
            className="inline-flex rounded-[var(--r-md)] border p-0.5 text-[12px]"
            role="tablist"
            aria-label="拓扑视图切换"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'canvas'}
              onClick={() => setViewMode('canvas')}
              style={{
                backgroundColor:
                  viewMode === 'canvas' ? 'var(--bg-surface-solid)' : 'transparent',
                color:
                  viewMode === 'canvas' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] px-2.5 py-1 font-medium transition-colors cursor-pointer"
            >
              <Network className="h-3.5 w-3.5" strokeWidth={1.75} />
              拓扑画布
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'list'}
              onClick={() => setViewMode('list')}
              style={{
                backgroundColor:
                  viewMode === 'list' ? 'var(--bg-surface-solid)' : 'transparent',
                color:
                  viewMode === 'list' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] px-2.5 py-1 font-medium transition-colors cursor-pointer"
            >
              <List className="h-3.5 w-3.5" strokeWidth={1.75} />
              审计列表
            </button>
          </div>

          <button type="button" className="rd-btn-primary" onClick={onCreateRule}>
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            新建规则
          </button>
        </div>
      </div>

      {/* Filter Chips Strip (Entry & Egress/Target) */}
      {(entryChipOptions.length > 1 || egressTargetChipOptions.length > 1) && (
        <div className="rd-surface flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5 text-[12px]">
          {entryChipOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11.5px] font-medium text-[var(--text-muted)] mr-0.5">
                入口:
              </span>
              <button
                type="button"
                onClick={() => setEntryFilter(null)}
                style={{
                  backgroundColor:
                    entryFilter === null ? 'var(--accent-soft)' : 'var(--bg-muted)',
                  color:
                    entryFilter === null ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                }}
                className="rounded-[var(--r-xs)] px-2 py-0.5 font-medium transition-colors cursor-pointer"
              >
                全部
              </button>
              {entryChipOptions.map((opt) => {
                const active = entryFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setEntryFilter(active ? null : opt.id)}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-muted)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-secondary)',
                    }}
                    className="rounded-[var(--r-xs)] px-2 py-0.5 font-medium transition-colors cursor-pointer"
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          {egressTargetChipOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11.5px] font-medium text-[var(--text-muted)] mr-0.5">
                出口 / 落地:
              </span>
              <button
                type="button"
                onClick={() => setEgressOrTargetFilter(null)}
                style={{
                  backgroundColor:
                    egressOrTargetFilter === null ? 'var(--ok-soft)' : 'var(--bg-muted)',
                  color:
                    egressOrTargetFilter === null
                      ? 'var(--ok-soft-fg)'
                      : 'var(--text-secondary)',
                }}
                className="rounded-[var(--r-xs)] px-2 py-0.5 font-medium transition-colors cursor-pointer"
              >
                全部
              </button>
              {egressTargetChipOptions.map((opt) => {
                const active = egressOrTargetFilter === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setEgressOrTargetFilter(active ? null : opt.key)}
                    style={{
                      backgroundColor: active ? 'var(--ok-soft)' : 'var(--bg-muted)',
                      color: active ? 'var(--ok-soft-fg)' : 'var(--text-secondary)',
                    }}
                    className="rounded-[var(--r-xs)] px-2 py-0.5 font-mono text-[11.5px] font-medium transition-colors cursor-pointer"
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setEntryFilter(null);
                setEgressOrTargetFilter(null);
              }}
              className="ml-auto inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--accent-soft-fg)] hover:underline cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
              重置筛选
            </button>
          )}
        </div>
      )}

      {/* Active View */}
      {viewMode === 'canvas' ? (
        model.nodes.length === 0 ? (
          <div className="rd-surface px-6 py-10 text-center space-y-3">
            <p className="text-[13.5px] font-medium text-[var(--text-primary)]">
              当前筛选条件下暂无已启用的拓扑链路
            </p>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              已暂停的规则不会出现在实时延迟画布中；可清除筛选或切换到「审计列表」查看全部配置。
            </p>
            <div className="flex items-center justify-center gap-2">
              {hasFilters && (
                <button
                  type="button"
                  className="rd-btn-secondary"
                  onClick={() => {
                    setEntryFilter(null);
                    setEgressOrTargetFilter(null);
                  }}
                >
                  清除筛选
                </button>
              )}
              <button
                type="button"
                className="rd-btn-secondary"
                onClick={() => setViewMode('list')}
              >
                切换到审计列表
              </button>
            </div>
          </div>
        ) : (
          <TopologyCanvas
            model={model}
            filterSignature={filterSignature}
            selection={selection}
            onSelect={setSelection}
            onEditRule={onEditRule}
          />
        )
      ) : (
        <TopologyAuditList
          nodes={nodes}
          rules={filteredRulesForList}
          allRules={rules}
          hopLatencies={hopLatencies}
          onEditRule={onEditRule}
        />
      )}

      <TopologyInspectorDrawer
        selection={selection}
        model={model}
        onSelect={setSelection}
        onEditRule={onEditRule}
        onEditNode={onEditNode}
      />
    </div>
  );
}
