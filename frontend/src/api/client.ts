import type {
  AcmeSettingsView,
  BatchCreateRulesResponse,
  BatchRuleOperationPayload,
  BatchRuleOperationResponse,
  CreateEdgeSitePayload,
  CreateNodePayload,
  CreateRulePayload,
  EdgeNodeUpdateResponse,
  EdgeOverviewResponse,
  EdgeSiteView,
  EdgeTlsCertView,
  EdgeWafEvent,
  ForwardRule,
  IssueEdgeCertPayload,
  IxNodePair,
  IxPairsResponse,
  LandingActionResult,
  LandingDeployBatchRequest,
  LandingNodeStateResponse,
  LandingServiceControlRequest,
  LandingUninstallRequest,
  LandingUpdateRequest,
  LandingWgPeerRequest,
  LatencyHistoryResponse,
  LiveMeshSnapshotResponse,
  LiveTrafficResponse,
  LookingGlassRequest,
  LookingGlassResponse,
  McpSettingsView,
  NodeView,
  OverviewResponse,
  RuleDiagResponse,
  SiteSettingsView,
  TcpTuningConfig,
  TcpTuningResult,
  TelegramSettingsView,
  TestTelegramPayload,
  UpdateAcmeSettingsPayload,
  UpdateMcpSettingsPayload,
  UpdateNodeEdgePayload,
  UpdateTelegramSettingsPayload,
  UpgradeNodeResponse,
  UploadEdgeCertPayload,
} from './types';

const TOKEN_KEY = 'conduit_deck_jwt';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const resp = await fetch(`/api/v1${path}`, { ...init, headers });
  if (resp.status === 401 && path !== '/auth/login') {
    clearToken();
    window.dispatchEvent(new Event('rd-unauthorized'));
  }

  const text = await resp.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!resp.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `请求失败 (HTTP ${resp.status})`;
    throw new ApiError(resp.status, msg);
  }

  return data as T;
}

