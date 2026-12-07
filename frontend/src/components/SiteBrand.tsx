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

export function SiteBrand({
  siteTitle,
  logoDataUrl,
  size = 'sm',
}: {
  siteTitle: string;
  logoDataUrl?: string;
  size?: 'sm' | 'md';
}) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [logoDataUrl]);

  const title = siteTitle.trim() || 'ConduitDeck';
  const boxSize = size === 'md' ? 'h-7 w-7' : 'h-6 w-6';
  const textSize = size === 'md' ? 'text-[16px]' : 'text-[14px]';
  const cleanLogo = (logoDataUrl || '').trim();

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {cleanLogo && !imgFailed ? (
        <img
          src={cleanLogo}
          alt={title}
          onError={() => setImgFailed(true)}
          className={`${boxSize} shrink-0 rounded-[3px] object-contain border border-[var(--border)] bg-[var(--bg-surface-solid)]`}
        />
      ) : (
        <div
          aria-hidden="true"
          style={{
            backgroundColor: 'var(--accent)',
            color: 'var(--accent-fg)',
          }}
          className={`${boxSize} shrink-0 rounded-[3px] flex items-center justify-center font-mono ${
            size === 'md' ? 'text-[12px]' : 'text-[11px]'
          } font-bold tracking-tight leading-none select-none`}
        >
          {brandMonogram(title)}
        </div>
      )}
      <span
        className={`truncate font-semibold tracking-tight text-[var(--text-primary)] ${textSize}`}
      >
        {title}
      </span>
    </div>
  );
}
