import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, CheckCircle2, Copy, X } from 'lucide-react';
import type { HealthLevel } from '../api/types';

export function OverlayPortal({ children }: { children: React.ReactNode }) {
  if (typeof document === 'undefined') return <>{children}</>;
  return createPortal(children, document.body);
}

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err' | 'info';

/* --------------------------------------------------------------------------
   Badge — a compact anodised status tag. Tinted tones carry a hairline ring
   in their own hue so they read as machined inserts, not flat stickers.
   -------------------------------------------------------------------------- */

const BADGE_STYLES: Record<BadgeTone, React.CSSProperties> = {
  neutral: {
    backgroundColor: 'var(--bg-muted)',
    color: 'var(--text-secondary)',
    borderColor: 'var(--border)',
  },
  accent: {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-soft-fg)',
    borderColor: 'color-mix(in srgb, var(--accent) 26%, transparent)',
  },
  ok: {
    backgroundColor: 'var(--ok-soft)',
    color: 'var(--ok-soft-fg)',
    borderColor: 'color-mix(in srgb, var(--ok) 26%, transparent)',
  },
  warn: {
    backgroundColor: 'var(--warn-soft)',
    color: 'var(--warn-soft-fg)',
    borderColor: 'color-mix(in srgb, var(--warn) 28%, transparent)',
  },
  err: {
    backgroundColor: 'var(--err-soft)',
    color: 'var(--err-soft-fg)',
    borderColor: 'color-mix(in srgb, var(--err) 28%, transparent)',
  },
  info: {
    backgroundColor: 'var(--info-soft)',
    color: 'var(--info-soft-fg)',
    borderColor: 'color-mix(in srgb, var(--info) 26%, transparent)',
  },
};

export function Badge({
  tone = 'neutral',
  children,
  className = '',
  title,
}: {
  tone?: BadgeTone;
  children: React.ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      style={BADGE_STYLES[tone]}
      title={title}
      className={`inline-flex h-[20px] items-center gap-1 rounded-[var(--r-sm)] border px-1.5 text-[11px] font-medium leading-none tracking-[0.005em] whitespace-nowrap ${className}`}
    >
      {children}
    </span>
  );
}

/* --------------------------------------------------------------------------
   Status LED — the one shared luminous indicator.
   -------------------------------------------------------------------------- */

export type LedTone = 'ok' | 'warn' | 'err' | 'accent' | 'idle';

export function StatusLed({
  tone,
  pulse = false,
  className = '',
  title,
}: {
  tone: LedTone;
  pulse?: boolean;
  className?: string;
  title?: string;
}) {
  return (
    <span
      aria-hidden={title ? undefined : true}
      title={title}
      className={`rd-led is-${tone} ${pulse ? 'is-pulse' : ''} ${className}`}
    />
  );
}

const HEALTH_DOT_META: Record<
  HealthLevel | 'pending',
  { tone: LedTone; label: string; pulse?: boolean }
> = {
  ok: { tone: 'ok', label: '正常' },
  warn: { tone: 'warn', label: '警戒' },
  crit: { tone: 'err', label: '异常', pulse: true },
  pending: { tone: 'idle', label: '待测' },
};

export function HealthIndicator({
  state,
  labelOverride,
  tooltip,
}: {
  state: HealthLevel | 'pending';
  labelOverride?: string;
  tooltip: string;
}) {
  const meta = HEALTH_DOT_META[state];
  return (
    <span
      title={tooltip}
      className="inline-flex items-center gap-1.5 text-[12px] font-medium whitespace-nowrap cursor-help"
      style={{
        color:
          state === 'pending'
            ? 'var(--text-muted)'
            : state === 'ok'
              ? 'var(--text-primary)'
              : state === 'warn'
                ? 'var(--warn-soft-fg)'
                : 'var(--err)',
      }}
    >
      <StatusLed tone={meta.tone} pulse={meta.pulse} />
      <span>{labelOverride ?? meta.label}</span>
    </span>
  );
}

