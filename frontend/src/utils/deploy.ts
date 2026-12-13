import type { IpStack, NodeRole, NodeView, ProxyProtocol } from '../api/types';

export function nodeServiceName(role: NodeRole): string {
  switch (role) {
    case 'entry':
      return 'conduit-deck-entry';
    case 'exit':
      return 'conduit-deck-exit';
    case 'relay':
      return 'conduit-deck-relay';
    case 'egress':
      return 'conduit-deck-egress';
    case 'landing':
      return 'conduit-deck-landing';
    case 'overseas_direct':
      return 'conduit-deck-overseas-direct';
  }
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildProxyUrl(
  protocol: ProxyProtocol,
  host: string,
  portStr: string,
  username: string,
  password: string,
): string | null {
  const cleanHost = host.trim();
  const port = Number(portStr.trim());
  if (!cleanHost || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const scheme = protocol === 'http' ? 'http' : 'socks5h';
  const formattedHost =
    cleanHost.includes(':') && !cleanHost.startsWith('[')
      ? `[${cleanHost}]`
      : cleanHost;
  const cleanUser = username.trim();
  let auth = '';
  if (cleanUser && password) {
    auth = `${encodeURIComponent(cleanUser)}:${encodeURIComponent(password)}@`;
  } else if (cleanUser) {
    auth = `${encodeURIComponent(cleanUser)}@`;
  } else if (password) {
    auth = `:${encodeURIComponent(password)}@`;
  }
  return `${scheme}://${auth}${formattedHost}:${port}`;
}

export interface DeploySnippetOptions {
  token: string;
  role: NodeRole;
  ipStack?: IpStack;
  isPoIntranet: boolean;
  proxyProtocol: ProxyProtocol;
  proxyHost: string;
  proxyPort: string;
  proxyUsername: string;
  proxyPassword: string;
  disableTerminal?: boolean;
  origin?: string;
}

function listenArgsForStack(ipStack: IpStack = 'ipv4'): string {
  switch (ipStack) {
    case 'ipv6':
      return ' --listen "" --listen6 "::"';
    case 'dual':
      return ' --listen "0.0.0.0" --listen6 "::"';
    default:
      return '';
  }
}

export function buildNodeDeploySnippet(opts: DeploySnippetOptions): string {
  const panelOrigin =
    opts.origin ??
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'https://conduit.example.com');
  const serviceName = nodeServiceName(opts.role);
  const listenArgs = listenArgsForStack(opts.ipStack);
  const termArg = opts.disableTerminal ? ' --disable-terminal' : '';
  const activeProxyUrl = opts.isPoIntranet
    ? buildProxyUrl(
        opts.proxyProtocol,
        opts.proxyHost,
        opts.proxyPort,
        opts.proxyUsername,
        opts.proxyPassword,
      )
    : null;

  if (activeProxyUrl) {
    return [
      `export CONTROL_PROXY=${shellSingleQuote(activeProxyUrl)}`,
      `curl -fsSL --proxy "$CONTROL_PROXY" "${panelOrigin}/install.sh" | bash -s -- -u "${panelOrigin}" -t "${opts.token}" -s "${serviceName}" --proxy "$CONTROL_PROXY"${listenArgs}${termArg}`,
    ].join('\n');
  }
  return `curl -fsSL "${panelOrigin}/install.sh" | bash -s -- -u "${panelOrigin}" -t "${opts.token}" -s "${serviceName}"${listenArgs}${termArg}`;
}

export function buildNodeViewDeploySnippet(
  node: NodeView,
  origin?: string,
): string {
  return buildNodeDeploySnippet({
    token: node.token,
    role: node.role,
    ipStack: node.ip_stack,
    isPoIntranet: node.is_po_intranet,
    proxyProtocol: node.proxy_protocol || 'socks5',
    proxyHost: node.proxy_host || '',
    proxyPort: node.proxy_port ? String(node.proxy_port) : '',
    proxyUsername: node.proxy_username || '',
    proxyPassword: node.proxy_password || '',
    disableTerminal: Boolean(node.disable_terminal),
    origin,
  });
}

export function buildNodeUninstallSnippet(role: NodeRole): string {
  const serviceName = nodeServiceName(role);
  return `systemctl disable --now ${serviceName} 2>/dev/null || true; rm -f /etc/systemd/system/${serviceName}.service; rm -rf /opt/${serviceName}; systemctl daemon-reload`;
}
