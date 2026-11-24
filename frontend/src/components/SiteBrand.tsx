import { useEffect, useState } from 'react';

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
          className={`${boxSize} shrink-0 rounded object-contain border border-[var(--border)] bg-[var(--bg-surface-solid)]`}
        />
      ) : (
        <div
          aria-hidden="true"
          style={{
            backgroundColor: 'var(--accent-soft)',
            borderColor: 'var(--accent)',
          }}
          className={`${boxSize} shrink-0 rounded border flex items-center justify-center`}
        >
          <span
            style={{ backgroundColor: 'var(--accent)' }}
            className="h-2 w-2 rounded-full"
          />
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
