import type { LandingProtocolDetail, LandingProtocolKind, Protocol } from '../api/types';
import { isAcmeCertMode } from './acmeProviders';

export interface LandingProtocolMeta {
  kind: LandingProtocolKind;
  label: string;
  shortLabel: string;
  defaultPort: number;
  transport: Protocol;
  badgeClass: string;
  summary: string;
}

export const LANDING_PROTOCOL_META: Record<LandingProtocolKind, LandingProtocolMeta> = {
  ss: {
    kind: 'ss',
    label: 'Shadowsocks / SS2022',
    shortLabel: 'SS',
    defaultPort: 8388,
    transport: 'tcp_udp',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    summary: 'ss-rust 原生高性能服务端（支持 SS2022 & AEAD + TCP/UDP）',
  },
  socks: {
    kind: 'socks',
    label: 'SOCKS5 代理',
    shortLabel: 'SOCKS5',
    defaultPort: 1080,
    transport: 'tcp_udp',
    badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    summary: '强制用户名密码认证的 RFC 1929 SOCKS5 TCP/UDP 落地',
  },
  snell: {
    kind: 'snell',
    label: 'Snell v6/v5',
    shortLabel: 'Snell',
    defaultPort: 18443,
    transport: 'tcp',
    badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
    summary: 'Surge 专属低特征轻量协议（支持 Snell v6 / v5，TCP+UDP）',
  },
  anytls: {
    kind: 'anytls',
    label: 'AnyTLS',
    shortLabel: 'AnyTLS',
    defaultPort: 8443,
    transport: 'tcp',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    summary: '标准 TLS 指纹伪装落地协议（支持自签指纹与 Surge / Clash / sing-box）',
  },
  wg: {
    kind: 'wg',
    label: 'WireGuard',
    shortLabel: 'WG',
    defaultPort: 51820,
    transport: 'udp',
    badgeClass: 'bg-amber-50 text-amber-700 border-amber-200',
    summary: '多 Peer IPv4/IPv6 双栈 WireGuard（Kernel / BoringTun 隔离实例）',
  },
};

export const LANDING_PROTOCOL_ORDER: LandingProtocolKind[] = [
  'ss',
  'snell',
  'anytls',
  'socks',
  'wg',
];

export const SS_CIPHERS: string[] = [
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  '2022-blake3-chacha20-poly1305',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
];

export function recommendedRuleProtocolForLanding(
  kind?: LandingProtocolKind | null,
): Protocol {
  if (!kind) return 'tcp_udp';
  switch (kind) {
    case 'wg':
      return 'udp';
    case 'snell':
    case 'anytls':
      return 'tcp';
    case 'ss':
    case 'socks':
    default:
      return 'tcp_udp';
  }
}

