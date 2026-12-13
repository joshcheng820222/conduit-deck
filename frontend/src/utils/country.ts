import type { ForwardRule, NodeRole, NodeView } from '../api/types';

export interface CountryPreset {
  code: string;
  name: string;
  flag: string;
  primary?: boolean;
}

export const PRIMARY_COUNTRY_PRESETS: CountryPreset[] = [
  { code: 'CN', name: '中国', flag: '🇨🇳', primary: true },
  { code: 'HK', name: '香港', flag: '🇭🇰', primary: true },
  { code: 'JP', name: '日本', flag: '🇯🇵', primary: true },
  { code: 'SG', name: '新加坡', flag: '🇸🇬', primary: true },
  { code: 'US', name: '美国', flag: '🇺🇸', primary: true },
  { code: 'DE', name: '德国', flag: '🇩🇪', primary: true },
];

export const EXTENDED_COUNTRY_PRESETS: CountryPreset[] = [
  { code: 'TW', name: '台湾', flag: '🇹🇼' },
  { code: 'KR', name: '韩国', flag: '🇰🇷' },
  { code: 'GB', name: '英国', flag: '🇬🇧' },
  { code: 'FR', name: '法国', flag: '🇫🇷' },
  { code: 'NL', name: '荷兰', flag: '🇳🇱' },
  { code: 'CA', name: '加拿大', flag: '🇨🇦' },
  { code: 'AU', name: '澳大利亚', flag: '🇦🇺' },
  { code: 'RU', name: '俄罗斯', flag: '🇷🇺' },
  { code: 'MY', name: '马来西亚', flag: '🇲🇾' },
  { code: 'TH', name: '泰国', flag: '🇹🇭' },
  { code: 'VN', name: '越南', flag: '🇻🇳' },
  { code: 'PH', name: '菲律宾', flag: '🇵🇭' },
  { code: 'ID', name: '印度尼西亚', flag: '🇮🇩' },
  { code: 'IN', name: '印度', flag: '🇮🇳' },
  { code: 'TR', name: '土耳其', flag: '🇹🇷' },
  { code: 'IT', name: '意大利', flag: '🇮🇹' },
  { code: 'ES', name: '西班牙', flag: '🇪🇸' },
  { code: 'CH', name: '瑞士', flag: '🇨🇭' },
  { code: 'SE', name: '瑞典', flag: '🇸🇪' },
  { code: 'PL', name: '波兰', flag: '🇵🇱' },
  { code: 'FI', name: '芬兰', flag: '🇫🇮' },
  { code: 'AE', name: '阿联酋', flag: '🇦🇪' },
  { code: 'BR', name: '巴西', flag: '🇧🇷' },
  { code: 'ZA', name: '南非', flag: '🇿🇦' },
];

export const ALL_COUNTRY_PRESETS: CountryPreset[] = [
  ...PRIMARY_COUNTRY_PRESETS,
  ...EXTENDED_COUNTRY_PRESETS,
];

const COUNTRY_BY_CODE = new Map<string, CountryPreset>(
  ALL_COUNTRY_PRESETS.map((item) => [item.code, item]),
);

const FLAG_TO_CODE = new Map<string, string>(
  ALL_COUNTRY_PRESETS.map((item) => [item.flag, item.code]),
);

const TEXT_HINTS: Array<[string, string[]]> = [
  ['CN', ['中国', '大陆', '内地', 'china', 'mainland', 'sz', 'gz', 'sh', 'bj', 'shenzhen', 'guangzhou', 'shanghai', 'beijing', 'cn-']],
  ['HK', ['香港', 'hong kong', 'hongkong', 'hkg', 'hk-', 'hk_']],
  ['JP', ['日本', '东京', '大阪', 'japan', 'tokyo', 'osaka', 'tyo', 'nrt', 'kix', 'jp-', 'jp_']],
  ['SG', ['新加坡', '狮城', 'singapore', 'sin', 'sgp', 'sg-', 'sg_']],
  ['US', ['美国', '洛杉矶', '圣何塞', '西雅图', '纽约', '达拉斯', 'united states', 'usa', 'los angeles', 'san jose', 'seattle', 'lax', 'sjc', 'sea', 'us-', 'us_']],
  ['DE', ['德国', '法兰克福', 'germany', 'frankfurt', 'fra', 'de-', 'de_']],
  ['TW', ['台湾', '台北', 'taiwan', 'taipei', 'tpe', 'tw-', 'tw_']],
  ['KR', ['韩国', '首尔', 'korea', 'seoul', 'icn', 'kr-', 'kr_']],
  ['GB', ['英国', '伦敦', 'united kingdom', 'britain', 'london', 'lhr', 'uk', 'gb']],
  ['FR', ['法国', '巴黎', 'france', 'paris', 'cdg']],
  ['NL', ['荷兰', '阿姆斯特丹', 'netherlands', 'amsterdam', 'ams']],
  ['CA', ['加拿大', '多伦多', '温哥华', 'canada', 'toronto', 'vancouver', 'yyz', 'yvr']],
  ['AU', ['澳大利亚', '悉尼', '墨尔本', 'australia', 'sydney', 'melbourne', 'syd']],
  ['RU', ['俄罗斯', '莫斯科', 'russia', 'moscow']],
  ['MY', ['马来西亚', '吉隆坡', 'malaysia', 'kuala lumpur', 'kul']],
  ['TH', ['泰国', '曼谷', 'thailand', 'bangkok', 'bkk']],
  ['VN', ['越南', '胡志明', '河内', 'vietnam']],
  ['PH', ['菲律宾', '马尼拉', 'philippines', 'manila']],
  ['ID', ['印尼', '印度尼西亚', '雅加达', 'indonesia', 'jakarta']],
  ['IN', ['印度', '孟买', 'india', 'mumbai']],
  ['TR', ['土耳其', '伊斯坦布尔', 'turkey', 'istanbul']],
  ['IT', ['意大利', '米兰', 'italy', 'milan']],
  ['ES', ['西班牙', '马德里', 'spain', 'madrid']],
  ['CH', ['瑞士', '苏黎世', 'switzerland', 'zurich']],
  ['SE', ['瑞典', '斯德哥尔摩', 'sweden', 'stockholm']],
  ['PL', ['波兰', '华沙', 'poland', 'warsaw']],
  ['FI', ['芬兰', '赫尔辛基', 'finland', 'helsinki']],
  ['AE', ['阿联酋', '迪拜', 'dubai', 'uae']],
  ['BR', ['巴西', '圣保罗', 'brazil']],
  ['ZA', ['南非', '约翰内斯堡', 'south africa']],
];

