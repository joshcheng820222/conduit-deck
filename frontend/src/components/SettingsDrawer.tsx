import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Eye,
  EyeOff,
  ImagePlus,
  KeyRound,
  Palette,
  RefreshCw,
  RotateCcw,
  Upload,
} from 'lucide-react';
import { api } from '../api/client';
import type { McpSettingsView, SiteSettingsView } from '../api/types';
import type { RayMode } from './SignalRayBackground';
import { SiteBrand } from './SiteBrand';
import { CopyButton, Drawer } from './ui';

export type ThemeMode = 'light' | 'dark' | 'system';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  siteSettings: SiteSettingsView;
  onSavedSiteSettings: (next: SiteSettingsView) => void;
  themeMode: ThemeMode;
  onChangeThemeMode: (mode: ThemeMode) => void;
  rayMode: RayMode;
  onChangeRayMode: (mode: RayMode) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

const ALLOWED_FILE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

async function readAndOptimizeLogoFile(file: File): Promise<string> {
  if (!ALLOWED_FILE_TYPES.has(file.type) && !file.name.toLowerCase().endsWith('.ico')) {
    throw new Error('仅支持 PNG / JPG / WebP / GIF / ICO 格式图片');
  }
  if (file.size > 2 * 1024 * 1024) {
    throw new Error('原图不能超过 2 MB');
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  // Preserve GIF animation and ICO binary formats directly if under limit
  if (
    file.type === 'image/gif' ||
    file.type === 'image/x-icon' ||
    file.type === 'image/vnd.microsoft.icon' ||
    file.name.toLowerCase().endsWith('.ico')
  ) {
    if (rawDataUrl.length > 512 * 1024) {
      throw new Error('GIF/ICO 编码后超过 512 KB，请先压缩再上传');
    }
    return rawDataUrl;
  }

  // Downscale large PNG/JPG/WebP logos smoothly to <= 256px so SQLite stays compact
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('无法解码所选图片'));
    el.src = rawDataUrl;
  });

  const maxSide = 256;
  if (img.width <= maxSide && img.height <= maxSide && rawDataUrl.length <= 320 * 1024) {
    return rawDataUrl;
  }

  const scale = Math.min(1, maxSide / Math.max(img.width, img.height, 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return rawDataUrl;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const outMime = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const compressed = canvas.toDataURL(outMime, 0.9);
  if (compressed.length > 512 * 1024) {
    throw new Error('压缩后的 Logo 仍超过 512 KB，请更换更小的图片');
  }
  return compressed;
}

export function SettingsDrawer({
  open,
  onClose,
  siteSettings,
  onSavedSiteSettings,
  themeMode,
  onChangeThemeMode,
  rayMode,
  onChangeRayMode,
  onNotify,
}: SettingsDrawerProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [titleInput, setTitleInput] = useState(siteSettings.site_title);
  const [logoInput, setLogoInput] = useState(siteSettings.logo_data_url);
  const [brandBusy, setBrandBusy] = useState(false);
  const [brandErr, setBrandErr] = useState<string | null>(null);

  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwErr, setPwErr] = useState<string | null>(null);

  const [mcpSettings, setMcpSettings] = useState<McpSettingsView | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpErr, setMcpErr] = useState<string | null>(null);
  const [showMcpToken, setShowMcpToken] = useState(false);

  useEffect(() => {
    if (open) {
      setTitleInput(siteSettings.site_title || 'ConduitDeck');
      setLogoInput(siteSettings.logo_data_url || '');
      setBrandErr(null);
      setPwErr(null);
      setMcpErr(null);
      api
        .getMcpSettings()
        .then((res) => setMcpSettings(res))
        .catch((err) =>
          setMcpErr(err instanceof Error ? err.message : '加载 MCP 配置失败'),
        );
    }
  }, [open, siteSettings]);

  const handleUpdateMcp = async (enabled: boolean, readOnly: boolean) => {
    setMcpErr(null);
    setMcpBusy(true);
    try {
      const saved = await api.updateMcpSettings({ enabled, read_only: readOnly });
      setMcpSettings(saved);
      onNotify('ok', enabled ? 'MCP 服务已启用' : 'MCP 服务已停用');
    } catch (err) {
      setMcpErr(err instanceof Error ? err.message : '更新 MCP 设置失败');
    } finally {
      setMcpBusy(false);
    }
  };

  const handleRotateMcpToken = async () => {
    setMcpErr(null);
    setMcpBusy(true);
    try {
      const saved = await api.rotateMcpToken();
      setMcpSettings(saved);
      setShowMcpToken(true);
      onNotify('ok', 'MCP Token 已轮换，旧连接器需重新填入新 Token');
    } catch (err) {
      setMcpErr(err instanceof Error ? err.message : '轮换 MCP Token 失败');
    } finally {
      setMcpBusy(false);
    }
  };

  const mcpEndpointUrl =
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'https://conduit.example.com') + (mcpSettings?.endpoint_path || '/mcp');

  const mcpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        'conduit-deck': {
          url: mcpEndpointUrl,
          headers: {
            Authorization: `Bearer ${mcpSettings?.api_token || '<请先启用生成 Token>'}`,
          },
        },
      },
    },
    null,
    2,
  );

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBrandErr(null);
    try {
      const dataUrl = await readAndOptimizeLogoFile(file);
      setLogoInput(dataUrl);
      onNotify('ok', 'Logo 图片已载入预览，点击「保存品牌设置」生效');
    } catch (err) {
      setBrandErr(err instanceof Error ? err.message : 'Logo 上传失败');
    }
  };

  const handleSaveBrand = async (e: React.FormEvent) => {
    e.preventDefault();
    setBrandErr(null);
    setBrandBusy(true);
    try {
      const saved = await api.updateSiteSettings({
        site_title: titleInput.trim() || 'ConduitDeck',
        logo_data_url: logoInput.trim(),
      });
      onSavedSiteSettings(saved);
      onNotify('ok', '站点标题与 Logo 已保存');
    } catch (err) {
      setBrandErr(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBrandBusy(false);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwErr(null);
    if (!curPw) {
      setPwErr('请输入当前密码');
      return;
    }
    if (newPw.trim().length < 6) {
      setPwErr('新密码至少需要 6 位字符');
      return;
    }
    setPwBusy(true);
    try {
      await api.changePassword(curPw, newPw);
      onNotify('ok', '管理员密码已更新');
      setCurPw('');
      setNewPw('');
    } catch (err) {
      setPwErr(err instanceof Error ? err.message : '修改失败');
    } finally {
      setPwBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="系统设置"
      subtitle="自定义站点标题与 Logo、切换白天/晚上/自动主题，或修改管理员密码"
      footer={
        <button type="button" className="rd-btn-secondary" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div className="space-y-6">
        {/* Section 1: Site Title & Logo */}
        <form onSubmit={handleSaveBrand} className="space-y-4">
          <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <ImagePlus className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
            <span>站点品牌（页面标题与 Logo）</span>
          </div>

          {brandErr && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-[3px] border px-3 py-2 text-[12.5px]"
            >
              {brandErr}
            </div>
          )}

          <div
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-muted)' }}
            className="flex items-center justify-between rounded-[4px] border px-3.5 py-2.5"
          >
            <SiteBrand siteTitle={titleInput} logoDataUrl={logoInput} size="md" />
            <span className="text-[11px] font-mono text-[var(--text-muted)]">实时预览</span>
          </div>

          <div>
            <label
              htmlFor="site-title-input"
              className="mb-1 block text-[12.5px] font-medium text-[var(--text-primary)]"
            >
              页面标题
            </label>
            <input
              id="site-title-input"
              type="text"
              maxLength={60}
              className="rd-input"
              placeholder="ConduitDeck"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
            />
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              同步显示在左上角导航、登录页以及浏览器标签页标题中。
            </p>
          </div>

          <div>
            <label
              htmlFor="site-logo-url"
              className="mb-1 block text-[12.5px] font-medium text-[var(--text-primary)]"
            >
              自定义 Logo
            </label>
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/x-icon,.ico"
                className="hidden"
                onChange={handleFileChange}
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="rd-btn-secondary h-8 text-[12px]"
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
                上传本地图片
              </button>
              <button
                type="button"
                onClick={() => {
                  setTitleInput('ConduitDeck');
                  setLogoInput('');
                }}
                className="inline-flex h-8 items-center gap-1 rounded-[3px] border border-[var(--border)] px-2.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                恢复默认
              </button>
            </div>
            <input
              id="site-logo-url"
              type="text"
              className="rd-input font-mono text-[12px]"
              placeholder="留空使用默认品牌徽标，或粘贴 https://... 图片 URL"
              value={logoInput}
              onChange={(e) => setLogoInput(e.target.value)}
            />
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              支持 PNG / JPG / WebP / GIF / ICO（大图自动缩放至 256px 内持久化保存）。
            </p>
          </div>

          <div className="flex justify-end">
            <button type="submit" disabled={brandBusy} className="rd-btn-primary h-8 text-[12.5px]">
              {brandBusy ? '保存中...' : '保存品牌设置'}
            </button>
          </div>
        </form>

        {/* Section 2: Appearance & Rays */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="space-y-3.5 border-t pt-5"
        >
          <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <Palette className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
            <span>外观模式与背景射线</span>
          </div>

          <div>
            <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
              主题模式（自动将跟随系统深浅色切换）
            </div>
            <div
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-muted)' }}
              className="grid grid-cols-3 gap-1 rounded-[3px] border p-1"
            >
              {(
                [
                  { id: 'light', label: '白天' },
                  { id: 'system', label: '自动' },
                  { id: 'dark', label: '晚上' },
                ] as const
              ).map((opt) => {
                const active = themeMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChangeThemeMode(opt.id)}
                    style={{
                      backgroundColor: active ? 'var(--bg-surface-solid)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      borderColor: active ? 'var(--border)' : 'transparent',
                    }}
                    className="rounded-[2px] border py-1.5 text-[12px] font-medium transition-colors cursor-pointer"
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
              动态信号折线射线
            </div>
            <div
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-muted)' }}
              className="grid grid-cols-3 gap-1 rounded-[3px] border p-1"
            >
              {(
                [
                  { id: 'normal', label: '标准' },
                  { id: 'subtle', label: '极微' },
                  { id: 'paused', label: '关闭动效' },
                ] as const
              ).map((opt) => {
                const active = rayMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChangeRayMode(opt.id)}
                    style={{
                      backgroundColor: active ? 'var(--bg-surface-solid)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      borderColor: active ? 'var(--border)' : 'transparent',
                    }}
                    className="rounded-[2px] border py-1.5 text-[12px] font-medium transition-colors cursor-pointer"
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Section 3: MCP Agent Access */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="space-y-3.5 border-t pt-5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <Bot className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
              <span>MCP 接入（Grok Bot / AI Agent）</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(mcpSettings?.enabled)}
              disabled={mcpBusy}
              onClick={() =>
                handleUpdateMcp(
                  !(mcpSettings?.enabled ?? false),
                  mcpSettings?.read_only ?? false,
                )
              }
              style={{
                backgroundColor: mcpSettings?.enabled
                  ? 'var(--accent)'
                  : 'var(--border-strong)',
              }}
              className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50"
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                  mcpSettings?.enabled ? 'translate-x-4.5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          <p className="text-[12px] text-[var(--text-secondary)] leading-relaxed">
            开启后可通过 Streamable HTTP MCP 协议让 Grok 自定义连接器、Claude 或 Hermes 读取节点/规则/延迟状态并编排转发规则。
          </p>

          {mcpErr && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-[3px] border px-3 py-2 text-[12.5px]"
            >
              {mcpErr}
            </div>
          )}

          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={Boolean(mcpSettings?.read_only)}
              disabled={mcpBusy}
              onChange={(e) =>
                handleUpdateMcp(mcpSettings?.enabled ?? false, e.target.checked)
              }
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
            />
            <span>
              <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">
                只读安全模式（推荐初次接入先开启）
              </span>
              <span className="block text-[11.5px] text-[var(--text-muted)]">
                启用后只开放总览、节点、规则与实时流量查询，拦截规则新建/修改/启停/删除操作。
              </span>
            </span>
          </label>

          {mcpSettings?.api_token && (
            <div
              style={{
                borderColor: 'var(--border)',
                backgroundColor: 'var(--bg-muted)',
              }}
              className="space-y-3 rounded-[4px] border p-3.5"
            >
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                    MCP Endpoint URL（Streamable HTTP POST）
                  </span>
                  <CopyButton value={mcpEndpointUrl} label="复制 URL" />
                </div>
                <div className="rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] break-all">
                  {mcpEndpointUrl}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                    Bearer Token
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setShowMcpToken((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {showMcpToken ? (
                        <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                      ) : (
                        <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                      )}
                      <span>{showMcpToken ? '隐藏' : '显示'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={mcpBusy}
                      onClick={handleRotateMcpToken}
                      className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" strokeWidth={1.75} />
                      <span>重置</span>
                    </button>
                    <CopyButton value={mcpSettings.api_token} label="复制 Token" />
                  </div>
                </div>
                <div className="rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] break-all">
                  {showMcpToken
                    ? mcpSettings.api_token
                    : `${mcpSettings.api_token.slice(0, 8)}••••••••••••••••${mcpSettings.api_token.slice(-6)}`}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                    通用客户端 JSON（也支持 URL 追加 ?token=）
                  </span>
                  <CopyButton value={mcpConfigSnippet} label="复制 JSON" />
                </div>
                <pre className="overflow-x-auto rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                  {mcpConfigSnippet}
                </pre>
              </div>
            </div>
          )}
        </div>

        {/* Section 4: Admin Password */}
        <form
          onSubmit={handlePasswordSubmit}
          style={{ borderColor: 'var(--border)' }}
          className="space-y-3 border-t pt-5"
        >
          <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <KeyRound className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
            <span>管理员密码</span>
          </div>

          {pwErr && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-[3px] border px-3 py-2 text-[12.5px]"
            >
              {pwErr}
            </div>
          )}

          <div>
            <label
              htmlFor="cur-pw"
              className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]"
            >
              当前密码
            </label>
            <input
              id="cur-pw"
              type="password"
              className="rd-input"
              value={curPw}
              onChange={(e) => setCurPw(e.target.value)}
            />
          </div>
          <div>
            <label
              htmlFor="new-pw"
              className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]"
            >
              新密码
            </label>
            <input
              id="new-pw"
              type="password"
              className="rd-input"
              placeholder="至少 6 位字符"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
            />
          </div>
          <div className="flex justify-end">
            <button type="submit" disabled={pwBusy} className="rd-btn-secondary h-8 text-[12.5px]">
              {pwBusy ? '更新中...' : '更新管理密码'}
            </button>
          </div>
        </form>
      </div>
    </Drawer>
  );
}
