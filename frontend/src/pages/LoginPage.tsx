import React, { useState } from 'react';
import { ArrowRight, Lock, ShieldCheck } from 'lucide-react';
import { api, setToken } from '../api/client';
import type { SiteSettingsView } from '../api/types';
import type { ThemeMode } from '../components/SettingsDrawer';
import { SignalRayBackground, type RayMode } from '../components/SignalRayBackground';
import { SiteBrand } from '../components/SiteBrand';
import { ConsoleClock, ThemeSegment } from '../components/shell/ConsoleShell';
import { StatusLed } from '../components/ui';

export function LoginPage({
  onSuccess,
  siteSettings,
  themeMode,
  onChangeThemeMode,
  resolvedTheme,
  rayMode,
}: {
  onSuccess: () => void;
  siteSettings: SiteSettingsView;
  themeMode: ThemeMode;
  onChangeThemeMode: (mode: ThemeMode) => void;
  resolvedTheme: 'light' | 'dark';
  rayMode: RayMode;
}) {
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!password) {
      setError('请输入管理员密码');
      return;
    }
    setLoading(true);
    try {
      const res = await api.login(password);
      setToken(res.token);
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative flex min-h-screen flex-col">
      <SignalRayBackground theme={resolvedTheme} mode={rayMode} />

      {/* Minimal top telemetry bar */}
      <div className="relative z-20 flex items-center justify-between gap-3 px-5 py-4 sm:px-7">
        <div className="rd-well hidden sm:inline-flex items-center gap-2.5 px-3 py-1.5">
          <StatusLed tone="ok" pulse />
          <span className="font-mono text-[10.5px] font-medium uppercase tracking-[0.16em] text-[var(--text-secondary)]">
            CONTROL PLANE · STANDBY
          </span>
          <span className="h-3 w-px bg-[var(--border)]" />
          <ConsoleClock />
        </div>
        <div className="ml-auto">
          <ThemeSegment themeMode={themeMode} onChange={onChangeThemeMode} />
        </div>
      </div>

      {/* Centered machined rack faceplate */}
      <div className="relative z-10 flex flex-1 items-center justify-center px-4 pb-10 pt-2">
        <div className="rd-surface rd-faceplate rd-sheen rd-fade-up relative w-full max-w-[420px] p-7 sm:p-8">
          {/* Top faceplate status header */}
          <div className="flex items-center justify-between gap-2">
            <span className="rd-kicker">
              <StatusLed tone="accent" />
              AUTH · ACCESS GATE
            </span>
            <span className="font-mono text-[9.5px] tracking-[0.2em] text-[var(--text-faint)]">
              CD·01
            </span>
          </div>

          <div className="mt-5">
            <SiteBrand
              siteTitle={siteSettings.site_title}
              logoDataUrl={siteSettings.logo_data_url}
              size="lg"
              subtitle="Relay · Control Plane"
            />
          </div>

          {/* Machined vent seam matching ConsoleShell RackRail */}
          <div className="my-5 flex items-center gap-2.5">
            <div className="rd-vent h-[7px] flex-1" />
            <span className="font-mono text-[8.5px] tracking-[0.2em] text-[var(--text-faint)]">
              ADMIN·KEY
            </span>
          </div>

          <div>
            <h1 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              登录控制台
            </h1>
            <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
              首次启动若未指定 <code className="font-mono text-[11.5px] text-[var(--text-primary)]">ADMIN_PASSWORD</code>，请查看面板服务日志中的初始密码。
            </p>
          </div>

          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            {error && (
              <div
                style={{
                  backgroundColor: 'var(--err-soft)',
                  color: 'var(--err-soft-fg)',
                  borderColor: 'color-mix(in srgb, var(--err) 35%, transparent)',
                }}
                className="flex items-center gap-2 rounded-[var(--r-md)] border px-3 py-2 text-[12.5px]"
              >
                <StatusLed tone="err" />
                <span>{error}</span>
              </div>
            )}

            <div>
              <label
                htmlFor="admin-password"
                className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-[var(--text-secondary)]"
              >
                <span>管理员密码</span>
                <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-faint)]">
                  SESSION TOKEN
                </span>
              </label>
              <div className="relative">
                <Lock
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]"
                  strokeWidth={1.75}
                />
                <input
                  id="admin-password"
                  type="password"
                  autoFocus
                  className="rd-input h-10 pl-9"
                  placeholder="输入管理密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="rd-btn-primary h-10 w-full justify-between px-4"
            >
              <span className="inline-flex items-center gap-2">
                <ShieldCheck className="h-4 w-4" strokeWidth={1.8} />
                <span>{loading ? '正在验证凭据...' : '进入控制台'}</span>
              </span>
              <ArrowRight className="h-4 w-4 opacity-75" strokeWidth={1.8} />
            </button>
          </form>
        </div>
      </div>

      <footer className="relative z-10 flex h-10 shrink-0 items-center justify-center px-4 text-center font-mono text-[11px] tracking-[0.06em] text-[var(--text-faint)]">
        Agentic Coding by Gemini 4 Orchestra · Designed by Josh Cheng
      </footer>
    </div>
  );
}
