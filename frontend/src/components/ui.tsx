import React, { useEffect, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { HealthLevel } from '../api/types';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err' | 'info';

const BADGE_STYLES: Record<BadgeTone, React.CSSProperties> = {
  neutral: {
    backgroundColor: 'var(--bg-muted)',
    color: 'var(--text-secondary)',
    borderColor: 'var(--border)',
  },
  accent: {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-soft-fg)',
    borderColor: 'transparent',
  },
  ok: {
    backgroundColor: 'var(--ok-soft)',
    color: 'var(--ok-soft-fg)',
    borderColor: 'transparent',
  },
  warn: {
    backgroundColor: 'var(--warn-soft)',
    color: 'var(--warn-soft-fg)',
    borderColor: 'transparent',
  },
  err: {
    backgroundColor: 'var(--err-soft)',
    color: 'var(--err-soft-fg)',
    borderColor: 'transparent',
  },
  info: {
    backgroundColor: 'var(--info-soft)',
    color: 'var(--info-soft-fg)',
    borderColor: 'transparent',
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
      className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11.5px] font-medium rounded-[2px] border leading-tight whitespace-nowrap ${className}`}
    >
      {children}
    </span>
  );
}

const HEALTH_DOT_META: Record<
  HealthLevel | 'pending',
  { color: string; label: string; pulse?: boolean }
> = {
  ok: { color: 'var(--ok)', label: '正常' },
  warn: { color: 'var(--warn)', label: '警戒' },
  crit: { color: 'var(--err)', label: '异常', pulse: true },
  pending: { color: 'var(--border-strong)', label: '待测' },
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
                : meta.color,
      }}
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${meta.pulse ? 'rd-pulse-dot' : ''}`}
        style={{ backgroundColor: meta.color }}
      />
      <span>{labelOverride ?? meta.label}</span>
    </span>
  );
}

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
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="fixed inset-0 bg-black/35 transition-opacity"
        onClick={onClose}
      />
      <div
        style={{
          backgroundColor: 'var(--bg-surface-solid)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-drawer)',
        }}
        className="rd-drawer-enter relative z-10 flex h-full w-full max-w-xl flex-col border-l"
      >
        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex items-start justify-between gap-4 border-b px-6 py-4"
        >
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 text-[12.5px] text-[var(--text-secondary)]">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭抽屉"
            className="rounded-[3px] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>

        {footer && (
          <div
            style={{
              borderColor: 'var(--border)',
              backgroundColor: 'var(--bg-surface-solid)',
            }}
            className="flex items-center justify-end gap-2.5 border-t px-6 py-3.5"
          >
            {footer}
          </div>
        )}
      </div>
    </div>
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="fixed inset-0 bg-black/40" onClick={onCancel} />
      <div
        style={{
          backgroundColor: 'var(--bg-surface-solid)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-dialog)',
        }}
        className="relative z-10 w-full max-w-md rounded-[4px] border p-5"
      >
        <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
          {title}
        </h3>
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">
          {description}
        </p>
        <div className="mt-5 flex justify-end gap-2.5">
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
      className={`inline-flex items-center gap-1 rounded-[3px] px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer ${className}`}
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
      <div className="divide-y divide-[var(--border)]">
        {Array.from({ length: rows }).map((_, r) => (
          <div key={r} className="flex items-center gap-4 px-4 py-3.5">
            {Array.from({ length: cols }).map((_, c) => (
              <div
                key={c}
                className="h-3.5 rounded-[2px] bg-[var(--bg-muted)] animate-pulse"
                style={{ width: c === 0 ? '20%' : c === cols - 1 ? '12%' : '18%' }}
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
    <div className="rd-surface flex flex-col items-center justify-center px-6 py-12 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-[4px] bg-[var(--bg-muted)] text-[var(--text-secondary)]">
        {icon}
      </div>
      <h3 className="mt-3 text-[14.5px] font-semibold text-[var(--text-primary)]">
        {title}
      </h3>
      <p className="mt-1 max-w-md text-[13px] text-[var(--text-secondary)]">
        {description}
      </p>
      {action && <div className="mt-4">{action}</div>}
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
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2">
      {items.map((item) => (
        <div
          key={item.id}
          style={{
            backgroundColor: item.tone === 'ok' ? 'var(--bg-surface-solid)' : 'var(--err-soft)',
            borderColor: item.tone === 'ok' ? 'var(--border-strong)' : 'var(--err)',
            color: item.tone === 'ok' ? 'var(--text-primary)' : 'var(--err-soft-fg)',
            boxShadow: 'var(--shadow-dialog)',
          }}
          className="rounded-[3px] border px-3.5 py-2 text-[13px] font-medium"
        >
          {item.text}
        </div>
      ))}
    </div>
  );
}
