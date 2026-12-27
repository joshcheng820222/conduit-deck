import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Compass,
  GitBranch,
  Globe,
  Menu,
  Radio,
  Route,
  Send,
  Server,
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
import {
  ConsoleClock,
  RackRail,
  RayToggle,
  ThemeSegment,
  splitRate,
  type RailNavGroup,
} from './components/shell/ConsoleShell';
import { OverlayPortal, ToastItem, ToastViewport } from './components/ui';
import { formatMbps } from './utils/format';
import { LoginPage } from './pages/LoginPage';
import { EdgePage } from './pages/EdgePage';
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
  | 'edge'
  | 'looking_glass'
  | 'topology'
  | 'flow'
  | 'telegram';

const NAV_GROUPS: RailNavGroup<Tab>[] = [
  {
    id: 'monitor',
    label: 'Monitor · 监控',
    items: [
      { key: 'overview', label: '总览', code: '01', icon: Activity },
      { key: 'flow', label: '实时流量', code: '02', icon: Radio },
      { key: 'topology', label: '链路拓扑', code: '03', icon: GitBranch },
    ],
  },
  {
    id: 'fabric',
    label: 'Fabric · 资源',
    items: [
      { key: 'nodes', label: '节点管理', code: '04', icon: Server },
      { key: 'rules', label: '专线规则', code: '05', icon: Route },
      { key: 'edge', label: '边缘反代', code: '06', icon: Globe },
    ],
  },
  {
    id: 'tools',
    label: 'Tools · 工具',
    items: [
      { key: 'looking_glass', label: 'Looking Glass', code: '07', icon: Compass },
      { key: 'telegram', label: 'Telegram 通知', code: '08', icon: Send },
    ],
  },
];

const NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