export const api = {
  login(password: string) {
    return request<{ token: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  },
  changePassword(current_password: string, new_password: string) {
    return request<{ ok: boolean }>('/auth/password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    });
  },
  overview() {
    return request<OverviewResponse>('/overview');
  },
  liveTraffic() {
    return request<LiveTrafficResponse>('/traffic/live');
  },
  liveMesh() {
    return request<LiveMeshSnapshotResponse>('/traffic/mesh');
  },
  latencyHistory(params?: { window_secs?: number; rule_id?: number; node_id?: number }) {
    const search = new URLSearchParams();
    if (params?.window_secs !== undefined) {
      search.set('window_secs', String(params.window_secs));
    }
    if (params?.rule_id !== undefined) {
      search.set('rule_id', String(params.rule_id));
    }
    if (params?.node_id !== undefined) {
      search.set('node_id', String(params.node_id));
    }
    const qs = search.toString();
    return request<LatencyHistoryResponse>(qs ? `/latency/history?${qs}` : '/latency/history');
  },
  listNodes() {
    return request<NodeView[]>('/nodes');
  },
  createNode(payload: CreateNodePayload) {
    return request<NodeView>('/nodes', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  updateNode(id: number, payload: Partial<CreateNodePayload>) {
    return request<NodeView>(`/nodes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  deleteNode(id: number) {
    return request<{ ok: boolean }>(`/nodes/${id}`, { method: 'DELETE' });
  },
  listIxPairs() {
    return request<IxPairsResponse>('/ix-pairs');
  },
  updateIxPairs(pairs: IxNodePair[]) {
    return request<IxPairsResponse>('/ix-pairs', {
      method: 'PUT',
      body: JSON.stringify({ pairs }),
    });
  },
  rotateNodeToken(id: number) {
    return request<NodeView>(`/nodes/${id}/rotate-token`, { method: 'POST' });
  },
  upgradeNode(id: number, panelUrl = window.location.origin) {
    return request<UpgradeNodeResponse>(`/nodes/${id}/upgrade`, {
      method: 'POST',
      body: JSON.stringify({ panel_url: panelUrl }),
    });
  },
  applyNodeTcpTuning(id: number, tuning: TcpTuningConfig) {
    return request<TcpTuningResult>(`/nodes/${id}/tcp-tuning`, {
      method: 'POST',
      body: JSON.stringify(tuning),
    });
  },
  getNodeLanding(id: number) {
    return request<LandingNodeStateResponse>(`/nodes/${id}/landing`);
  },
  deployNodeLanding(id: number, payload: LandingDeployBatchRequest) {
    return request<LandingActionResult>(`/nodes/${id}/landing/deploy`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  controlNodeLandingService(id: number, payload: LandingServiceControlRequest) {
    return request<LandingActionResult>(`/nodes/${id}/landing/service`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  uninstallNodeLanding(id: number, payload: LandingUninstallRequest) {
    return request<LandingActionResult>(`/nodes/${id}/landing/uninstall`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  updateNodeLanding(id: number, payload: LandingUpdateRequest) {
    return request<LandingActionResult>(`/nodes/${id}/landing/update`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  renewNodeAnytlsCert(id: number) {
    return request<LandingActionResult>(`/nodes/${id}/landing/anytls/renew`, {
      method: 'POST',
    });
  },
  addNodeLandingWgPeer(id: number, payload: LandingWgPeerRequest) {
    return request<LandingActionResult>(`/nodes/${id}/landing/wg/peers`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  delNodeLandingWgPeer(id: number, peerName: string) {
    return request<LandingActionResult>(
      `/nodes/${id}/landing/wg/peers/${encodeURIComponent(peerName)}`,
      { method: 'DELETE' },
    );
  },
  listRules() {
    return request<ForwardRule[]>('/rules');
  },
  createRule(payload: CreateRulePayload) {
    return request<ForwardRule>('/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  batchCreateRules(rules: CreateRulePayload[]) {
    return request<BatchCreateRulesResponse>('/rules/batch-create', {
      method: 'POST',
      body: JSON.stringify({ rules }),
    });
  },
  batchRules(payload: BatchRuleOperationPayload) {
    return request<BatchRuleOperationResponse>('/rules/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  batchDiagnoseRules(rule_ids: number[]) {
    return request<RuleDiagResponse[]>('/rules/batch-diagnose', {
      method: 'POST',
      body: JSON.stringify({ rule_ids }),
    });
  },
  updateRule(id: number, payload: Partial<CreateRulePayload>) {
    return request<ForwardRule>(`/rules/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  deleteRule(id: number) {
    return request<{ ok: boolean }>(`/rules/${id}`, { method: 'DELETE' });
  },
  toggleRule(id: number) {
    return request<ForwardRule>(`/rules/${id}/toggle`, { method: 'POST' });
  },
  diagnoseRule(id: number) {
    return request<RuleDiagResponse>(`/rules/${id}/diagnose`, { method: 'POST' });
  },
  lookingGlassProbe(payload: LookingGlassRequest) {
    return request<LookingGlassResponse>('/looking-glass/probe', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  getTelegramSettings() {
    return request<TelegramSettingsView>('/notifications/telegram');
  },
  updateTelegramSettings(payload: UpdateTelegramSettingsPayload) {
    return request<TelegramSettingsView>('/notifications/telegram', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  testTelegram(payload: TestTelegramPayload) {
    return request<TelegramSettingsView>('/notifications/telegram/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  sendTelegramReportNow() {
    return request<TelegramSettingsView>('/notifications/telegram/report-now', {
      method: 'POST',
    });
  },
  getSiteSettings() {
    return request<SiteSettingsView>('/settings/site');
  },
  updateSiteSettings(payload: SiteSettingsView) {
    return request<SiteSettingsView>('/settings/site', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  getAcmeSettings() {
    return request<AcmeSettingsView>('/settings/acme');
  },
  updateAcmeSettings(payload: UpdateAcmeSettingsPayload) {
    return request<AcmeSettingsView>('/settings/acme', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  getMcpSettings() {
    return request<McpSettingsView>('/settings/mcp');
  },
  updateMcpSettings(payload: UpdateMcpSettingsPayload) {
    return request<McpSettingsView>('/settings/mcp', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  rotateMcpToken() {
    return request<McpSettingsView>('/settings/mcp/rotate-token', {
      method: 'POST',
    });
  },
  edgeOverview() {
    return request<EdgeOverviewResponse>('/edge/overview');
  },
  listEdgeSites() {
    return request<EdgeSiteView[]>('/edge/sites');
  },
  createEdgeSite(payload: CreateEdgeSitePayload) {
    return request<EdgeSiteView>('/edge/sites', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  updateEdgeSite(id: number, payload: CreateEdgeSitePayload) {
    return request<EdgeSiteView>(`/edge/sites/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  toggleEdgeSite(id: number) {
    return request<EdgeSiteView>(`/edge/sites/${id}/toggle`, {
      method: 'POST',
    });
  },
  deleteEdgeSite(id: number) {
    return request<{ ok: boolean }>(`/edge/sites/${id}`, {
      method: 'DELETE',
    });
  },
  syncEdgeSiteDns(id: number) {
    return request<EdgeSiteView>(`/edge/sites/${id}/sync-dns`, {
      method: 'POST',
    });
  },
  listEdgeCerts() {
    return request<EdgeTlsCertView[]>('/edge/certs');
  },
  issueEdgeCert(payload: IssueEdgeCertPayload) {
    return request<EdgeTlsCertView>('/edge/certs/issue', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  uploadEdgeCert(payload: UploadEdgeCertPayload) {
    return request<EdgeTlsCertView>('/edge/certs/manual', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  renewEdgeCert(id: number) {
    return request<EdgeTlsCertView>(`/edge/certs/${id}/renew`, {
      method: 'POST',
    });
  },
  deleteEdgeCert(id: number) {
    return request<{ ok: boolean }>(`/edge/certs/${id}`, {
      method: 'DELETE',
    });
  },
  updateEdgeNode(id: number, payload: UpdateNodeEdgePayload) {
    return request<EdgeNodeUpdateResponse>(`/edge/nodes/${id}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  listEdgeWafEvents(params?: { site_id?: number; limit?: number }) {
    const q = new URLSearchParams();
    if (params?.site_id) q.set('site_id', String(params.site_id));
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request<EdgeWafEvent[]>(`/edge/waf/events${qs ? `?${qs}` : ''}`);
  },
  clearEdgeWafEvents(site_id?: number) {
    const qs = site_id ? `?site_id=${site_id}` : '';
    return request<{ ok: boolean }>(`/edge/waf/events/clear${qs}`, {
      method: 'POST',
    });
  },
};
