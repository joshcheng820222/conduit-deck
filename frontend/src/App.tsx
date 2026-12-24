import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Compass,
  GitBranch,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Radio,
  Route,
  Send,
  Server,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { api, clearToken, getToken } from './api/client';
import type {
  AcmeSettingsView,
  ForwardRule,
  LiveMeshSnapshotResponse,
  LiveTrafficResponse,
  NodeView,
  OverviewResponse,
  RulePrefill,
  SiteSettingsView,
} from './api/types';
import { IxPairsDrawer } from './components/IxPairsDrawer';
import { LandingProtocolsDrawer } from './components/LandingProtocolsDrawer';
import { NodeDrawer } from './components/NodeDrawer';
import { RuleDrawer } from './components/RuleDrawer';
import { SettingsDrawer, type ThemeMode } from './components/SettingsDrawer';
import { SignalRayBackground, type RayMode } from './components/SignalRayBackground';
import { SiteBrand } from './components/SiteBrand';
import { ToastItem, ToastViewport } from './components/ui';
import { formatMbps } from './utils/format';
import { LoginPage } from './pages/LoginPage';
import { LookingGlassPage } from './pages/LookingGlassPage';
import { NodesPage } from './pages/NodesPage';
import { OverviewPage } from './pages/OverviewPage';
import { RulesPage } from './pages/RulesPage';
import { TelegramPage } from './pages/TelegramPage';
import { TopologyPage } from './pages/TopologyPage';
import { TrafficFlowPage } from './pages/TrafficFlowPage';

type Tab =
  | 'overview'
  | 'rules'
  | 'nodes'
  | 'looking_glass'
  | 'topology'
  | 'flow'
  | 'telegram';

const NAV_ITEMS: {
  key: Tab;
  label: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}[] = [
  { key: 'overview', label: '总览', icon: Activity },
  { key: 'nodes', label: '节点管理', icon: Server },
  { key: 'rules', label: '专线规则', icon: Route },
  { key: 'looking_glass', label: 'Looking Glass', icon: Compass },
  { key: 'topology', label: '链路拓扑', icon: GitBranch },
  { key: 'flow', label: '实时流量', icon: Radio },
  { key: 'telegram', label: 'Telegram 通知', icon: Send },
];

const RAY_CYCLE: RayMode[] = ['normal', 'subtle', 'paused'];
const RAY_LABELS: Record<RayMode, string> = {
  normal: '射线: 标准',
  subtle: '射线: 极微',
  paused: '射线: 关闭',
};

