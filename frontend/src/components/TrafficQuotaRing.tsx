import { formatQuotaPct, quotaTextToneColor, quotaToneColor } from '../utils/format';

interface TrafficQuotaRingProps {
  pct: number | null;
  unlimited?: boolean;
  size?: number;
  strokeWidth?: number;
}

export function TrafficQuotaRing({
  pct,
  unlimited = false,
  size = 94,
  strokeWidth = 8,
}: TrafficQuotaRingProps) {
  const isUnlimited = unlimited || pct === null;
  const center = size / 2;
  const radius = Math.max(8, center - strokeWidth);
  const circumference = 2 * Math.PI * radius;

  const clampedPct = isUnlimited ? 0 : Math.min(100, Math.max(0, pct ?? 0));
  const dashOffset = circumference * (1 - clampedPct / 100);
  const toneColor = isUnlimited ? 'var(--border-strong)' : quotaToneColor(pct);
  const textColor = isUnlimited ? 'var(--text-muted)' : quotaTextToneColor(pct);

  const statusText = isUnlimited
    ? '无限'
    : (pct ?? 0) >= 100
      ? '已超额'
      : (pct ?? 0) >= 90
        ? '高警戒'
        : (pct ?? 0) >= 75
          ? '注意'
          : '已用';

  const ariaLabel = isUnlimited
    ? '节点流量不限额'
    : `节点流量已使用 ${formatQuotaPct(pct ?? 0)}`;

  return (
    <div
      className="relative inline-flex shrink-0 items-center justify-center select-none"
      style={{ width: size, height: size }}
      role="img"
      aria-label={ariaLabel}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        {/* Base track */}
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--border)"
          strokeOpacity={0.6}
          strokeWidth={strokeWidth}
        />

        {isUnlimited ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke="var(--border-strong)"
            strokeWidth={Math.max(2, strokeWidth * 0.45)}
            strokeDasharray="4 4"
            strokeLinecap="round"
          />
        ) : (
          <>
            {(pct ?? 0) >= 90 && (
              <circle
                cx={center}
                cy={center}
                r={radius}
                fill="none"
                stroke={toneColor}
                strokeOpacity={0.14}
                strokeWidth={strokeWidth + 4}
              />
            )}
            <circle
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={toneColor}
              strokeWidth={strokeWidth}
              strokeLinecap="butt"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              transform={`rotate(-90 ${center} ${center})`}
              style={{
                transition: 'stroke-dashoffset 450ms ease, stroke 250ms ease',
              }}
            />
          </>
        )}
      </svg>

      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center leading-none">
        {isUnlimited ? (
          <>
            <span className="font-mono text-[20px] font-semibold text-[var(--text-secondary)]">
              ∞
            </span>
            <span className="mt-1 text-[10px] font-medium text-[var(--text-muted)]">
              {statusText}
            </span>
          </>
        ) : (
          <>
            <span
              className="font-mono text-[15px] font-semibold tabular tracking-tight"
              style={{
                color: (pct ?? 0) >= 75 ? textColor : 'var(--text-primary)',
              }}
            >
              {formatQuotaPct(pct ?? 0)}
            </span>
            <span
              className="mt-1 text-[10px] font-medium"
              style={{
                color: (pct ?? 0) >= 75 ? textColor : 'var(--text-muted)',
              }}
            >
              {statusText}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
