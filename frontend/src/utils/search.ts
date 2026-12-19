import type { ForwardRule, NodeView } from '../api/types';
import { getCountryMeta, resolveNodeCountry } from './country';
import { protocolLabel, roleLabel, ruleGroupLabel } from './format';
import { LANDING_PROTOCOL_META } from './landingShare';
import { getRuleStages, resolveStageHopHost } from './ruleHops';

/**
 * Splits a search input into lowercased non-empty whitespace-separated tokens.
 */
export function tokenizeSearchQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Returns true if every query token matches the lowercased haystack.
 */
export function matchesSearchTokens(haystack: string, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const lower = haystack.toLowerCase();
  return tokens.every((tok) => lower.includes(tok));
}

/**
 * Builds a comprehensive searchable text representation for a node.
 */
export function buildNodeSearchText(node: NodeView): string {
  const countryCode = resolveNodeCountry(node);
  const countryMeta = countryCode ? getCountryMeta(countryCode) : null;
  const ipStackAliases =
    node.ip_stack === 'dual'
      ? 'dual 双栈 ipv4 ipv6'
      : node.ip_stack === 'ipv6'
        ? 'ipv6'
        : 'ipv4';
  const interfacesText = (node.interfaces ?? [])
    .map((iface) => `${iface.name} ${iface.ipv4}`)
    .join(' ');
  const landingText = (node.landing_protocols ?? [])
    .filter((lp) => lp.installed)
    .map((lp) => {
      const meta = LANDING_PROTOCOL_META[lp.protocol];
      return `${lp.protocol} ${meta?.shortLabel ?? ''} ${meta?.label ?? ''} ${lp.port} ${lp.detail ?? ''}`;
    })
    .join(' ');

  return [
    String(node.id),
    `#${node.id}`,
    node.name,
    node.public_ip,
    node.private_ip,
    node.region,
    countryCode,
    countryMeta?.name ?? '',
    node.line_tag,
    node.remark,
    node.port_range,
    node.role,
    roleLabel(node.role),
    ipStackAliases,
    node.node_version ? `v${node.node_version}` : '',
    node.online ? '在线 online' : '离线 offline',
    node.is_po_intranet ? 'po 内网' : '',
    interfacesText,
    landingText,
  ]
    .filter(Boolean)
    .join(' ');
}

export function nodeMatchesQuery(node: NodeView, query: string): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  return matchesSearchTokens(buildNodeSearchText(node), tokens);
}

/**
 * Builds a comprehensive searchable text representation for a forwarding rule.
 */
export function buildRuleSearchText(
  rule: ForwardRule,
  nodeMap: Map<number, NodeView>,
  destCountryCode?: string,
): string {
  const group = rule.rule_group || 'other';
  const countryMeta = destCountryCode ? getCountryMeta(destCountryCode) : null;

  const stageText = getRuleStages(rule)
    .flatMap((st) =>
      st.nodes.map((ep) => {
        const n = nodeMap.get(ep.node_id);
        const host = resolveStageHopHost(st.kind, n);
        return [
          n?.name ?? '',
          n?.public_ip ?? '',
          n?.private_ip ?? '',
          n?.region ?? '',
          n?.line_tag ?? '',
          host,
          ep.port ? String(ep.port) : '',
          ep.outbound_ip ?? '',
        ]
          .filter(Boolean)
          .join(' ');
      }),
    )
    .join(' ');

  const targetText = rule.targets
    .map((t) => {
      const ln = t.landing_node_id ? nodeMap.get(t.landing_node_id) : undefined;
      const lpMeta = t.landing_protocol
        ? LANDING_PROTOCOL_META[t.landing_protocol]
        : null;
      return [
        `${t.host}:${t.port}`,
        t.host,
        String(t.port),
        ln?.name ?? '',
        ln?.region ?? '',
        ln?.public_ip ?? '',
        t.landing_protocol ?? '',
        lpMeta?.shortLabel ?? '',
        lpMeta?.label ?? '',
      ]
        .filter(Boolean)
        .join(' ');
    })
    .join(' ');

  return [
    String(rule.id),
    `#${rule.id}`,
    rule.name,
    rule.remark,
    group,
    ruleGroupLabel(group),
    rule.mode,
    rule.mode === 'ix_chain' ? 'ix 专线' : '直连 单跳',
    rule.protocol,
    protocolLabel(rule.protocol),
    destCountryCode ?? '',
    countryMeta?.name ?? '',
    stageText,
    targetText,
  ]
    .filter(Boolean)
    .join(' ');
}

export function ruleMatchesQuery(
  rule: ForwardRule,
  nodeMap: Map<number, NodeView>,
  query: string,
  destCountryCode?: string,
): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  return matchesSearchTokens(buildRuleSearchText(rule, nodeMap, destCountryCode), tokens);
}
