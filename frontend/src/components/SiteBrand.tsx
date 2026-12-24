import { useEffect, useState } from 'react';

function brandMonogram(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return 'CD';
  const uppers = trimmed.match(/[A-Z]/g);
  if (uppers && uppers.length >= 2) {
    return uppers.slice(0, 2).join('');
  }
  const firstChar = Array.from(trimmed)[0] ?? 'C';
  if (/[^\u0000-\u00ff]/.test(firstChar)) {
    return firstChar;
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

/**
 * Brand plate: a machined badge (logo or engraved monogram) with a power LED,
 * paired with the site title and an optional mono model line.
 */
export function SiteBrand({
  siteTitle,
  logoDataUrl,
  size = 'sm',
  subtitle,
}: {
  siteTitle: string;
  logoDataUrl?: string;
  size?: 'sm' | 'md' | 'lg';
  subtitle?: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [logoDataUrl]);

  const title = siteTitle.trim() || 'ConduitDeck';
  const cleanLogo = (logoDataUrl || '').trim();

  const plate = size === 'lg' ? 44 : size === 'md' ? 34 : 30;
  const monoSize = size === 'lg' ? 15 : size === 'md' ? 12.5 : 11.5;
  const titleSize = size === 'lg' ? 'text-[20px]' : size === 'md' ? 'text-[15.5px]' : 'text-[14px]';

  return (
    <div className="flex min-w-0 items-center gap-3">
      <div
        className="relative shrink-0"
        style={{ width: plate, height: plate }}
      >
        <div
          aria-hidden={cleanLogo && !imgFailed ? undefined : true}
          className="absolute inset-0 overflow-hidden rounded-[var(--r-md)]"
          style={{
            background: 'var(--key-bg)',
            boxShadow: 'var(--key-edge)',
          }}
        >
          {cleanLogo && !imgFailed ? (
            <img
              src={cleanLogo}
              alt={title}
              onError={() => setImgFailed(true)}
              className="h-full w-full object-contain p-[3px]"
            />
          ) : (
            <span
              className="flex h-full w-full select-none items-center justify-center font-mono font-semibold leading-none tracking-[-0.04em]"
              style={{
                fontSize: monoSize,
                color: 'var(--key-fg)',
                textShadow: '0 1px 0 color-mix(in srgb, var(--key-fg) 10%, transparent)',
              }}
            >
              {brandMonogram(title)}
            </span>
          )}
          {/* machined top glint */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-1 top-0 h-px"
            style={{
              background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.7), transparent)',
              opacity: 0.6,
            }}
          />
        </div>
        {/* power LED */}
        <span
          aria-hidden="true"
          className="rd-led is-ok absolute -bottom-[2px] -right-[2px]"
          style={{
            width: 7,
            height: 7,
            outline: '2px solid var(--bg-surface-solid)',
          }}
        />
      </div>
      <div className="min-w-0 leading-tight">
        <div
          className={`truncate font-semibold tracking-[-0.022em] text-[var(--text-primary)] ${titleSize}`}
        >
          {title}
        </div>
        {subtitle && (
          <div className="mt-[3px] truncate font-mono text-[9.5px] font-medium uppercase tracking-[0.16em] text-[var(--text-muted)]">
            {subtitle}
          </div>
        )}
      </div>
    </div>
  );
}
