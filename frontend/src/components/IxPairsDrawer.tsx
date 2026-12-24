import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  CheckSquare,
  Download,
  Link2,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { ForwardRule, IxNodePair, NodeView } from '../api/types';
import { CountryFlag } from './CountryFlag';
import { Badge, Drawer } from './ui';
import { resolveNodeCountry } from '../utils/country';
import { buildIxPairsFromNodes, extractIxPairsFromRules } from '../utils/ixPairs';

type PairViewMode = 'by_entry' | 'by_exit';

interface IxPairsDrawerProps {
  open: boolean;
  nodes: NodeView[];
  rules: ForwardRule[];
  focusNodeId?: number | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

function pairKey(entryId: number, exitId: number): string {
  return `${entryId}:${exitId}`;
}

function matchesKeyword(node: NodeView, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    node.name,
    node.public_ip,
    node.private_ip,
    node.region,
    node.country ?? '',
    node.line_tag,
    node.remark,
    String(node.id),
  ]
    .join(' ')
    .toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}

export function IxPairsDrawer({
  open,
  nodes,
  rules,
  focusNodeId = null,
  onClose,
  onSaved,
  onNotify,
}: IxPairsDrawerProps) {
  const entryNodes = useMemo(
    () =>
      nodes
        .filter((n) => n.role === 'entry')
        .sort((a, b) => a.id - b.id),
    [nodes],
  );
  const exitNodes = useMemo(
    () =>
      nodes
        .filter((n) => n.role === 'exit')
        .sort((a, b) => a.id - b.id),
    [nodes],
  );

  const [viewMode, setViewMode] = useState<PairViewMode>('by_entry');
  const [selectedId, setSelectedId] = useState<number>(0);
  const [draftSet, setDraftSet] = useState<Set<string>>(() => new Set());
  const [initialSet, setInitialSet] = useState<Set<string>>(() => new Set());
  const [leftQuery, setLeftQuery] = useState('');
  const [rightQuery, setRightQuery] = useState('');
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const basePairs = buildIxPairsFromNodes(nodes);
    const init = new Set(basePairs.map((p) => pairKey(p.entry_node_id, p.exit_node_id)));
    setInitialSet(init);
    setDraftSet(new Set(init));
    setLeftQuery('');
    setRightQuery('');
    setImportNotice(null);

    const focused = focusNodeId ? nodes.find((n) => n.id === focusNodeId) : null;
    if (focused?.role === 'exit') {
      setViewMode('by_exit');
      setSelectedId(focused.id);
    } else if (focused?.role === 'entry') {
      setViewMode('by_entry');
      setSelectedId(focused.id);
    } else {
      setViewMode('by_entry');
      setSelectedId(entryNodes[0]?.id ?? exitNodes[0]?.id ?? 0);
    }
    // Intentionally initialize only when opening or focus target changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, focusNodeId]);

  const primaryList = viewMode === 'by_entry' ? entryNodes : exitNodes;
  const secondaryList = viewMode === 'by_entry' ? exitNodes : entryNodes;

  useEffect(() => {
    if (!open) return;
    if (!primaryList.some((n) => n.id === selectedId)) {
      setSelectedId(primaryList[0]?.id ?? 0);
    }
  }, [open, primaryList, selectedId]);

  const filteredPrimary = useMemo(
    () => primaryList.filter((n) => matchesKeyword(n, leftQuery)),
    [primaryList, leftQuery],
  );
  const filteredSecondary = useMemo(
    () => secondaryList.filter((n) => matchesKeyword(n, rightQuery)),
    [secondaryList, rightQuery],
  );

  const selectedNode = useMemo(
    () => primaryList.find((n) => n.id === selectedId) ?? null,
    [primaryList, selectedId],
  );

  const countForPrimary = (primaryId: number): number => {
    let count = 0;
    for (const sec of secondaryList) {
      const key =
        viewMode === 'by_entry'
          ? pairKey(primaryId, sec.id)
          : pairKey(sec.id, primaryId);
      if (draftSet.has(key)) count++;
    }
    return count;
  };

  const isPaired = (primaryId: number, secondaryId: number): boolean => {
    const key =
      viewMode === 'by_entry'
        ? pairKey(primaryId, secondaryId)
        : pairKey(secondaryId, primaryId);
    return draftSet.has(key);
  };

  const togglePair = (primaryId: number, secondaryId: number) => {
    const key =
      viewMode === 'by_entry'
        ? pairKey(primaryId, secondaryId)
        : pairKey(secondaryId, primaryId);
    setDraftSet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const selectAllFiltered = () => {
    if (!selectedNode) return;
    setDraftSet((prev) => {
      const next = new Set(prev);
      for (const sec of filteredSecondary) {
        const key =
          viewMode === 'by_entry'
            ? pairKey(selectedNode.id, sec.id)
            : pairKey(sec.id, selectedNode.id);
        next.add(key);
      }
      return next;
    });
  };

  const clearSelectedNodePairs = () => {
    if (!selectedNode) return;
    setDraftSet((prev) => {
      const next = new Set(prev);
      for (const sec of secondaryList) {
        const key =
          viewMode === 'by_entry'
            ? pairKey(selectedNode.id, sec.id)
            : pairKey(sec.id, selectedNode.id);
        next.delete(key);
      }
      return next;
    });
  };

  const ruleExtractedPairs = useMemo(
    () => extractIxPairsFromRules(nodes, rules),
    [nodes, rules],
  );

  const handleImportFromRules = () => {
    if (ruleExtractedPairs.length === 0) {
      setImportNotice('当前没有可从现有 IX 专线规则中提取的合法配对。');
      return;
    }
    let added = 0;
    setDraftSet((prev) => {
      const next = new Set(prev);
      for (const p of ruleExtractedPairs) {
        const k = pairKey(p.entry_node_id, p.exit_node_id);
        if (!next.has(k)) {
          next.add(k);
          added++;
        }
      }
      return next;
    });
    if (added > 0) {
      setImportNotice(
        `已从现有 IX 规则导入 ${ruleExtractedPairs.length} 组关系（本次新增 ${added} 组），核对后点击「保存配对」生效。`,
      );
    } else {
      setImportNotice(
        `现有 IX 规则中的 ${ruleExtractedPairs.length} 组关系已全部包含在当前草稿中。`,
      );
    }
  };

  const handleClearAll = () => {
    setDraftSet(new Set());
    setImportNotice('已清空草稿中的全部配对，点击「保存配对」生效或关闭放弃修改。');
  };

  const diffStats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const k of draftSet) {
      if (!initialSet.has(k)) added++;
    }
    for (const k of initialSet) {
      if (!draftSet.has(k)) removed++;
    }
    return { added, removed, dirty: added > 0 || removed > 0 };
  }, [draftSet, initialSet]);

  const unpairedEntryCount = useMemo(() => {
    let count = 0;
    for (const e of entryNodes) {
      const hasAny = exitNodes.some((x) => draftSet.has(pairKey(e.id, x.id)));
      if (!hasAny) count++;
    }
    return count;
  }, [entryNodes, exitNodes, draftSet]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const pairs: IxNodePair[] = [];
      for (const k of draftSet) {
        const [eStr, xStr] = k.split(':');
        const entry_node_id = Number(eStr);
        const exit_node_id = Number(xStr);
        if (entry_node_id > 0 && exit_node_id > 0) {
          pairs.push({ entry_node_id, exit_node_id });
        }
      }
      pairs.sort((a, b) =>
        a.entry_node_id !== b.entry_node_id
          ? a.entry_node_id - b.entry_node_id
          : a.exit_node_id - b.exit_node_id,
      );
      await api.updateIxPairs(pairs);
      await onSaved();
      onNotify('ok', `已保存 ${pairs.length} 组前置入口 ↔ IX 出口配对`);
      onClose();
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '保存 IX 配对失败');
    } finally {
      setSaving(false);
    }
  };

  const switchViewMode = (nextMode: PairViewMode) => {
    if (nextMode === viewMode) return;
    setViewMode(nextMode);
    setLeftQuery('');
    setRightQuery('');
    const nextList = nextMode === 'by_entry' ? entryNodes : exitNodes;
    setSelectedId(nextList[0]?.id ?? 0);
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="IX 前置入口 ↔ 出口配对管理"
      subtitle="严格模式：新建 IX 专线规则时，IX 出口下拉框仅显示已与所选前置入口配对联通的节点，杜绝误选不通出口。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 w-full">
          <div className="text-[12px] text-[var(--text-muted)] font-mono tabular">
            共 {draftSet.size} 组配对
            {diffStats.dirty && (
              <span className="ml-2 text-[var(--accent-text)]">
                （+{diffStats.added} / -{diffStats.removed} 未保存）
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="rd-btn-secondary" onClick={onClose} disabled={saving}>
              取消
            </button>
            <button
              type="button"
              className="rd-btn-primary"
              onClick={handleSave}
              disabled={saving}
            >
              <Check className="h-3.5 w-3.5" strokeWidth={2} />
              {saving ? '保存中…' : '保存配对'}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Toolbar: Perspective toggle + import/clear actions */}
        <div
          style={{
            borderColor: 'var(--border)',
            backgroundColor: 'var(--bg-muted)',
          }}
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--r-sm)] border px-3 py-2.5"
        >
          <div
            style={{
              borderColor: 'var(--border)',
              backgroundColor: 'var(--bg-surface-solid)',
            }}
            className="inline-flex rounded-[var(--r-sm)] border p-0.5 text-[12px]"
          >
            <button
              type="button"
              onClick={() => switchViewMode('by_entry')}
              style={{
                backgroundColor: viewMode === 'by_entry' ? 'var(--bg-muted)' : 'transparent',
                color:
                  viewMode === 'by_entry' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] px-2.5 py-1 font-medium cursor-pointer"
            >
              <Link2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              按前置入口 ({entryNodes.length})
            </button>
            <button
              type="button"
              onClick={() => switchViewMode('by_exit')}
              style={{
                backgroundColor: viewMode === 'by_exit' ? 'var(--bg-muted)' : 'transparent',
                color:
                  viewMode === 'by_exit' ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="inline-flex items-center gap-1.5 rounded-[var(--r-xs)] px-2.5 py-1 font-medium cursor-pointer"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              按 IX 出口 ({exitNodes.length})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="rd-btn-secondary !h-7 !px-2.5 !text-[12px]"
              onClick={handleImportFromRules}
              disabled={ruleExtractedPairs.length === 0}
              title={
                ruleExtractedPairs.length === 0
                  ? '当前没有可导入的现有 IX 专线规则'
                  : `从现有 IX 规则提取 ${ruleExtractedPairs.length} 组配对并合并到当前草稿`
              }
            >
              <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
              从现有规则导入 ({ruleExtractedPairs.length})
            </button>
            {draftSet.size > 0 && (
              <button
                type="button"
                className="rd-btn-secondary !h-7 !px-2.5 !text-[12px]"
                onClick={handleClearAll}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                清空全部
              </button>
            )}
          </div>
        </div>

        {importNotice && (
          <div
            style={{
              backgroundColor: 'var(--info-soft)',
              color: 'var(--info-soft-fg)',
              borderColor: 'var(--border)',
            }}
            className="flex items-start justify-between gap-2 rounded-[var(--r-sm)] border px-3 py-2 text-[12px]"
          >
            <span>{importNotice}</span>
            <button
              type="button"
              onClick={() => setImportNotice(null)}
              className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
              aria-label="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {unpairedEntryCount > 0 && entryNodes.length > 0 && exitNodes.length > 0 && (
          <div
            style={{
              backgroundColor: 'var(--warn-soft)',
              color: 'var(--warn-soft-fg)',
            }}
            className="flex items-start gap-2 rounded-[var(--r-sm)] px-3 py-2 text-[12px]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" strokeWidth={1.9} />
            <span>
              当前有 <strong>{unpairedEntryCount}</strong> 台前置入口尚未配对任何 IX 出口；严格模式下，未配对入口在新建 IX 规则时将无法选择 IX 出口。
            </span>
          </div>
        )}

        {entryNodes.length === 0 || exitNodes.length === 0 ? (
          <div
            style={{ borderColor: 'var(--border)' }}
            className="rounded-[var(--r-sm)] border border-dashed p-6 text-center text-[12.5px] text-[var(--text-muted)]"
          >
            {entryNodes.length === 0 && exitNodes.length === 0
              ? '还没有前置入口和 IX 出口节点，请先在节点管理中添加。'
              : entryNodes.length === 0
                ? '还没有「前置入口」节点，请先添加前置入口节点后再配置配对。'
                : '还没有「IX 出口」节点，请先添加 IX 出口节点后再配置配对。'}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-[220px_1fr] gap-3.5">
            {/* Left column: primary nodes */}
            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex flex-col rounded-[var(--r-sm)] border overflow-hidden"
            >
              <div
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--bg-muted)',
                }}
                className="border-b p-2"
              >
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    className="rd-input !h-7 !pl-7 !pr-2 !text-[12px]"
                    placeholder={viewMode === 'by_entry' ? '筛选前置入口…' : '筛选 IX 出口…'}
                    value={leftQuery}
                    onChange={(e) => setLeftQuery(e.target.value)}
                  />
                </div>
              </div>

              <div className="max-h-[420px] overflow-y-auto divide-y divide-[var(--border)]">
                {filteredPrimary.length === 0 ? (
                  <div className="p-4 text-center text-[12px] text-[var(--text-muted)]">
                    无匹配节点
                  </div>
                ) : (
                  filteredPrimary.map((node) => {
                    const active = node.id === selectedId;
                    const pairedCount = countForPrimary(node.id);
                    const country = resolveNodeCountry(node);
                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() => setSelectedId(node.id)}
                        style={{
                          backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                        }}
                        className="w-full px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-muted)] cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="min-w-0 flex items-center gap-1.5">
                            <span
                              className="h-1.5 w-1.5 shrink-0 rounded-full"
                              style={{
                                backgroundColor: node.online
                                  ? 'var(--ok)'
                                  : 'var(--border-strong)',
                              }}
                            />
                            {country && <CountryFlag code={country} className="text-[12px]" />}
                            <span
                              style={{
                                color: active
                                  ? 'var(--accent-soft-fg)'
                                  : 'var(--text-primary)',
                              }}
                              className="truncate text-[12.5px] font-medium"
                            >
                              {node.name}
                            </span>
                          </div>
                          <Badge tone={pairedCount > 0 ? 'accent' : 'warn'} className="!px-1.5 !text-[10.5px] font-mono">
                            {pairedCount}
                          </Badge>
                        </div>
                        <div className="mt-0.5 pl-3 truncate font-mono text-[11px] text-[var(--text-muted)]">
                          {node.private_ip || node.public_ip || `#${node.id}`}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right column: secondary checkboxes */}
            <div
              style={{ borderColor: 'var(--border)' }}
              className="flex flex-col rounded-[var(--r-sm)] border overflow-hidden"
            >
              {selectedNode ? (
                <>
                  <div
                    style={{
                      borderColor: 'var(--border)',
                      backgroundColor: 'var(--bg-muted)',
                    }}
                    className="space-y-2 border-b p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
                          {selectedNode.name}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {viewMode === 'by_entry'
                            ? `勾选该前置入口可联通的 IX 出口（已选 ${countForPrimary(selectedNode.id)} / ${exitNodes.length}）`
                            : `勾选允许连入该 IX 出口的前置入口（已选 ${countForPrimary(selectedNode.id)} / ${entryNodes.length}）`}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={selectAllFiltered}
                          className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <CheckSquare className="h-3 w-3" />
                          全选
                        </button>
                        <button
                          type="button"
                          onClick={clearSelectedNodePairs}
                          className="inline-flex items-center gap-1 rounded-[var(--r-xs)] border border-[var(--border)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Square className="h-3 w-3" />
                          清空
                        </button>
                      </div>
                    </div>
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)]" />
                      <input
                        className="rd-input !h-7 !pl-7 !pr-2 !text-[12px]"
                        placeholder={
                          viewMode === 'by_entry'
                            ? '按名称、IP、地区或线路筛选 IX 出口…'
                            : '按名称、IP、地区或线路筛选前置入口…'
                        }
                        value={rightQuery}
                        onChange={(e) => setRightQuery(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="max-h-[380px] overflow-y-auto p-2.5 grid grid-cols-1 gap-1.5">
                    {filteredSecondary.length === 0 ? (
                      <div className="py-6 text-center text-[12px] text-[var(--text-muted)]">
                        没有匹配的节点
                      </div>
                    ) : (
                      filteredSecondary.map((target) => {
                        const checked = isPaired(selectedNode.id, target.id);
                        const country = resolveNodeCountry(target);
                        const addr =
                          viewMode === 'by_entry'
                            ? target.private_ip || target.public_ip
                            : target.public_ip || target.private_ip;
                        return (
                          <label
                            key={target.id}
                            style={{
                              backgroundColor: checked
                                ? 'var(--accent-soft)'
                                : 'var(--bg-surface)',
                              borderColor: checked ? 'var(--accent)' : 'var(--border)',
                            }}
                            className="flex items-start gap-2.5 rounded-[var(--r-sm)] border px-2.5 py-2 transition-colors cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePair(selectedNode.id, target.id)}
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                                  style={{
                                    backgroundColor: target.online
                                      ? 'var(--ok)'
                                      : 'var(--border-strong)',
                                  }}
                                />
                                {country && <CountryFlag code={country} className="text-[12px]" />}
                                <span className="text-[12.5px] font-medium text-[var(--text-primary)] truncate">
                                  {target.name}
                                </span>
                                {target.region && (
                                  <Badge tone="neutral" className="!py-0 !text-[10.5px]">
                                    {target.region}
                                  </Badge>
                                )}
                                {target.line_tag && (
                                  <Badge tone="neutral" className="!py-0 !text-[10.5px]">
                                    {target.line_tag}
                                  </Badge>
                                )}
                              </div>
                              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)] truncate">
                                {addr || `节点 #${target.id}`}
                                {target.port_range ? ` · 端口 ${target.port_range}` : ''}
                              </div>
                            </div>
                          </label>
                        );
                      })
                    )}
                  </div>
                </>
              ) : (
                <div className="p-6 text-center text-[12px] text-[var(--text-muted)]">
                  请在左侧选择一个节点
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