const HISTORY_LEN = 40;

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
  const [trafficHistory, setTrafficHistory] = useState<{ down: number; up: number }[]>([]);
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
      setTrafficHistory((prev) =>
        [...prev, { down: res.total_download_bps, up: res.total_upload_bps }].slice(-HISTORY_LEN),
      );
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

  const logout = () => {
    clearToken();
    setAuthed(false);
    setOverview(null);
    setLiveTraffic(null);
    setFullscreenFlow(false);
  };

  const renderNavMeta = (key: Tab) => {
    if (key === 'overview' && offlineNodesCount > 0) {
      return (
        <span
          style={{
            backgroundColor: 'var(--err-soft)',
            color: 'var(--err-soft-fg)',
            borderColor: 'color-mix(in srgb, var(--err) 30%, transparent)',
          }}
          className="inline-flex h-[18px] items-center gap-1 rounded-[var(--r-xs)] border px-1.5 font-mono text-[10px] font-medium"
        >
          <span className="rd-led is-err is-pulse" style={{ width: 5, height: 5 }} />
          {offlineNodesCount} 离线
        </span>
      );
    }
    if (key === 'rules' && overview) {
      return (
        <span className="font-mono text-[10.5px] tabular text-[var(--text-muted)]">
          {overview.total_rules}
        </span>
      );
    }
    if (key === 'nodes' && overview) {
      return (
        <span className="font-mono text-[10.5px] tabular text-[var(--text-muted)]">
          <span className="text-[var(--text-secondary)]">{overview.online_nodes}</span>
          <span className="text-[var(--text-faint)]">/</span>
          {overview.total_nodes}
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
            className="inline-flex h-[18px] items-center rounded-[var(--r-xs)] px-1.5 font-mono text-[9.5px] font-medium tabular"
          >
            {formatMbps(total)}
          </span>
        );
      }
    }
    return null;
  };

  const isFullscreenFlow = tab === 'flow' && fullscreenFlow;
  const activeNav = NAV_ITEMS.find((item) => item.key === tab) ?? NAV_ITEMS[0];
  const activeGroup = NAV_GROUPS.find((g) => g.items.some((i) => i.key === tab)) ?? NAV_GROUPS[0];
  const downBps = liveTraffic?.total_download_bps ?? 0;
  const upBps = liveTraffic?.total_upload_bps ?? 0;
  const [downNum, downUnit] = splitRate(downBps);
  const [upNum, upUnit] = splitRate(upBps);
  const activeFlow = downBps + upBps > 0;
  const fleetTone = !overview || overview.total_nodes === 0
    ? 'is-idle'
    : offlineNodesCount === 0
      ? 'is-ok'
      : offlineNodesCount >= overview.total_nodes
        ? 'is-err'
        : 'is-warn';

  const rail = (onClose?: () => void) => (
    <RackRail
      groups={NAV_GROUPS}
      active={tab}
      onSelect={(key) => {
        setTab(key);
        setMobileNavOpen(false);
      }}
      renderMeta={renderNavMeta}
      siteTitle={siteSettings.site_title}
      logoDataUrl={siteSettings.logo_data_url}
      samples={trafficHistory}
      downBps={downBps}
      upBps={upBps}
      onOpenSettings={() => {
        setSettingsOpen(true);
        setMobileNavOpen(false);
      }}
      onLogout={logout}
      onClose={onClose}
    />
  );

  return (
    <div className="relative min-h-screen">
      <SignalRayBackground theme={resolvedTheme} mode={rayMode} />

      <div className="relative z-10 flex min-h-screen">
        {/* Desktop floating rack rail */}
        {!isFullscreenFlow && (
          <aside className="hidden w-[256px] shrink-0 lg:block">
            <div className="sticky top-0 h-screen p-3 pr-0">
              <div
                className="rd-surface h-full overflow-hidden"
                style={{ borderRadius: 'var(--r-xl)' }}
              >
                {rail()}
              </div>
            </div>
          </aside>
        )}

        {/* Mobile drawer nav */}
        {!isFullscreenFlow && mobileNavOpen && (
          <OverlayPortal>
            <div className="fixed inset-0 z-50 flex lg:hidden">
              <div className="fixed inset-0 rd-scrim" onClick={() => setMobileNavOpen(false)} />
              <aside
                className="relative z-10 m-2 h-[calc(100%-1rem)] w-[272px] overflow-hidden rd-surface"
                style={{
                  borderRadius: 'var(--r-xl)',
                  backgroundColor: 'var(--bg-surface-solid)',
                  animation: 'rd-fade-in 200ms ease',
                }}
              >
                {rail(() => setMobileNavOpen(false))}
              </aside>
            </div>
          </OverlayPortal>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          {/* Glass masthead with live telemetry strip */}
          {!isFullscreenFlow && (
            <header
              className="sticky top-0 z-30 flex h-[60px] shrink-0 items-center justify-between gap-3 px-4 sm:px-6 lg:px-8"
              style={{
                background:
                  'linear-gradient(180deg, color-mix(in srgb, var(--bg-canvas) 88%, transparent) 0%, color-mix(in srgb, var(--bg-canvas) 70%, transparent) 100%)',
                backdropFilter: 'blur(18px) saturate(150%)',
                WebkitBackdropFilter: 'blur(18px) saturate(150%)',
              }}
            >
              <div className="rd-hairline pointer-events-none absolute inset-x-4 bottom-0 sm:inset-x-6 lg:inset-x-8" />

              <div className="flex min-w-0 items-center gap-3">
                <button
                  type="button"
                  onClick={() => setMobileNavOpen(true)}
                  aria-label="打开导航"
                  className="rd-btn-icon lg:hidden"
                >
                  <Menu className="h-4 w-4" strokeWidth={1.75} />
                </button>
                <div className="min-w-0 lg:hidden">
                  <SiteBrand
                    siteTitle={siteSettings.site_title}
                    logoDataUrl={siteSettings.logo_data_url}
                  />
                </div>
                {/* Breadcrumb */}
                <div className="hidden min-w-0 lg:block">
                  <div className="flex items-center gap-2 font-mono text-[9.5px] font-medium uppercase tracking-[0.16em] text-[var(--text-muted)]">
                    <span>{activeGroup.label.split(' · ')[0]}</span>
                    <span className="text-[var(--text-faint)]">/</span>
                    <span className="text-[var(--text-secondary)]">{activeNav.code}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[14px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                    {activeNav.label}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {/* Telemetry readout well */}
                <button
                  type="button"
                  onClick={() => setTab('flow')}
                  title="查看实时流量详情"
                  className="rd-well hidden h-9 items-center gap-0 px-1 sm:inline-flex cursor-pointer transition-[border-color] hover:border-[var(--border-strong)]"
                >
                  <span className="flex items-center gap-2 px-2.5">
                    <span className={`rd-led ${activeFlow ? 'is-ok is-pulse' : 'is-idle'}`} />
                    <span className="font-mono text-[9.5px] tracking-[0.14em] text-[var(--text-muted)]">
                      LIVE
                    </span>
                  </span>
                  <span className="h-4 w-px bg-[var(--border)]" />
                  <span className="flex items-baseline gap-1 px-2.5 whitespace-nowrap">
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">↓</span>
                    <span
                      className="rd-metric text-[13px]"
                      style={{ color: downBps > 0 ? 'var(--ok)' : 'var(--text-secondary)' }}
                    >
                      {downNum}
                    </span>
                    <span className="rd-metric-unit text-[9.5px]">{downUnit}</span>
                  </span>
                  <span className="h-4 w-px bg-[var(--border)]" />
                  <span className="flex items-baseline gap-1 px-2.5 whitespace-nowrap">
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">↑</span>
                    <span
                      className="rd-metric text-[13px]"
                      style={{ color: upBps > 0 ? 'var(--accent-text)' : 'var(--text-secondary)' }}
                    >
                      {upNum}
                    </span>
                    <span className="rd-metric-unit text-[9.5px]">{upUnit}</span>
                  </span>
                  {overview && (
                    <>
                      <span className="hidden h-4 w-px bg-[var(--border)] md:block" />
                      <span className="hidden items-center gap-1.5 px-2.5 md:flex">
                        <span className={`rd-led ${fleetTone}`} style={{ width: 6, height: 6 }} />
                        <span className="font-mono text-[11.5px] tabular text-[var(--text-secondary)]">
                          {overview.online_nodes}
                          <span className="text-[var(--text-faint)]">/{overview.total_nodes}</span>
                        </span>
                        <span className="font-mono text-[9.5px] tracking-[0.1em] text-[var(--text-muted)]">
                          NODES
                        </span>
                      </span>
                    </>
                  )}
                  <span className="hidden h-4 w-px bg-[var(--border)] xl:block" />
                  <span className="hidden px-2.5 xl:inline">
                    <ConsoleClock />
                  </span>
                </button>

                <ThemeSegment
                  themeMode={themeMode}
                  onChange={setThemeMode}
                  showLabels={false}
                  className="hidden sm:inline-flex"
                />

                <span className="hidden md:inline-flex">
                  <RayToggle
                    rayMode={rayMode}
                    label={RAY_LABELS[rayMode]}
                    onCycle={cycleRayMode}
                  />
                </span>
              </div>
            </header>
          )}

          {/* Main area */}
          <main
            className={
              isFullscreenFlow
                ? 'w-full min-w-0 flex-1 px-4 py-4 sm:px-6'
                : 'mx-auto w-full min-w-0 max-w-[1720px] flex-1 px-4 pb-10 pt-6 sm:px-6 lg:px-8 lg:pt-7'
            }
          >
            <div key={tab} style={{ animation: 'rd-fade-in 260ms ease' }}>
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
                targetNodeVersion={overview?.target_node_version}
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
            {tab === 'edge' && (
              <EdgePage
                nodes={nodes}
                acmeSettings={acmeSettings}
                onNodesChanged={() => fetchOverview(true)}
                onOpenSettings={() => setSettingsOpen(true)}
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
            </div>
          </main>

          {!isFullscreenFlow && (
            <footer className="relative mx-auto flex w-full max-w-[1720px] shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-1 px-4 pb-5 pt-4 sm:px-6 lg:px-8">
              <div className="rd-hairline absolute inset-x-4 top-0 sm:inset-x-6 lg:inset-x-8" />
              <span className="flex items-center gap-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-[var(--text-faint)]">
                <span className={`rd-led ${fleetTone}`} style={{ width: 5, height: 5 }} />
                ConduitDeck · Relay Control Plane
              </span>
              <span className="text-[11.5px] tracking-wide text-[var(--text-muted)]">
                Agentic Coding by Gemini 4 Orchestra | Designed by Josh Cheng
              </span>
            </footer>
          )}
        </div>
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
        rules={rules}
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
