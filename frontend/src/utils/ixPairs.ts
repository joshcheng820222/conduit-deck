import type { ForwardRule, IxNodePair, NodeView } from '../api/types';
import { getEntryHops, getExitHops } from './ruleHops';

export function getPairedIxNodeIds(node: Pick<NodeView, 'paired_ix_node_ids'> | undefined): number[] {
  return node?.paired_ix_node_ids ?? [];
}

/**
 * Returns the set of exit node IDs paired with a single entry node.
 */
export function getPairedExitIdsForEntry(
  nodeMap: Map<number, NodeView>,
  entryNodeId: number,
): Set<number> {
  const entry = nodeMap.get(entryNodeId);
  if (!entry || entry.role !== 'entry') return new Set();
  const out = new Set<number>();
  for (const exitId of entry.paired_ix_node_ids ?? []) {
    const exitNode = nodeMap.get(exitId);
    if (exitNode && exitNode.role === 'exit') {
      out.add(exitId);
    }
  }
  return out;
}

/**
 * Returns the set of entry node IDs paired with a single IX exit node.
 */
export function getPairedEntryIdsForExit(
  nodeMap: Map<number, NodeView>,
  exitNodeId: number,
): Set<number> {
  const exitNode = nodeMap.get(exitNodeId);
  if (!exitNode || exitNode.role !== 'exit') return new Set();
  const out = new Set<number>();
  for (const entryId of exitNode.paired_ix_node_ids ?? []) {
    const entry = nodeMap.get(entryId);
    if (entry && entry.role === 'entry') {
      out.add(entryId);
    }
  }
  return out;
}

/**
 * Strict mode: given one or more active entry node IDs for an `ix_chain` rule,
 * returns the intersection of paired IX exit node IDs across all selected `entry` nodes.
 *
 * - If no entry nodes are selected, returns an empty Set.
 * - If any selected `entry` node has no paired IX exits, the intersection is empty.
 * - Non-`entry` nodes (e.g. legacy edited rules using another role as entry) are ignored
 *   when computing the entry-side constraint unless there are no `entry` nodes at all.
 */
export function getCommonPairedExitIds(
  nodeMap: Map<number, NodeView>,
  entryNodeIds: number[],
): Set<number> {
  const uniqueEntries = Array.from(
    new Set(
      entryNodeIds.filter((id) => {
        const n = nodeMap.get(id);
        return Boolean(n && n.role === 'entry');
      }),
    ),
  );
  if (uniqueEntries.length === 0) {
    return new Set();
  }

  let common: Set<number> | null = null;
  for (const entryId of uniqueEntries) {
    const allowed = getPairedExitIdsForEntry(nodeMap, entryId);
    if (common === null) {
      common = new Set(allowed);
    } else {
      for (const candidate of Array.from(common)) {
        if (!allowed.has(candidate)) {
          common.delete(candidate);
        }
      }
    }
    if (common.size === 0) break;
  }

  return common ?? new Set();
}

export function isIxPairAllowed(
  nodeMap: Map<number, NodeView>,
  entryNodeId: number,
  exitNodeId: number,
): boolean {
  return getPairedExitIdsForEntry(nodeMap, entryNodeId).has(exitNodeId);
}

export function buildIxPairsFromNodes(nodes: NodeView[]): IxNodePair[] {
  const exitIds = new Set(nodes.filter((n) => n.role === 'exit').map((n) => n.id));
  const seen = new Set<string>();
  const pairs: IxNodePair[] = [];
  for (const n of nodes) {
    if (n.role !== 'entry') continue;
    for (const exitId of n.paired_ix_node_ids ?? []) {
      if (!exitIds.has(exitId)) continue;
      const key = `${n.id}:${exitId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ entry_node_id: n.id, exit_node_id: exitId });
    }
  }
  pairs.sort((a, b) =>
    a.entry_node_id !== b.entry_node_id
      ? a.entry_node_id - b.entry_node_id
      : a.exit_node_id - b.exit_node_id,
  );
  return pairs;
}

export function countTotalIxPairs(nodes: NodeView[]): number {
  return buildIxPairsFromNodes(nodes).length;
}

/**
 * Extracts all valid (entry[role=entry], exit[role=exit]) pairs referenced by existing `ix_chain` rules.
 */
export function extractIxPairsFromRules(
  nodes: NodeView[],
  rules: ForwardRule[],
): IxNodePair[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const pairs: IxNodePair[] = [];

  for (const rule of rules) {
    if (rule.mode !== 'ix_chain') continue;
    const entryIds = getEntryHops(rule)
      .map((h) => h.node_id)
      .filter((id) => nodeMap.get(id)?.role === 'entry');
    const exitIds = getExitHops(rule)
      .map((h) => h.node_id)
      .filter((id) => nodeMap.get(id)?.role === 'exit');

    for (const entryId of entryIds) {
      for (const exitId of exitIds) {
        const key = `${entryId}:${exitId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push({ entry_node_id: entryId, exit_node_id: exitId });
      }
    }
  }

  pairs.sort((a, b) =>
    a.entry_node_id !== b.entry_node_id
      ? a.entry_node_id - b.entry_node_id
      : a.exit_node_id - b.exit_node_id,
  );
  return pairs;
}