export default function App() {
  const [authed, setAuthed] = useState<boolean>(() => Boolean(getToken()));
  const [tab, setTab] = useState<Tab>('overview');

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('rd_theme');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    return 'system';
  });

  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches,
  );

  const [rayMode, setRayMode] = useState<RayMode>(() => {
    const saved = localStorage.getItem('rd_ray_mode');
    if (saved === 'normal' || saved === 'subtle' || saved === 'paused') return saved;
    return 'normal';
  });

  const [siteSettings, setSiteSettings] = useState<SiteSettingsView>({
    site_title: 'ConduitDeck',
    logo_data_url: '',
  });
  const [acmeSettings, setAcmeSettings] = useState<AcmeSettingsView | null>(null);

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [fullscreenFlow, setFullscreenFlow] = useState(false);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [liveTraffic, setLiveTraffic] = useState<LiveTrafficResponse | null>(null);
  const [liveMesh, setLiveMesh] = useState<LiveMeshSnapshotResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const [nodeDrawerOpen, setNodeDrawerOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<NodeView | null>(null);
  const [landingNodeId, setLandingNodeId] = useState<number | null>(null);
  const [ixPairsDrawerOpen, setIxPairsDrawerOpen] = useState(false);
  const [ixPairsFocusNodeId, setIxPairsFocusNodeId] = useState<number | null>(null);

  const [ruleDrawerOpen, setRuleDrawerOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<ForwardRule | null>(null);
  const [rulePrefill, setRulePrefill] = useState<RulePrefill | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const resolvedTheme: 'light' | 'dark' =
    themeMode === 'system' ? (systemDark ? 'dark' : 'light') : themeMode;

  const notify = useCallback((tone: 'ok' | 'err', text: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev, { id, tone, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (resolvedTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    localStorage.setItem('rd_theme', themeMode);
  }, [themeMode, resolvedTheme]);

  useEffect(() => {
    localStorage.setItem('rd_ray_mode', rayMode);
  }, [rayMode]);

  useEffect(() => {
    api
      .getSiteSettings()
      .then((s) => setSiteSettings(s))
      .catch(() => {
        // Keep default brand if settings endpoint is temporarily unreachable
      });
  }, []);

  useEffect(() => {
    const title = siteSettings.site_title.trim() || 'ConduitDeck';
    document.title = title;

    let iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (siteSettings.logo_data_url) {
      if (!iconLink) {
        iconLink = document.createElement('link');
        iconLink.rel = 'icon';
        document.head.appendChild(iconLink);
      }
      iconLink.href = siteSettings.logo_data_url;
    } else if (iconLink) {
      iconLink.remove();
    }
  }, [siteSettings]);

  useEffect(() => {
    const onUnauthorized = () => {
      setAuthed(false);
      setOverview(null);
      setLiveTraffic(null);
      setFullscreenFlow(false);
    };
    window.addEventListener('rd-unauthorized', onUnauthorized);
    return () => window.removeEventListener('rd-unauthorized', onUnauthorized);
  }, []);

  const fetchOverview = useCallback(
    async (silent = false) => {
      if (!getToken()) return;
      if (!silent) setLoading(true);
      try {
        const res = await api.overview();
        setOverview(res);
      } catch (err) {
        if (!silent) {
          notify('err', err instanceof Error ? err.message : '加载状态失败');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [notify],
  );

  const fetchLiveTraffic = useCallback(async () => {
    if (!getToken()) return;
    try {
      const res = await api.liveTraffic();
      setLiveTraffic(res);
    } catch {
      // Keep previous sample on transient poll failure
    }
  }, []);

  const fetchLiveMesh = useCallback(async () => {
    if (!getToken()) return;
    try {
      const res = await api.liveMesh();
      setLiveMesh(res);
    } catch {
      // Keep previous sample on transient poll failure
    }
  }, []);

  useEffect(() => {
    if (!authed) return;
    fetchOverview();
    api
      .getAcmeSettings()
      .then((res) => setAcmeSettings(res))
      .catch(() => {
        // Ignore transient failure; SettingsDrawer will retry on open
      });
    const timer = setInterval(() => {
      fetchOverview(true);
    }, 5000);
    return () => clearInterval(timer);
  }, [authed, fetchOverview]);

  useEffect(() => {
    if (!authed) return;
    fetchLiveTraffic();
    const timer = setInterval(() => {
      fetchLiveTraffic();
    }, 3000);
    return () => clearInterval(timer);
  }, [authed, fetchLiveTraffic]);

  useEffect(() => {
    if (!authed || tab !== 'flow') return;
    fetchLiveMesh();
    const timer = setInterval(() => {
      fetchLiveMesh();
    }, 3000);
    return () => clearInterval(timer);
  }, [authed, tab, fetchLiveMesh]);

  useEffect(() => {
    if (tab !== 'flow' && fullscreenFlow) {
      setFullscreenFlow(false);
    }
  }, [tab, fullscreenFlow]);

  useEffect(() => {
    if (!fullscreenFlow || nodeDrawerOpen || ruleDrawerOpen || settingsOpen || ixPairsDrawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreenFlow(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreenFlow, nodeDrawerOpen, ruleDrawerOpen, settingsOpen, ixPairsDrawerOpen]);

  if (!authed) {
    return (
      <>
        <LoginPage
          onSuccess={() => setAuthed(true)}
          siteSettings={siteSettings}
          themeMode={themeMode}
          onChangeThemeMode={setThemeMode}
          resolvedTheme={resolvedTheme}
          rayMode={rayMode}
        />
        <ToastViewport items={toasts} />
      </>
    );
  }

  const nodes = overview?.nodes ?? [];
  const rules = overview?.rules ?? [];
  const offlineNodesCount = nodes.filter((n) => !n.online).length;

  const openCreateNode = () => {
    setEditingNode(null);
    setNodeDrawerOpen(true);
  };

  const openEditNode = (node: NodeView) => {
    setEditingNode(node);
    setNodeDrawerOpen(true);
  };

  const openCreateRule = (targetCountry?: string) => {
    setEditingRule(null);
    setRulePrefill(targetCountry ? { target_country: targetCountry } : null);
    setRuleDrawerOpen(true);
  };

  const openCreateRuleFromProbe = (prefill: RulePrefill) => {
    setEditingRule(null);
    setRulePrefill(prefill);
    setRuleDrawerOpen(true);
  };

  const openEditRule = (rule: ForwardRule) => {
    setEditingRule(rule);
    setRulePrefill(null);
    setRuleDrawerOpen(true);
  };

  const cycleRayMode = () => {
    const idx = RAY_CYCLE.indexOf(rayMode);
    setRayMode(RAY_CYCLE[(idx + 1) % RAY_CYCLE.length]);
  };

  const renderNavMeta = (key: Tab) => {
    if (key === 'overview' && offlineNodesCount > 0) {
      return (
        <span
          style={{
            backgroundColor: 'var(--err-soft)',
            color: 'var(--err-soft-fg)',
          }}
          className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10.5px] font-medium"
        >
          {offlineNodesCount} 离线
        </span>
      );
    }
    if (key === 'rules' && overview) {
      return (
        <span className="font-mono text-[11px] text-[var(--text-muted)]">
          {overview.total_rules}
        </span>
      );
    }
    if (key === 'nodes' && overview) {
      return (
        <span className="font-mono text-[11px] text-[var(--text-muted)]">
          {overview.online_nodes}/{overview.total_nodes}
        </span>
      );
    }
    if (key === 'flow' && liveTraffic) {
      const total = liveTraffic.total_download_bps + liveTraffic.total_upload_bps;
      if (total > 0) {
        return (
          <span
            style={{
              backgroundColor: 'var(--ok-soft)',
              color: 'var(--ok-soft-fg)',
            }}
            className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-medium"
          >
            {formatMbps(total)}
          </span>
        );
      }
    }
    return null;
  };

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between px-3 py-4">
      <div className="space-y-4">
        <div className="flex items-center justify-between px-2 lg:hidden">
          <SiteBrand
            siteTitle={siteSettings.site_title}
            logoDataUrl={siteSettings.logo_data_url}
          />
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="关闭导航"
            className="rounded-[3px] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] cursor-pointer"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <nav className="space-y-1" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setTab(item.key);
                  setMobileNavOpen(false);
                }}
                style={{
                  backgroundColor: active ? 'var(--bg-surface-solid)' : 'transparent',
                  borderColor: active ? 'var(--border)' : 'transparent',
                  borderLeftColor: active ? 'var(--accent)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
                className="flex w-full items-center justify-between rounded-[2px] border border-l-[3px] px-2.5 py-2 text-[13px] font-medium transition-colors hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span className="flex items-center gap-2.5">
                  <Icon
                    className={`h-4 w-4 ${active ? 'text-[var(--accent-text)]' : ''}`}
                    strokeWidth={1.75}
                  />
                  <span>{item.label}</span>
                </span>
                <span className="flex items-center gap-1.5">
                  {renderNavMeta(item.key)}
                </span>
              </button>
            );
          })}
        </nav>
      </div>

      <div
        style={{ borderColor: 'var(--border)' }}
        className="space-y-1 border-t pt-3"
      >
        <button
          type="button"
          onClick={() => {
            setSettingsOpen(true);
            setMobileNavOpen(false);
          }}
          className="flex w-full items-center gap-2.5 rounded-[3px] px-2.5 py-2 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <Settings className="h-4 w-4" strokeWidth={1.75} />
          <span>系统设置</span>
        </button>

        <button
          type="button"
          onClick={() => {
            clearToken();
            setAuthed(false);
            setOverview(null);
            setLiveTraffic(null);
            setFullscreenFlow(false);
          }}
          className="flex w-full items-center gap-2.5 rounded-[3px] px-2.5 py-2 text-[13px] font-medium text-[var(--text-secondary)] hover:bg-[var(--err-soft)] hover:text-[var(--err)] cursor-pointer"
        >
          <LogOut className="h-4 w-4" strokeWidth={1.75} />
          <span>退出登录</span>
        </button>
      </div>
    </div>
  );

  const isFullscreenFlow = tab === 'flow' && fullscreenFlow;

  return (
    <div className="relative min-h-screen">
      <SignalRayBackground theme={resolvedTheme} mode={rayMode} />

      <div className="relative z-10 flex min-h-screen flex-col">
        {/* Slim Precision Top Masthead */}
        {!isFullscreenFlow && (
          <header
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              borderColor: 'var(--border)',
            }}
            className="sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4 backdrop-blur-md"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                aria-label="打开导航"
                className="lg:hidden rounded-[3px] p-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-muted)] cursor-pointer"
              >
                <Menu className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <SiteBrand
                siteTitle={siteSettings.site_title}
                logoDataUrl={siteSettings.logo_data_url}
              />
            </div>

            <div className="flex items-center gap-2">
              {(() => {
                const down = liveTraffic?.total_download_bps ?? 0;
                const up = liveTraffic?.total_upload_bps ?? 0;
                const activeFlow = down + up > 0;
                return (
                  <button
                    type="button"
                    onClick={() => setTab('flow')}
                    title="查看实时流量详情"
                    className="hidden sm:inline-flex h-8 items-center gap-2 rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2.5 font-mono text-[11.5px] tabular whitespace-nowrap hover:border-[var(--border-strong)] transition-colors cursor-pointer"
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${activeFlow ? 'rd-pulse-dot' : ''}`}
                      style={{
                        backgroundColor: activeFlow ? 'var(--ok)' : 'var(--text-muted)',
                      }}
                    />
                    <span
                      className="font-medium"
                      style={{
                        color: down > 0 ? 'var(--ok)' : 'var(--text-secondary)',
                      }}
                    >
                      ↓ {formatMbps(down)}
                    </span>
                    <span
                      className="font-medium"
                      style={{
                        color: up > 0 ? 'var(--accent-text)' : 'var(--text-secondary)',
                      }}
                    >
                      ↑ {formatMbps(up)}
                    </span>
                  </button>
                );
              })()}

              <div
                style={{
                  backgroundColor: 'var(--bg-muted)',
                  borderColor: 'var(--border)',
                }}
                className="hidden sm:inline-flex items-center rounded-[4px] border p-0.5 text-[11.5px]"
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
                      onClick={() => setThemeMode(item.id)}
                      style={{
                        backgroundColor: active ? 'var(--bg-surface-solid)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                      className="inline-flex items-center gap-1 rounded-[2px] px-2 py-1 font-medium transition-colors cursor-pointer"
                    >
                      <Icon className="h-3 w-3" strokeWidth={1.75} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={cycleRayMode}
                title="切换背景转发射线显示强度"
                className="hidden md:inline-flex h-8 items-center gap-1.5 rounded-[3px] border border-[var(--border)] bg-[var(--bg-surface-solid)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span
                  style={{
                    backgroundColor:
                      rayMode === 'paused' ? 'var(--text-muted)' : 'var(--accent)',
                  }}
                  className="h-1.5 w-1.5 rounded-full"
                />
                <span>{RAY_LABELS[rayMode]}</span>
              </button>
            </div>
          </header>
        )}

        <div className="flex flex-1 min-h-0">
          {/* Desktop sidebar */}
          {!isFullscreenFlow && (
            <aside
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                borderColor: 'var(--border)',
              }}
              className="hidden lg:block w-[212px] shrink-0 border-r backdrop-blur-md"
            >
              <div className="sticky top-12 h-[calc(100vh-5.25rem)]">{sidebarContent}</div>
            </aside>
          )}

          {/* Mobile drawer nav */}
          {!isFullscreenFlow && mobileNavOpen && (
            <div className="fixed inset-0 z-50 flex lg:hidden">
              <div
                className="fixed inset-0 bg-black/45"
                onClick={() => setMobileNavOpen(false)}
              />
              <aside
                style={{
                  backgroundColor: 'var(--bg-surface-solid)',
                  borderColor: 'var(--border)',
                }}
                className="relative z-10 h-full w-[240px] border-r"
              >
                {sidebarContent}
              </aside>
            </div>
          )}

          {/* Main area */}
          <main
            className={
              isFullscreenFlow
                ? 'w-full min-w-0 flex-1 px-4 py-4 sm:px-6'
                : 'w-full min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-8'
            }
          >
            {tab === 'overview' && (
              <OverviewPage
                data={overview}
                live={liveTraffic}
                loading={loading}
                onRefresh={() => fetchOverview()}
                onCreateRule={() => openCreateRule()}
                onCreateNode={openCreateNode}
                onNavigate={setTab}
              />
            )}
            {tab === 'rules' && (
              <RulesPage
                rules={rules}
                nodes={nodes}
                ruleLatencies={overview?.rule_latencies ?? []}
                currentRevision={overview?.current_revision}
                loading={loading}
                onCreate={(targetCountry) => openCreateRule(targetCountry)}
                onEdit={openEditRule}
                onManageIxPairs={(focusId = null) => {
                  setIxPairsFocusNodeId(focusId);
                  setIxPairsDrawerOpen(true);
                }}
                onChanged={() => fetchOverview(true)}
                onNotify={notify}
              />
            )}
            {tab === 'nodes' && (
              <NodesPage
                nodes={nodes}
                live={liveTraffic}
                loading={loading}
                onCreate={openCreateNode}
                onEdit={openEditNode}
                onManageLanding={(node) => setLandingNodeId(node.id)}
                onManageIxPairs={(focusId = null) => {
                  setIxPairsFocusNodeId(focusId);
                  setIxPairsDrawerOpen(true);
                }}
                onChanged={() => fetchOverview(true)}
                onNotify={notify}
              />
            )}
            {tab === 'looking_glass' && (
              <LookingGlassPage
                nodes={nodes}
                onCreateNode={openCreateNode}
                onCreateRuleFromProbe={openCreateRuleFromProbe}
                onNotify={notify}
              />
            )}
            {tab === 'topology' && (
              <TopologyPage
                nodes={nodes}
                rules={rules}
                hopLatencies={overview?.hop_latencies ?? []}
                live={liveTraffic}
                onEditRule={openEditRule}
                onEditNode={openEditNode}
                onCreateRule={() => openCreateRule()}
              />
            )}
            {tab === 'flow' && (
              <TrafficFlowPage
                nodes={nodes}
                rules={rules}
                hopLatencies={overview?.hop_latencies ?? []}
                live={liveTraffic}
                mesh={liveMesh}
                fullscreen={fullscreenFlow}
                onToggleFullscreen={() => setFullscreenFlow((prev) => !prev)}
                onEditNode={openEditNode}
                onEditRule={openEditRule}
                onCreateRule={() => openCreateRule()}
                onNavigateNodes={() => setTab('nodes')}
              />
            )}
            {tab === 'telegram' && <TelegramPage onNotify={notify} />}
          </main>
        </div>

        {!isFullscreenFlow && (
          <footer
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              borderColor: 'var(--border)',
            }}
            className="flex h-9 shrink-0 items-center justify-center border-t px-4 text-center text-[12px] tracking-wide text-[var(--text-muted)] backdrop-blur-md"
          >
            Agentic Coding by Gemini 4 Orchestra | Designed by Josh Cheng
          </footer>
        )}
      </div>

      <NodeDrawer
        open={nodeDrawerOpen}
        editing={editingNode}
        allNodes={nodes}
        acmeSettings={acmeSettings}
        onClose={() => setNodeDrawerOpen(false)}
        onSaved={() => fetchOverview(true)}
        onOpenLanding={(node) => {
          setNodeDrawerOpen(false);
          setLandingNodeId(node.id);
        }}
        onNotify={notify}
      />

      <LandingProtocolsDrawer
        open={landingNodeId !== null}
        node={landingNodeId !== null ? nodes.find((n) => n.id === landingNodeId) ?? null : null}
        acmeSettings={acmeSettings}
        onOpenSettings={() => setSettingsOpen(true)}
        onClose={() => setLandingNodeId(null)}
        onChanged={() => fetchOverview(true)}
        onNotify={notify}
      />

      <RuleDrawer
        open={ruleDrawerOpen}
        editing={editingRule}
        prefill={rulePrefill}
        nodes={nodes}
        onClose={() => setRuleDrawerOpen(false)}
        onSaved={() => fetchOverview(true)}
        onOpenIxPairs={(focusId = null) => {
          setIxPairsFocusNodeId(focusId);
          setIxPairsDrawerOpen(true);
        }}
        onNotify={notify}
      />

      <IxPairsDrawer
        open={ixPairsDrawerOpen}
        nodes={nodes}
        rules={rules}
        focusNodeId={ixPairsFocusNodeId}
        onClose={() => setIxPairsDrawerOpen(false)}
        onSaved={() => fetchOverview(true)}
        onNotify={notify}
      />

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        siteSettings={siteSettings}
        onSavedSiteSettings={setSiteSettings}
        acmeSettings={acmeSettings}
        onSavedAcmeSettings={setAcmeSettings}
        themeMode={themeMode}
        onChangeThemeMode={setThemeMode}
        rayMode={rayMode}
        onChangeRayMode={setRayMode}
        onNotify={notify}
      />

      <ToastViewport items={toasts} />
    </div>
  );
}
