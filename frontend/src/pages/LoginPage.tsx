import React, { useState } from 'react';
import { Lock, Monitor, Moon, Sun } from 'lucide-react';
import { api, setToken } from '../api/client';
import type { SiteSettingsView } from '../api/types';
import type { ThemeMode } from '../components/SettingsDrawer';
import { SignalRayBackground, type RayMode } from '../components/SignalRayBackground';
import { SiteBrand } from '../components/SiteBrand';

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

      <div className="relative z-10 flex flex-1 items-center justify-center px-4 py-8">

      <div
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border)',
        }}
        className="fixed right-4 top-4 z-20 inline-flex items-center rounded-[var(--r-md)] border p-0.5 text-[11.5px] backdrop-blur-md"
        role="group"
        aria-label="主题切换"
      >
        {(
          [
            { id: 'light', label: '白天', icon: Sun },
            { id: 'system', label: '自动', icon: Monitor },
            { id: 'dark', label: '晚上', icon: Moon },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = themeMode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChangeThemeMode(item.id)}
              style={{
                backgroundColor: active ? 'var(--bg-surface-solid)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
              className="inline-flex items-center gap-1 rounded-[var(--r-xs)] px-2 py-1 font-medium transition-colors cursor-pointer"
            >
              <Icon className="h-3 w-3" strokeWidth={1.75} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      <div
        style={{ boxShadow: 'var(--shadow-dialog)' }}
        className="rd-surface relative z-10 w-full max-w-sm p-6"
      >
        <SiteBrand
          siteTitle={siteSettings.site_title}
          logoDataUrl={siteSettings.logo_data_url}
          size="md"
        />

        <h1 className="mt-5 text-[18px] font-semibold text-[var(--text-primary)]">
          登录控制台
        </h1>
        <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
          首次启动若未指定 ADMIN_PASSWORD，请查看面板服务日志中的初始密码。
        </p>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          {error && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-[var(--r-sm)] border px-3 py-2 text-[13px]"
            >
              {error}
            </div>
          )}

          <div>
            <label
              htmlFor="admin-password"
              className="mb-1.5 block text-[12.5px] font-medium text-[var(--text-primary)]"
            >
              管理员密码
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
                className="rd-input pl-9"
                placeholder="输入管理密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="rd-btn-primary h-9 w-full"
          >
            {loading ? '验证中...' : '进入控制台'}
          </button>
        </form>
      </div>
      </div>

      <footer
        style={{
          backgroundColor: 'var(--bg-sidebar)',
          borderColor: 'var(--border)',
        }}
        className="relative z-10 flex h-9 shrink-0 items-center justify-center border-t px-4 text-center text-[12px] tracking-wide text-[var(--text-muted)] backdrop-blur-md"
      >
        Agentic Coding by Gemini 4 Orchestra | Designed by Josh Cheng
      </footer>
    </div>
  );
}