export function formatHostForUri(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) return '';
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function encodeBase64UrlNoPad(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function escapeYaml(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export interface LandingClientConfigs {
  uri?: string;
  surge?: string;
  clash?: string;
  singbox?: string;
  wgPeers?: Array<{
    name: string;
    ipv4: string;
    ipv6: string;
    conf: string;
  }>;
}

export function rewriteWgEndpoint(conf: string, host: string, port: number): string {
  const endpointLine = `Endpoint = ${formatHostForUri(host)}:${port}`;
  if (/^Endpoint\s*=.*$/im.test(conf)) {
    return conf.replace(/^Endpoint\s*=.*$/im, endpointLine);
  }
  return `${conf.trimEnd()}\n${endpointLine}\n`;
}

export function buildLandingClientConfigs(
  detail: LandingProtocolDetail,
  opts: {
    serverHost: string;
    serverPort: number;
    tag: string;
    /** When true (direct node share), ACME-backed AnyTLS uses its verified domain SNI as primary server host. */
    preferSniAsHost?: boolean;
  },
): LandingClientConfigs {
  const host = opts.serverHost.trim();
  const port = opts.serverPort || detail.port;
  const tag = opts.tag.trim() || LANDING_PROTOCOL_META[detail.protocol].shortLabel;
  if (!detail.installed || !host || !port) {
    return {};
  }
  const uriHost = formatHostForUri(host);

  switch (detail.protocol) {
    case 'ss': {
      const cipher = detail.ss_cipher || '2022-blake3-aes-128-gcm';
      const password = detail.password || '';
      const tfo = Boolean(detail.ss_tfo);
      const is2022 = cipher.startsWith('2022-');
      const userInfo = is2022
        ? `${encodeURIComponent(cipher)}:${encodeURIComponent(password)}`
        : encodeBase64UrlNoPad(`${cipher}:${password}`);
      return {
        uri: `ss://${userInfo}@${uriHost}:${port}#${encodeURIComponent(tag)}`,
        surge: `${tag} = ss, ${host}, ${port}, encrypt-method=${cipher}, password=${password}, tfo=${tfo}, udp-relay=true, ecn=true`,
        clash: [
          `- name: "${escapeYaml(tag)}"`,
          `  type: ss`,
          `  server: ${host}`,
          `  port: ${port}`,
          `  cipher: ${cipher}`,
          `  password: "${escapeYaml(password)}"`,
          `  udp: true`,
          `  tfo: ${tfo}`,
        ].join('\n'),
        singbox: JSON.stringify(
          {
            type: 'shadowsocks',
            tag,
            server: host,
            server_port: port,
            method: cipher,
            password,
          },
          null,
          2,
        ),
      };
    }

    case 'socks': {
      const username = detail.username || '';
      const password = detail.password || '';
      return {
        uri: `socks5://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${uriHost}:${port}#${encodeURIComponent(tag)}`,
        surge: `${tag} = socks5, ${host}, ${port}, username=${username}, password=${password}, udp-relay=true`,
        clash: [
          `- name: "${escapeYaml(tag)}"`,
          `  type: socks5`,
          `  server: ${host}`,
          `  port: ${port}`,
          `  username: "${escapeYaml(username)}"`,
          `  password: "${escapeYaml(password)}"`,
          `  udp: true`,
        ].join('\n'),
        singbox: JSON.stringify(
          {
            type: 'socks',
            tag,
            server: host,
            server_port: port,
            version: '5',
            username,
            password,
          },
          null,
          2,
        ),
      };
    }

    case 'snell': {
      const psk = detail.psk || '';
      const ver = detail.snell_version ?? 6;
      return {
        surge: `${tag} = snell, ${host}, ${port}, psk=${psk}, version=${ver}, reuse=true, tfo=true`,
        clash: [
          `- name: "${escapeYaml(tag)}"`,
          `  type: snell`,
          `  server: ${host}`,
          `  port: ${port}`,
          `  psk: "${escapeYaml(psk)}"`,
          `  version: ${ver}`,
          `  udp: true`,
        ].join('\n'),
      };
    }

    case 'anytls': {
      const password = detail.password || '';
      const sni = detail.sni || 'www.bing.com';
      const isAcme = isAcmeCertMode(detail.cert_mode);
      const caVerified = detail.cert_mode === 'custom' || isAcme;
      const skipVerify = !caVerified;
      const effectiveHost =
        opts.preferSniAsHost && isAcme && sni && sni !== 'www.bing.com' ? sni : host;
      const effectiveUriHost = formatHostForUri(effectiveHost);
      // Only pin leaf certificate SHA-256 for self-signed certs; CA / ACME certs
      // rely on system CA validation so automatic renewal stays zero-downtime.
      const fp = !caVerified ? detail.cert_sha256 || '' : '';
      const surgeParts = [
        `${tag} = anytls`,
        effectiveHost,
        String(port),
        `password=${password}`,
        `sni=${sni}`,
      ];
      if (fp) {
        surgeParts.push(`server-cert-fingerprint-sha256=${fp}`);
      } else {
        surgeParts.push(`skip-cert-verify=${skipVerify}`);
      }
      surgeParts.push('reuse=true');

      const clashLines = [
        `- name: "${escapeYaml(tag)}"`,
        `  type: anytls`,
        `  server: ${effectiveHost}`,
        `  port: ${port}`,
        `  password: "${escapeYaml(password)}"`,
        `  sni: "${escapeYaml(sni)}"`,
        `  skip-cert-verify: ${skipVerify}`,
      ];
      if (fp) {
        clashLines.push(`  fingerprint: "${escapeYaml(fp)}"`);
      }

      return {
        uri: `anytls://${encodeURIComponent(password)}@${effectiveUriHost}:${port}/?sni=${encodeURIComponent(sni)}&insecure=${skipVerify ? 1 : 0}#${encodeURIComponent(tag)}`,
        surge: surgeParts.join(', '),
        clash: clashLines.join('\n'),
        singbox: JSON.stringify(
          {
            type: 'anytls',
            tag,
            server: effectiveHost,
            server_port: port,
            password,
            tls: {
              enabled: true,
              server_name: sni,
              insecure: skipVerify,
            },
          },
          null,
          2,
        ),
      };
    }

    case 'wg': {
      const peers = detail.wg_peers ?? [];
      return {
        wgPeers: peers.map((peer) => ({
          name: peer.name,
          ipv4: peer.ipv4,
          ipv6: peer.ipv6,
          conf: rewriteWgEndpoint(peer.client_conf, host, port),
        })),
      };
    }
  }
}