/* --------------------------------------------------------------------------
   Page header — kicker + title + subtitle + right-aligned actions.
   -------------------------------------------------------------------------- */

export function PageHeader({
  kicker,
  title,
  subtitle,
  actions,
  meta,
}: {
  kicker?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  meta?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        {kicker && <div className="rd-kicker mb-2.5">{kicker}</div>}
        <h1 className="rd-page-title">{title}</h1>
        {subtitle && <p className="rd-page-sub mt-1.5 max-w-2xl">{subtitle}</p>}
        {meta && <div className="mt-3 flex flex-wrap items-center gap-2">{meta}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/* --------------------------------------------------------------------------
   Panel header — a section label row used at the top of cards.
   -------------------------------------------------------------------------- */

export function PanelHeader({
  kicker,
  title,
  icon,
  actions,
  className = '',
}: {
  kicker?: React.ReactNode;
  title: React.ReactNode;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex items-center justify-between gap-3 ${className}`}>
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && (
          <span className="rd-well flex h-7 w-7 shrink-0 items-center justify-center text-[var(--text-secondary)]">
            {icon}
          </span>
        )}
        <div className="min-w-0">
          {kicker && <div className="rd-kicker mb-0.5 text-[9.5px]">{kicker}</div>}
          <h2 className="truncate text-[14px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            {title}
          </h2>
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/* --------------------------------------------------------------------------
   Drawer — a full-height machined side module.
   -------------------------------------------------------------------------- */

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <OverlayPortal>
      <div
        className="fixed inset-0 z-50 flex justify-end"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="fixed inset-0 rd-scrim" onClick={onClose} />
        <div className="rd-drawer rd-drawer-enter relative z-10 flex h-full w-full max-w-xl flex-col">
          {/* Drawer masthead */}
          <div className="relative flex items-start justify-between gap-4 px-6 pb-4 pt-5">
            <div className="min-w-0">
              <div className="rd-kicker mb-1.5 text-[9.5px]">
                <span className="rd-led is-accent" style={{ width: 5, height: 5 }} />
                Module
              </div>
              <h2 className="truncate text-[17px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {title}
              </h2>
              {subtitle && (
                <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  {subtitle}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭抽屉"
              title="关闭 (Esc)"
              className="rd-btn-icon -mr-1.5 -mt-0.5"
            >
              <X className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <div className="rd-hairline absolute inset-x-0 bottom-0" />
          </div>

          <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>

          {footer && (
            <div
              style={{
                borderColor: 'var(--border)',
                background: 'color-mix(in srgb, var(--bg-surface-solid) 94%, var(--bg-canvas))',
              }}
              className="flex items-center justify-end gap-2.5 border-t px-6 py-3.5"
            >
              {footer}
            </div>
          )}
        </div>
      </div>
    </OverlayPortal>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认删除',
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <OverlayPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="fixed inset-0 rd-scrim" onClick={onCancel} />
        <div className="rd-dialog relative z-10 w-full max-w-md overflow-hidden">
          <div className="flex gap-4 p-5">
            <div
              style={{
                color: danger ? 'var(--err)' : 'var(--accent-text)',
              }}
              className="rd-well flex h-10 w-10 shrink-0 items-center justify-center"
            >
              <AlertTriangle className="h-[18px] w-[18px]" strokeWidth={1.75} />
            </div>
            <div className="min-w-0 pt-0.5">
              <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {title}
              </h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--text-secondary)]">
                {description}
              </p>
            </div>
          </div>
          <div
            style={{ borderColor: 'var(--border-hairline)', backgroundColor: 'var(--bg-muted)' }}
            className="flex justify-end gap-2.5 border-t px-5 py-3"
          >
            <button
              type="button"
              className="rd-btn-secondary"
              onClick={onCancel}
              disabled={busy}
            >
              取消
            </button>
            <button
              type="button"
              className={danger ? 'rd-btn-danger' : 'rd-btn-primary'}
              onClick={onConfirm}
              disabled={busy}
            >
              {busy ? '处理中...' : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </OverlayPortal>
  );
}

export function CopyButton({
  value,
  label = '复制',
  className = '',
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`inline-flex h-7 items-center gap-1.5 rounded-[var(--r-sm)] border border-transparent px-2 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer ${className}`}
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-[var(--ok)]" strokeWidth={2} />
          <span className="text-[var(--ok)]">已复制</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>{label}</span>
        </>
      )}
    </button>
  );
}

export function TableSkeleton({ rows = 4, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div className="rd-surface overflow-hidden">
      <div
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-muted)' }}
        className="flex items-center gap-4 border-b px-4 py-2.5"
      >
        {Array.from({ length: cols }).map((_, c) => (
          <div
            key={c}
            className="h-2 rounded-full bg-[var(--border)]"
            style={{ width: c === 0 ? '14%' : '10%' }}
          />
        ))}
      </div>
      <div className="divide-y divide-[var(--border-hairline)]">
        {Array.from({ length: rows }).map((_, r) => (
          <div key={r} className="flex items-center gap-4 px-4 py-4">
            {Array.from({ length: cols }).map((_, c) => (
              <div
                key={c}
                className="h-3 rounded-full bg-[var(--bg-muted)] animate-pulse"
                style={{
                  width: c === 0 ? '20%' : c === cols - 1 ? '12%' : '18%',
                  animationDelay: `${(r * cols + c) * 60}ms`,
                }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="rd-surface relative flex flex-col items-center justify-center overflow-hidden px-6 py-14 text-center">
      {/* faint blueprint grid */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{
          backgroundImage:
            'linear-gradient(var(--border-hairline) 1px, transparent 1px), linear-gradient(90deg, var(--border-hairline) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
          maskImage: 'radial-gradient(closest-side, #000 20%, transparent 100%)',
          WebkitMaskImage: 'radial-gradient(closest-side, #000 20%, transparent 100%)',
        }}
      />
      <div className="rd-well relative flex h-12 w-12 items-center justify-center text-[var(--text-secondary)]">
        {icon}
        <span className="rd-led is-idle absolute -right-0.5 -top-0.5" style={{ width: 6, height: 6 }} />
      </div>
      <h3 className="relative mt-4 text-[15px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
        {title}
      </h3>
      <p className="relative mt-1.5 max-w-md text-[13px] leading-relaxed text-[var(--text-secondary)]">
        {description}
      </p>
      {action && <div className="relative mt-5">{action}</div>}
    </div>
  );
}

export interface ToastItem {
  id: number;
  tone: 'ok' | 'err';
  text: string;
}

export function ToastViewport({ items }: { items: ToastItem[] }) {
  if (items.length === 0) return null;
  return (
    <OverlayPortal>
      <div
        className="pointer-events-none fixed bottom-5 right-5 z-[60] flex flex-col items-end gap-2"
        role="status"
        aria-live="polite"
      >
        {items.map((item) => (
          <div
            key={item.id}
            style={{
              borderColor:
                item.tone === 'ok'
                  ? 'color-mix(in srgb, var(--ok) 30%, var(--border-strong))'
                  : 'color-mix(in srgb, var(--err) 45%, var(--border-strong))',
            }}
            className="rd-toast pointer-events-auto"
          >
            <span
              style={{
                color: item.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
                backgroundColor: item.tone === 'ok' ? 'var(--ok-soft)' : 'var(--err-soft)',
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--r-sm)]"
            >
              {item.tone === 'ok' ? (
                <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={2} />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5" strokeWidth={2} />
              )}
            </span>
            <span
              style={{ color: item.tone === 'ok' ? 'var(--text-primary)' : 'var(--err-soft-fg)' }}
              className="min-w-0 leading-snug"
            >
              {item.text}
            </span>
          </div>
        ))}
      </div>
    </OverlayPortal>
  );
}