export function countryCodeToFlag(code?: string | null): string {
  const c = (code ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return '';
  const preset = COUNTRY_BY_CODE.get(c);
  if (preset) return preset.flag;
  return String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 65, 0x1f1e6 + c.charCodeAt(1) - 65);
}

export function normalizeCountryCode(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const fromFlag = FLAG_TO_CODE.get(trimmed);
  if (fromFlag) return fromFlag;

  const upper = trimmed.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) {
    return upper === 'UK' ? 'GB' : upper;
  }

  return inferCountryFromText(trimmed);
}

export function inferCountryFromText(raw?: string | null): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  for (const [flag, code] of FLAG_TO_CODE.entries()) {
    if (s.includes(flag)) return code;
  }
  const lower = s.toLowerCase();
  for (const [code, hints] of TEXT_HINTS) {
    if (hints.some((h) => lower.includes(h))) {
      return code;
    }
  }
  for (const token of s.split(/[^A-Za-z]+/)) {
    const up = token.toUpperCase();
    if (up.length === 2 && COUNTRY_BY_CODE.has(up)) {
      return up;
    }
  }
  return '';
}

export function getCountryMeta(code?: string | null): CountryPreset | null {
  const normalized = normalizeCountryCode(code);
  if (!normalized) return null;
  return (
    COUNTRY_BY_CODE.get(normalized) ?? {
      code: normalized,
      name: normalized,
      flag: countryCodeToFlag(normalized),
    }
  );
}

/**
 * Plain-text flag for OS-rendered strings (like native <select><option> and title tooltips),
 * where Mainland China Apple/Windows/Android devices strip or mask TW. Falls back to WS cleanly.
 */
export function countryTextFlag(codeOrFlag?: string | null): string {
  const raw = (codeOrFlag ?? '').trim();
  if (!raw) return '';
  if (raw === '🇹🇼' || normalizeCountryCode(raw) === 'TW') {
    return '🇼🇸';
  }
  const meta = getCountryMeta(raw);
  return meta?.flag ?? countryCodeToFlag(raw);
}

export function formatCountryBadge(code?: string | null, fallback = ''): string {
  const meta = getCountryMeta(code);
  if (!meta) return fallback;
  return `${countryTextFlag(meta.code)} ${meta.name}`;
}

export function defaultCountryForRole(role: NodeRole): string {
  return role === 'entry' ? 'CN' : '';
}

export function resolveNodeCountry(
  node?: Pick<NodeView, 'role' | 'country' | 'region' | 'name'> | null,
): string {
  if (!node) return '';
  const explicit = normalizeCountryCode(node.country);
  if (explicit) return explicit;
  const inferred = inferCountryFromText(`${node.region ?? ''} ${node.name ?? ''}`);
  if (inferred) return inferred;
  return node.role === 'entry' ? 'CN' : '';
}

export function getDedicatedLineCountryPresets(nodes: NodeView[]): CountryPreset[] {
  const baseCodes = ['HK', 'JP', 'SG', 'US', 'DE'];
  const extraCodes: string[] = [];
  const seen = new Set(baseCodes);
  for (const node of nodes) {
    if (node.role === 'entry') continue;
    const code = resolveNodeCountry(node);
    if (code && code !== 'CN' && !seen.has(code)) {
      seen.add(code);
      extraCodes.push(code);
    }
  }
  return [...baseCodes, ...extraCodes]
    .map((code) => getCountryMeta(code))
    .filter((item): item is CountryPreset => item !== null);
}

export function resolveRuleDestinationCountry(
  rule: ForwardRule,
  nodeMap: Map<number, NodeView>,
): string {
  for (const t of rule.targets) {
    if (t.enabled && t.landing_node_id) {
      const code = resolveNodeCountry(nodeMap.get(t.landing_node_id));
      if (code) return code;
    }
  }
  const stages = rule.egress_stages ?? [];
  for (let i = stages.length - 1; i >= 0; i -= 1) {
    const hop = stages[i].nodes.find((n) => n.enabled) ?? stages[i].nodes[0];
    if (hop) {
      const code = resolveNodeCountry(nodeMap.get(hop.node_id));
      if (code) return code;
    }
  }
  const exitHop =
    (rule.exit_hops ?? []).find((n) => n.enabled) ?? (rule.exit_hops ?? [])[0];
  if (exitHop) {
    const code = resolveNodeCountry(nodeMap.get(exitHop.node_id));
    if (code) return code;
  }
  if (rule.exit_node_id) {
    const code = resolveNodeCountry(nodeMap.get(rule.exit_node_id));
    if (code) return code;
  }
  const entryHop =
    (rule.entry_hops ?? []).find((n) => n.enabled) ?? (rule.entry_hops ?? [])[0];
  const entryId = entryHop?.node_id ?? rule.entry_node_id;
  return resolveNodeCountry(nodeMap.get(entryId));
}
