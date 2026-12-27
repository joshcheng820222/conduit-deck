export const FALLBACK_UPSTREAM_AGENT_VERSION = '1.10.1';

export function normalizeAgentVersion(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^[vV]/, '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveUpstreamAgentVersion(raw?: string | null): string {
  return normalizeAgentVersion(raw) ?? FALLBACK_UPSTREAM_AGENT_VERSION;
}

export function isAgentVersionOutdated(
  current?: string | null,
  upstream?: string | null,
): boolean {
  const cur = normalizeAgentVersion(current);
  const target = resolveUpstreamAgentVersion(upstream);
  if (!cur) return true;
  return cur !== target;
}
