import { getCountryMeta, countryCodeToFlag, normalizeCountryCode } from '../utils/country';

/**
 * Exact 12-ray Sun geometry on the 900x600 canvas (center 225,150),
 * ensuring authentic Taiwan flag rendering on Mainland China OS/browsers
 * where Unicode TW emoji is masked out.
 */
function buildTwelveRayStarPoints(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
): string {
  const pts: string[] = [];
  for (let i = 0; i < 24; i += 1) {
    const angle = (-Math.PI / 2) + (i * Math.PI) / 12;
    const r = i % 2 === 0 ? outerR : innerR;
    const x = +(cx + Math.cos(angle) * r).toFixed(2);
    const y = +(cy + Math.sin(angle) * r).toFixed(2);
    pts.push(`${x},${y}`);
  }
  return pts.join(' ');
}

const TW_SUN_POINTS = buildTwelveRayStarPoints(225, 150, 112.5, 56.25);

export function TaiwanFlagSvg({ className = '' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 900 600"
      role="img"
      aria-label="台湾"
      className={`inline-block h-[0.95em] w-[1.42em] shrink-0 rounded-[var(--r-xs)] align-[-0.12em] ring-1 ring-black/10 ${className}`}
    >
      <rect width="900" height="600" fill="#FE0000" />
      <rect width="450" height="300" fill="#000095" />
      <polygon points={TW_SUN_POINTS} fill="#FFFFFF" />
      <circle cx="225" cy="150" r="65.625" fill="#000095" />
      <circle cx="225" cy="150" r="56.25" fill="#FFFFFF" />
    </svg>
  );
}

export function CountryFlag({
  code,
  flag,
  className = '',
}: {
  code?: string | null;
  flag?: string | null;
  className?: string;
}) {
  const normalized = normalizeCountryCode(code);
  const isTw = normalized === 'TW' || (flag ?? '').trim() === '🇹🇼';
  if (isTw) {
    return <TaiwanFlagSvg className={className} />;
  }
  const text = (flag ?? '').trim() || getCountryMeta(normalized)?.flag || countryCodeToFlag(normalized);
  if (!text) return null;
  return <span className={className}>{text}</span>;
}

export function CountryLabel({
  code,
  suffix = '',
  className = '',
}: {
  code?: string | null;
  suffix?: string;
  className?: string;
}) {
  const meta = getCountryMeta(code);
  if (!meta) return null;
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      <CountryFlag code={meta.code} flag={meta.flag} />
      <span>
        {meta.name}
        {suffix}
      </span>
    </span>
  );
}
