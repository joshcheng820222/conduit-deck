import React, { useEffect, useState } from 'react';
import { RefreshCw, Terminal } from 'lucide-react';
import { api } from '../api/client';
import type {
  CreateNodePayload,
  IpStack,
  NodeRole,
  NodeView,
  ProxyProtocol,
} from '../api/types';
import { Badge, ConfirmDialog, CopyButton, Drawer } from './ui';
import {
  buildNodeDeploySnippet,
  buildNodeUninstallSnippet,
  buildProxyUrl,
  nodeServiceName,
} from '../utils/deploy';

interface NodeDrawerProps {
  open: boolean;
  editing: NodeView | null;
  onClose: () => void;
  onSaved: (node: NodeView) => void;
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

const ROLE_OPTIONS: { value: NodeRole; label: string; hint: string }[] = [
  { value: 'entry', label: '前置入口', hint: '面向公网接收客户端连接' },
  { value: 'exit', label: 'IX 出口', hint: '通过专线接收前置流量并出站' },
  { value: 'relay', label: '通用节点', hint: '单机直连或接出口节点' },
  { value: 'egress', label: '出口', hint: '独立落地机，可接在通用或 IX 之后' },
];

const IP_STACK_OPTIONS: { value: IpStack; label: string; hint: string }[] = [
  { value: 'ipv4', label: '仅 IPv4', hint: '监听 0.0.0.0' },
  { value: 'ipv6', label: '仅 IPv6', hint: '监听 :: (V6 单栈)' },
  { value: 'dual', label: '双栈 (v4+v6)', hint: '同时监听 0.0.0.0 与 ::' },
];

export function NodeDrawer({
  open,
  editing,
  onClose,
  onSaved,
  onNotify,
}: NodeDrawerProps) {
  const [name, setName] = useState('');
  const [role, setRole] = useState<NodeRole>('entry');
  const [ipStack, setIpStack] = useState<IpStack>('ipv4');
  const [publicIp, setPublicIp] = useState('');
  const [privateIp, setPrivateIp] = useState('');
  const [region, setRegion] = useState('');
  const [lineTag, setLineTag] = useState('');
  const [portRange, setPortRange] = useState('10000-60000');
  const [remark, setRemark] = useState('');

  const [isPoIntranet, setIsPoIntranet] = useState(false);
  const [proxyProtocol, setProxyProtocol] = useState<ProxyProtocol>('socks5');
  const [proxyHost, setProxyHost] = useState('');
  const [proxyPort, setProxyPort] = useState('1080');
  const [proxyUsername, setProxyUsername] = useState('');
  const [proxyPassword, setProxyPassword] = useState('');
  const [disableTerminal, setDisableTerminal] = useState(false);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [localNode, setLocalNode] = useState<NodeView | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setLocalNode(editing);
    if (editing) {
      setName(editing.name);
      setRole(editing.role);
      setIpStack(editing.ip_stack || 'ipv4');
      setPublicIp(editing.public_ip);
      setPrivateIp(editing.private_ip);
      setRegion(editing.region);
      setLineTag(editing.line_tag);
      setPortRange(editing.port_range || '10000-60000');
      setRemark(editing.remark);
      setIsPoIntranet(editing.is_po_intranet);
      setProxyProtocol(editing.proxy_protocol || 'socks5');
      setProxyHost(editing.proxy_host || '');
      setProxyPort(
        editing.proxy_port
          ? String(editing.proxy_port)
          : editing.proxy_protocol === 'http'
            ? '8080'
            : '1080',
      );
      setProxyUsername(editing.proxy_username || '');
      setProxyPassword(editing.proxy_password || '');
      setDisableTerminal(Boolean(editing.disable_terminal));
    } else {
      setName('');
      setRole('entry');
      setIpStack('ipv4');
      setPublicIp('');
      setPrivateIp('');
      setRegion('');
      setLineTag('');
      setPortRange('10000-60000');
      setRemark('');
      setIsPoIntranet(false);
      setProxyProtocol('socks5');
      setProxyHost('');
      setProxyPort('1080');
      setProxyUsername('');
      setProxyPassword('');
      setDisableTerminal(false);
    }
  }, [open, editing]);

  const serviceName = nodeServiceName(role);

  const activeProxyUrl = isPoIntranet
    ? buildProxyUrl(proxyProtocol, proxyHost, proxyPort, proxyUsername, proxyPassword)
    : null;

  const deploySnippet = localNode
    ? buildNodeDeploySnippet({
        token: localNode.token,
        role,
        ipStack,
        isPoIntranet,
        proxyProtocol,
        proxyHost,
        proxyPort,
        proxyUsername,
        proxyPassword,
        disableTerminal,
      })
    : '';
  const uninstallSnippet = buildNodeUninstallSnippet(role);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('请填写节点名称');
      return;
    }

    let finalPort: number | null = null;
    if (isPoIntranet) {
      if (proxyProtocol !== 'socks5' && proxyProtocol !== 'http') {
        setError('请选择代理协议（SOCKS5 或 HTTP）');
        return;
      }
      const cleanHost = proxyHost.trim();
      if (!cleanHost || /\s/.test(cleanHost)) {
        setError('请填写有效的代理服务器 IP / 域名');
        return;
      }
      const parsedPort = Number(proxyPort.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setError('代理端口必须在 1–65535 之间');
        return;
      }
      finalPort = parsedPort;
    }

    const payload: CreateNodePayload = {
      name: name.trim(),
      role,
      ip_stack: ipStack,
      public_ip: publicIp.trim(),
      private_ip: privateIp.trim(),
      region: region.trim(),
      line_tag: lineTag.trim(),
      port_range: portRange.trim() || '10000-60000',
      remark: remark.trim(),
      is_po_intranet: isPoIntranet,
      proxy_protocol: isPoIntranet ? proxyProtocol : '',
      proxy_host: isPoIntranet ? proxyHost.trim() : '',
      proxy_port: isPoIntranet ? finalPort : null,
      proxy_username: isPoIntranet ? proxyUsername.trim() : '',
      proxy_password: isPoIntranet ? proxyPassword : '',
      disable_terminal: disableTerminal,
    };

    setSaving(true);
    try {
      const targetNode = editing ?? localNode;
      const saved = targetNode
        ? await api.updateNode(targetNode.id, payload)
        : await api.createNode(payload);
      setLocalNode(saved);
      onSaved(saved);
      if (targetNode) {
        onNotify('ok', '节点已更新');
        onClose();
      } else {
        onNotify('ok', '节点已创建，请复制下方启动命令到目标服务器执行');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleRotateToken = async () => {
    if (!localNode) return;
    setRotating(true);
    try {
      const updated = await api.rotateNodeToken(localNode.id);
      setLocalNode(updated);
      onSaved(updated);
      onNotify('ok', '节点 Token 已轮换，请同步更新节点启动配置');
      setConfirmRotate(false);
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '轮换失败');
    } finally {
      setRotating(false);
    }
  };

  const activeNode = editing ?? localNode;

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        title={activeNode ? `编辑节点 · ${activeNode.name}` : '添加转发节点'}
        subtitle={
          activeNode
            ? `修改节点地址、角色或管理代理配置会实时同步；更新代理后需重新执行安装命令或修改 /opt/${serviceName}/env.sh`
            : '创建后下方会生成一键安装命令；不同角色使用独立 systemd 服务名，支持同机共存'
        }
        footer={
          <>
            <button type="button" className="rd-btn-secondary" onClick={onClose}>
              {!editing && localNode ? '完成关闭' : '取消'}
            </button>
            <button
              type="submit"
              form="node-form"
              className="rd-btn-primary"
              disabled={saving}
            >
              {saving ? '保存中...' : activeNode ? '保存修改' : '创建节点'}
            </button>
          </>
        }
      >
        <form id="node-form" onSubmit={handleSubmit} className="space-y-5">
          {error && (
            <div
              style={{
                backgroundColor: 'var(--err-soft)',
                color: 'var(--err-soft-fg)',
                borderColor: 'var(--err)',
              }}
              className="rounded-md border px-3 py-2 text-[13px]"
            >
              {error}
            </div>
          )}

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
              节点角色
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {ROLE_OPTIONS.map((opt) => {
                const active = role === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setRole(opt.value)}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                    }}
                    className="rounded-md border px-3 py-2 text-left transition-colors cursor-pointer"
                  >
                    <div className="text-[13px] font-medium">{opt.label}</div>
                    <div className="mt-0.5 text-[11px] opacity-80">{opt.hint}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1.5">
              监听协议栈（联动生成安装脚本监听参数）
            </label>
            <div className="grid grid-cols-3 gap-2">
              {IP_STACK_OPTIONS.map((opt) => {
                const active = ipStack === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setIpStack(opt.value)}
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--accent-soft-fg)' : 'var(--text-primary)',
                    }}
                    className="rounded-md border px-3 py-2 text-left transition-colors cursor-pointer"
                  >
                    <div className="text-[13px] font-medium">{opt.label}</div>
                    <div className="mt-0.5 text-[11px] opacity-80">{opt.hint}</div>
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              {ipStack === 'ipv6'
                ? '安装脚本将自动传入 --listen "" --listen6 "::"，只监听 IPv6；若填写含 : 的 IPv6 地址会自动切到此项。'
                : ipStack === 'dual'
                  ? '安装脚本将同时传入 --listen "0.0.0.0" --listen6 "::"，双栈并发监听（node 已启用 IPV6_V6ONLY，不会端口冲突）。'
                  : '安装脚本仅启用 IPv4 0.0.0.0 监听；如服务器为纯 V6 节点，请改选「仅 IPv6」或「双栈」。'}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                节点名称
              </label>
              <input
                className="rd-input"
                placeholder="例如 深圳移动前置 / HK-IX"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                端口分配范围
              </label>
              <input
                className="rd-input font-mono"
                placeholder="10000-60000"
                value={portRange}
                onChange={(e) => setPortRange(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                公网接入 IP
              </label>
              <input
                className="rd-input font-mono"
                placeholder={
                  ipStack === 'ipv6'
                    ? '例如 240e:96c:7100::5f'
                    : ipStack === 'dual'
                      ? '填写域名、IPv4 或 IPv6'
                      : '前置供外部连接，可填域名或 IP'
                }
                value={publicIp}
                onChange={(e) => {
                  const val = e.target.value;
                  setPublicIp(val);
                  if (!editing && !localNode && val.includes(':') && ipStack === 'ipv4') {
                    setIpStack('ipv6');
                  }
                }}
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                内网 / 专线互通 IP
              </label>
              <input
                className="rd-input font-mono"
                placeholder="IX 专线内网 IP (优先用于两跳互联)"
                value={privateIp}
                onChange={(e) => setPrivateIp(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                地区
              </label>
              <input
                className="rd-input"
                placeholder="例如 HK / SZ / JP"
                value={region}
                onChange={(e) => setRegion(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
                线路标签
              </label>
              <input
                className="rd-input"
                placeholder="例如 IEPL / HKIX / BGP"
                value={lineTag}
                onChange={(e) => setLineTag(e.target.value)}
              />
            </div>
          </div>

          {/* PO Intranet Control-Plane Proxy Settings */}
          <div
            style={{
              borderColor: isPoIntranet ? 'var(--accent)' : 'var(--border)',
              backgroundColor: 'var(--bg-canvas)',
            }}
            className="rounded-md border p-3.5 space-y-3"
          >
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={isPoIntranet}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setIsPoIntranet(checked);
                  if (checked) {
                    if (!proxyProtocol) setProxyProtocol('socks5');
                    if (!proxyPort.trim()) {
                      setProxyPort(proxyProtocol === 'http' ? '8080' : '1080');
                    }
                  }
                }}
                className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              />
              <span>
                <span className="block text-[12.5px] font-semibold text-[var(--text-primary)]">
                  是否为 PO 内网机（无外网，需经代理上报管理）
                </span>
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  适用于无法直连公网面板的内网前置机，通过正向代理与面板通信并生成 env.sh 持久化配置。
                </span>
              </span>
            </label>

            {isPoIntranet && (
              <div className="space-y-3 pt-1">
                <div>
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                    代理协议
                  </label>
                  <select
                    className="rd-input"
                    value={proxyProtocol || 'socks5'}
                    onChange={(e) => {
                      const nextProto = e.target.value as ProxyProtocol;
                      setProxyProtocol(nextProto);
                      if (!proxyPort.trim() || proxyPort === '1080' || proxyPort === '8080') {
                        setProxyPort(nextProto === 'http' ? '8080' : '1080');
                      }
                    }}
                  >
                    <option value="socks5">SOCKS5（推荐，远程 DNS 解析）</option>
                    <option value="http">HTTP 代理（CONNECT 隧道）</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                    代理服务器 IP / 端口
                  </label>
                  <div className="flex items-center gap-2.5">
                    <input
                      className="rd-input min-w-0 flex-1 font-mono"
                      placeholder="例如 43.135.88.125"
                      value={proxyHost}
                      onChange={(e) => setProxyHost(e.target.value)}
                    />
                    <input
                      type="number"
                      className="rd-input w-28 shrink-0 font-mono"
                      placeholder="1080"
                      value={proxyPort}
                      onChange={(e) => setProxyPort(e.target.value)}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      用户名（可选）
                    </label>
                    <input
                      className="rd-input font-mono"
                      placeholder="无认证可留空"
                      value={proxyUsername}
                      onChange={(e) => setProxyUsername(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                      密码（可选）
                    </label>
                    <input
                      type="password"
                      className="rd-input font-mono"
                      placeholder="无认证可留空"
                      value={proxyPassword}
                      onChange={(e) => setProxyPassword(e.target.value)}
                    />
                  </div>
                </div>

                <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  <code className="font-mono">install.sh</code> 会自动写入{' '}
                  <code className="font-mono">{`/opt/${serviceName}/env.sh`}</code>；仅节点状态上报与 WebSocket 配置同步走此代理，专线转发流量不受影响。若使用 Shadowsocks (SS)，可先在本机运行{' '}
                  <code className="font-mono">sslocal</code> 暴露本地 SOCKS5 端口后，此处协议选 SOCKS5 并填写{' '}
                  <code className="font-mono">127.0.0.1</code> 与本地端口。
                </p>
              </div>
            )}
          </div>

          {/* Security Hardening: Disable Remote Terminal */}
          <div
            style={{
              borderColor: disableTerminal ? 'var(--warn)' : 'var(--border)',
              backgroundColor: 'var(--bg-canvas)',
            }}
            className="rounded-md border p-3.5"
          >
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={disableTerminal}
                onChange={(e) => setDisableTerminal(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              />
              <span>
                <span className="block text-[12.5px] font-semibold text-[var(--text-primary)]">
                  禁用远程 Web 终端（DISABLE_TERMINAL 安全隔离）
                </span>
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  开启后安装命令将附加 <code className="font-mono">--disable-terminal</code>，节点端彻底拒绝创建 PTY Shell，仅保留零拷贝转发与 TCP/UDP 探测；后续升级需经 SSH 手动执行。
                </span>
              </span>
            </label>
          </div>

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              备注
            </label>
            <input
              className="rd-input"
              placeholder="可选：机房 / 运营商 / 路由说明"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
            />
          </div>

          {localNode && (
            <div
              style={{ borderColor: 'var(--border)' }}
              className="space-y-4 border-t pt-4"
            >
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    上报网卡 IPv4（供规则按出站 IP 精确绑定）
                  </span>
                  <Badge tone={localNode.online ? 'ok' : 'neutral'}>
                    {localNode.online ? '在线上报中' : '离线'}
                  </Badge>
                </div>
                {localNode.interfaces.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {localNode.interfaces.map((iface) => (
                      <span
                        key={`${iface.name}-${iface.ipv4}`}
                        style={{
                          backgroundColor: 'var(--bg-muted)',
                          borderColor: 'var(--border)',
                        }}
                        className="inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[12px] font-mono"
                      >
                        <span className="text-[var(--text-muted)]">{iface.name}</span>
                        <span className="text-[var(--text-primary)]">{iface.ipv4}</span>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-[12px] text-[var(--text-muted)]">
                    节点尚未上报网卡信息，上线后会自动列在这里。
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                    <Terminal className="h-3.5 w-3.5" strokeWidth={1.75} />
                    节点启动命令{activeProxyUrl ? '（含 PO 内网管理代理）' : ''}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setConfirmRotate(true)}
                      className="inline-flex items-center gap-1 rounded px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" strokeWidth={1.75} />
                      轮换 Token
                    </button>
                    <CopyButton value={deploySnippet} label="复制命令" />
                  </div>
                </div>
                <pre
                  style={{
                    backgroundColor: 'var(--bg-muted)',
                    borderColor: 'var(--border)',
                  }}
                  className="overflow-x-auto rounded-md border p-3 text-[12px] leading-relaxed font-mono text-[var(--text-primary)]"
                >
                  {deploySnippet}
                </pre>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    节点卸载命令（{serviceName}）
                  </span>
                  <CopyButton value={uninstallSnippet} label="复制卸载命令" />
                </div>
                <pre
                  style={{
                    backgroundColor: 'var(--bg-muted)',
                    borderColor: 'var(--border)',
                  }}
                  className="overflow-x-auto rounded-md border p-3 text-[12px] leading-relaxed font-mono text-[var(--text-primary)]"
                >
                  {uninstallSnippet}
                </pre>
                <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                  纯本地清理，适用于无外网 PO 内网节点；仅移除 <code>{serviceName}</code>（<code>/opt/{serviceName}</code>），不影响同机其他角色。
                </p>
              </div>
            </div>
          )}
        </form>
      </Drawer>

      <ConfirmDialog
        open={confirmRotate}
        title="轮换节点 Token？"
        description="轮换后旧 Token 将立刻失效，原运行中的节点需要更新 NODE_TOKEN 并重启才能继续拉取新配置。"
        confirmLabel="确认轮换"
        danger={false}
        busy={rotating}
        onConfirm={handleRotateToken}
        onCancel={() => setConfirmRotate(false)}
      />
    </>
  );
}
