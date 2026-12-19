import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Search, X } from 'lucide-react';

interface StickyActionBarProps {
  children: (state: { isStuck: boolean; scrollToTop: () => void }) => React.ReactNode;
  className?: string;
}

/**
 * Floating sticky control dock positioned directly below the 48px masthead.
 * Detects when the bar becomes stuck during scroll via an IntersectionObserver
 * sentinel so it elevates into a crisp frosted floating toolbar.
 */
export function StickyActionBar({ children, className = '' }: StickyActionBarProps) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [isStuck, setIsStuck] = useState(false);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setIsStuck(!entry.isIntersecting && entry.boundingClientRect.top < 64);
      },
      {
        rootMargin: '-56px 0px 0px 0px',
        threshold: [0, 1],
      },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, []);

  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <>
      <div ref={sentinelRef} className="h-px pointer-events-none" aria-hidden="true" />
      <div
        data-stuck={isStuck ? 'true' : 'false'}
        style={{ marginTop: -1 }}
        className={`rd-sticky-dock sticky top-[56px] z-20 ${className}`}
      >
        {children({ isStuck, scrollToTop })}
      </div>
    </>
  );
}

interface QuickSearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  className?: string;
  enableSlashShortcut?: boolean;
}

/**
 * Compact search input with clear button, Escape-to-clear, and optional `/` focus shortcut.
 */
export function QuickSearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  className = '',
  enableSlashShortcut = true,
}: QuickSearchInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!enableSlashShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) {
        return;
      }
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enableSlashShortcut]);

  return (
    <div className={`relative ${className}`}>
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
        strokeWidth={1.75}
      />
      <input
        ref={inputRef}
        type="text"
        aria-label={ariaLabel}
        className="rd-input h-8 pl-8 pr-7 text-[12.5px]"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            if (value) {
              onChange('');
            } else {
              inputRef.current?.blur();
            }
          }
        }}
      />
      {value ? (
        <button
          type="button"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
          aria-label="清空搜索"
          title="清空搜索 (Esc)"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-[2px] p-1 text-[var(--text-muted)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X className="h-3 w-3" strokeWidth={2} />
        </button>
      ) : (
        enableSlashShortcut && (
          <kbd
            aria-hidden="true"
            style={{
              borderColor: 'var(--border)',
              backgroundColor: 'var(--bg-muted)',
            }}
            className="pointer-events-none hidden sm:inline-flex absolute right-2 top-1/2 -translate-y-1/2 items-center justify-center rounded-[2px] border px-1 py-0.2 font-mono text-[10px] leading-tight text-[var(--text-muted)]"
          >
            /
          </kbd>
        )
      )}
    </div>
  );
}

export function BackToTopButton({
  visible,
  onClick,
}: {
  visible: boolean;
  onClick: () => void;
}) {
  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      title="回到顶部"
      aria-label="回到顶部"
      className="rd-btn-secondary h-8 w-8 px-0 shrink-0"
    >
      <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.75} />
    </button>
  );
}
