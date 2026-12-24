import React, { useEffect, useMemo, useState } from 'react';
import { LogOut, Monitor, Moon, Settings, Sun, X } from 'lucide-react';
import type { ThemeMode } from '../SettingsDrawer';
import type { RayMode } from '../SignalRayBackground';
import { SiteBrand } from '../SiteBrand';
import { formatMbps } from '../../utils/format';

/* ==========================================================================
   Console shell primitives: floating rack rail, glass masthead, telemetry.
   ========================================================================== */

export interface RailNavItem<K extends string> {
  key: K;
  label: string;
  code: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}

export interface RailNavGroup<K extends string> {
  id: string;
  label: string;
  items: RailNavItem<K>[];
}

/** Split "12.34 Mbps" into numeral + unit so they can be typeset separately. */
export function splitRate(bps: number): [string, string] {
  const [num, unit] = formatMbps(bps).split(' ');
  return [num ?? '0.00', unit ?? 'Mbps'];
}

/* ---------- Live uplink sparkline ---------- */

export function TelemetrySparkline({
  samples,
  height = 36,
}: {
  samples: { down: number; up: number }[];
  height?: number;
}) {
  const width = 200;
  const { downPath, downArea, upPath } = useMemo(() => {
    const pts = samples.length > 1 ? samples : [{ down: 0, up: 0 }, { down: 0, up: 0 }];
    const max = Math.max(1, ...pts.map((p) => Math.max(p.down, p.up)));
    const step = width / (pts.length - 1);
    const y = (v: number) => height - 3 - (v / max) * (height - 8);
    const line = (key: 'down' | 'up') =>
      pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${y(p[key]).toFixed(1)}`).join(' ');
    const d = line('down');
    return {
      downPath: d,
      downArea: `${d} L${width},${height} L0,${height} Z`,
      upPath: line('up'),
    };
  }, [samples, height]);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="block w-full"
      style={{ height }}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="rail-spark-fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--ok)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--ok)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.33, 0.66].map((f) => (
        <line
          key={f}
          x1="0"
          x2={width}
          y1={height * f}
          y2={height * f}
          stroke="var(--border-hairline)"
          strokeDasharray="2 3"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      <path d={downArea} fill="url(#rail-spark-fill)" />
      <path
        d={downPath}
        fill="none"
        stroke="var(--ok)"
        strokeWidth="1.4"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d={upPath}
        fill="none"
        stroke="var(--accent-text)"
        strokeWidth="1.2"
        strokeLinejoin="round"
        strokeOpacity="0.85"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/* ---------- Theme segmented control ---------- */

const THEME_OPTIONS = [
  { id: 'light', label: '白天', icon: Sun },
  { id: 'system', label: '自动', icon: Monitor },
  { id: 'dark', label: '晚上', icon: Moon },
] as const;

export function ThemeSegment({
  themeMode,
  onChange,
  showLabels = true,
  className = '',
}: {
  themeMode: ThemeMode;
  onChange: (mode: ThemeMode) => void;
  showLabels?: boolean;
  className?: string;
}) {
  return (
    <div className={`rd-seg ${className}`} role="group" aria-label="主题切换">
      {THEME_OPTIONS.map((item) => {
        const Icon = item.icon;
        const active = themeMode === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onChange(item.id)}
            data-active={active}
            title={item.label}
            aria-pressed={active}
            className="rd-seg-btn"
          >
            <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
            {showLabels && <span>{item.label}</span>}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- UTC clock (isolated so the shell doesn't re-render each second) ---------- */

export function ConsoleClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return (
    <span className="font-mono text-[11.5px] tabular text-[var(--text-secondary)]" title="本地时间">
      {hh}
      <span className="text-[var(--text-faint)]">:</span>
      {mm}
      <span className="text-[var(--text-faint)]">:</span>
      <span className="text-[var(--text-muted)]">{ss}</span>
    </span>
  );
}

/* ---------- Rack rail ---------- */

export function RackRail<K extends string>({
  groups,
  active,
  onSelect,
  renderMeta,
  siteTitle,
  logoDataUrl,
  samples,
  downBps,
  upBps,
  onOpenSettings,
  onLogout,
  onClose,
}: {
  groups: RailNavGroup<K>[];
  active: K;
  onSelect: (key: K) => void;
  renderMeta: (key: K) => React.ReactNode;
  siteTitle: string;
  logoDataUrl?: string;
  samples: { down: number; up: number }[];
  downBps: number;
  upBps: number;
  onOpenSettings: () => void;
  onLogout: () => void;
  onClose?: () => void;
}) {
  const [downNum, downUnit] = splitRate(downBps);
  const [upNum, upUnit] = splitRate(upBps);
  const flowing = downBps + upBps > 0;

  return (
    <div className="flex h-full flex-col">
      {/* Brand module */}
      <div className="flex items-center justify-between gap-2 px-4 pb-4 pt-[18px]">
        <SiteBrand
          siteTitle={siteTitle}
          logoDataUrl={logoDataUrl}
          size="md"
          subtitle="Relay · Control Plane"
        />
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭导航"
            className="rd-btn-icon"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        )}
      </div>

      {/* Vent grille seam */}
      <div className="mx-4 flex items-center gap-2">
        <div className="rd-vent h-[7px] flex-1" />
        <span className="font-mono text-[8.5px] tracking-[0.2em] text-[var(--text-faint)]">
          CD·01
        </span>
      </div>

      {/* Navigation */}
      <nav className="mt-3 flex-1 space-y-4 overflow-y-auto px-2.5 pb-3" aria-label="主导航">
        {groups.map((group) => (
          <div key={group.id}>
            <div className="mb-1 flex items-center gap-2 px-2.5 pt-1">
              <span className="font-mono text-[9.5px] font-medium uppercase tracking-[0.18em] text-[var(--text-faint)]">
                {group.label}
              </span>
              <span className="h-px flex-1 bg-[var(--border-hairline)]" />
            </div>
            <div className="space-y-[2px]">
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = active === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onSelect(item.key)}
                    aria-current={isActive ? 'page' : undefined}
                    className="rail-key group relative flex h-9 w-full items-center gap-2.5 rounded-[var(--r-md)] border pl-3 pr-2 text-left text-[13px] font-medium transition-[background,color,border-color,box-shadow] duration-150 cursor-pointer"
                    style={{
                      color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
                      background: isActive ? 'var(--bg-raised)' : 'transparent',
                      borderColor: isActive ? 'var(--border)' : 'transparent',
                      boxShadow: isActive
                        ? 'inset 0 1px 0 var(--border-highlight), 0 1px 2px rgba(0,0,0,0.14), 0 4px 10px -6px rgba(0,0,0,0.3)'
                        : 'none',
                    }}
                  >
                    {/* Luminous active rail indicator */}
                    <span
                      aria-hidden="true"
                      className="absolute -left-[1px] top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-full transition-all duration-200"
                      style={{
                        background: isActive ? 'var(--accent)' : 'transparent',
                        boxShadow: isActive ? '0 0 10px 1px var(--accent-glow)' : 'none',
                        transform: `translateY(-50%) scaleY(${isActive ? 1 : 0.2})`,
                      }}
                    />
                    <Icon
                      className="h-[15px] w-[15px] shrink-0 transition-colors"
                      strokeWidth={1.7}
                    />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {renderMeta(item.key) ?? (
                        <span className="font-mono text-[9.5px] tracking-[0.08em] text-[var(--text-faint)] opacity-0 transition-opacity group-hover:opacity-100">
                          {item.code}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Uplink telemetry module */}
      <div className="px-3">
        <div className="rd-well overflow-hidden px-3 pb-2 pt-2.5">
          <div className="flex items-center justify-between">
            <span className="rd-kicker text-[9px]">
              <span className={`rd-led ${flowing ? 'is-ok is-pulse' : 'is-idle'}`} style={{ width: 5, height: 5 }} />
              Uplink · 3s
            </span>
            <span className="font-mono text-[9px] tracking-[0.12em] text-[var(--text-faint)]">
              LIVE
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div className="min-w-0">
              <div className="font-mono text-[9px] tracking-[0.1em] text-[var(--text-muted)]">↓ RX</div>
              <div className="mt-0.5 flex items-baseline gap-1">
                <span
                  className="rd-metric text-[15px]"
                  style={{ color: downBps > 0 ? 'var(--ok)' : 'var(--text-primary)' }}
                >
                  {downNum}
                </span>
                <span className="rd-metric-unit text-[9px]">{downUnit}</span>
              </div>
            </div>
            <div className="min-w-0">
              <div className="font-mono text-[9px] tracking-[0.1em] text-[var(--text-muted)]">↑ TX</div>
              <div className="mt-0.5 flex items-baseline gap-1">
                <span
                  className="rd-metric text-[15px]"
                  style={{ color: upBps > 0 ? 'var(--accent-text)' : 'var(--text-primary)' }}
                >
                  {upNum}
                </span>
                <span className="rd-metric-unit text-[9px]">{upUnit}</span>
              </div>
            </div>
          </div>
          <div className="-mx-3 mt-1.5">
            <TelemetrySparkline samples={samples} height={30} />
          </div>
        </div>
      </div>

      {/* System keys */}
      <div className="grid grid-cols-2 gap-1.5 px-3 pb-3 pt-2.5">
        <button
          type="button"
          onClick={onOpenSettings}
          className="rd-btn-secondary h-8 justify-start px-2.5 text-[12px]"
        >
          <Settings className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>系统设置</span>
        </button>
        <button
          type="button"
          onClick={onLogout}
          className="rd-btn-ghost h-8 justify-start px-2.5 text-[12px] hover:bg-[var(--err-soft)] hover:text-[var(--err)]"
        >
          <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>退出登录</span>
        </button>
      </div>
    </div>
  );
}

/* ---------- Ray toggle ---------- */

export function RayToggle({
  rayMode,
  label,
  onCycle,
}: {
  rayMode: RayMode;
  label: string;
  onCycle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onCycle}
      title="切换背景转发射线显示强度"
      className="rd-btn-secondary h-8 gap-2 px-2.5 text-[11.5px] text-[var(--text-secondary)]"
    >
      <span className="flex items-end gap-[2px]" aria-hidden="true">
        {[0, 1, 2].map((i) => {
          const lit =
            rayMode === 'normal' ? 3 : rayMode === 'subtle' ? 1 : 0;
          return (
            <span
              key={i}
              className="w-[3px] rounded-[1px] transition-colors"
              style={{
                height: 5 + i * 3,
                background: i < lit ? 'var(--accent)' : 'var(--border-strong)',
                boxShadow: i < lit ? '0 0 6px var(--accent-glow)' : 'none',
              }}
            />
          );
        })}
      </span>
      <span className="hidden xl:inline">{label}</span>
    </button>
  );
}
