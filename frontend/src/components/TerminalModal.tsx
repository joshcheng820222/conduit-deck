import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Maximize2, Minimize2, RotateCcw, Terminal as TerminalIcon, X } from 'lucide-react';
import { getToken } from '../api/client';
import type { NodeView } from '../api/types';
import { OverlayPortal } from './ui';

interface TerminalModalProps {
  node: NodeView | null;
  onClose: () => void;
}

type ConnStatus = 'connecting' | 'connected' | 'closed' | 'error';

const textEncoder = new TextEncoder();

function utf8ToBase64(str: string): string {
  const bytes = textEncoder.encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function TerminalModal({ node, onClose }: TerminalModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const [fullscreen, setFullscreen] = useState(false);
  const [connSeq, setConnSeq] = useState(0);
  const [status, setStatus] = useState<ConnStatus>('connecting');
  const [statusNote, setStatusNote] = useState('正在建立反向 PTY 隧道…');
  const [slowNotice, setSlowNotice] = useState(false);

  const nodeId = node?.id ?? null;

  useEffect(() => {
    if (nodeId === null) return;
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let receivedOutput = false;
    setStatus('connecting');
    setStatusNote('正在建立反向 PTY 隧道…');
    setSlowNotice(false);

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily:
        '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: {
        background: '#161616',
        foreground: '#f4f4f4',
        cursor: '#0f62fe',
        cursorAccent: '#161616',
        selectionBackground: 'rgba(15, 98, 254, 0.32)',
      },
      scrollback: 5000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    const jwt = getToken() ?? '';
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${window.location.host}/api/v1/nodes/${nodeId}/terminal?token=${encodeURIComponent(jwt)}&cols=${term.cols}&rows=${term.rows}`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    let slowTimer: number | null = null;

    ws.onopen = () => {
      if (cancelled) return;
      setStatus('connected');
      setStatusNote(`已连接 · ${term.cols}×${term.rows}`);
      fitAddon.fit();
      ws.send(
        JSON.stringify({
          type: 'resize',
          cols: term.cols,
          rows: term.rows,
        }),
      );
      term.focus();
      slowTimer = window.setTimeout(() => {
        if (!cancelled && !receivedOutput) {
          setSlowNotice(true);
        }
      }, 4000);
    };

    ws.onmessage = (ev) => {
      if (cancelled || typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as
          | { type: 'output'; data_b64: string }
          | { type: 'closed'; reason: string };
        if (msg.type === 'output') {
          if (!receivedOutput) {
            receivedOutput = true;
            setSlowNotice(false);
          }
          term.write(base64ToUint8Array(msg.data_b64));
        } else if (msg.type === 'closed') {
          setStatus('closed');
          setStatusNote(msg.reason || '终端会话已结束');
          setSlowNotice(false);
          term.writeln(`\r\n\x1b[33m[会话关闭: ${msg.reason || '已退出'}]\x1b[0m`);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onerror = () => {
      if (cancelled) return;
      setStatus('error');
      setStatusNote('连接失败（节点可能离线或尚未升级到支持终端的版本）');
      setSlowNotice(false);
    };

    ws.onclose = (ev) => {
      if (cancelled) return;
      setSlowNotice(false);
      setStatus((prev) => (prev === 'error' ? 'error' : 'closed'));
      if (ev.code === 1006 || ev.code === 1008) {
        setStatusNote((prev) =>
          prev.startsWith('连接失败')
            ? prev
            : '连接异常断开（请确认节点在线且已重装新版 conduit-deck-node）',
        );
      }
    };

    const dataDisp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'input',
            data_b64: utf8ToBase64(data),
          }),
        );
      }
    });

    const ro = new ResizeObserver(() => {
      if (cancelled) return;
      fitAddon.fit();
      if (ws.readyState === WebSocket.OPEN) {
        setStatusNote(`已连接 · ${term.cols}×${term.rows}`);
        ws.send(
          JSON.stringify({
            type: 'resize',
            cols: term.cols,
            rows: term.rows,
          }),
        );
      }
    });
    ro.observe(container);

    return () => {
      cancelled = true;
      if (slowTimer !== null) window.clearTimeout(slowTimer);
      dataDisp.dispose();
      ro.disconnect();
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close();
      }
      term.dispose();
      wsRef.current = null;
      termRef.current = null;
      fitRef.current = null;
    };
  }, [nodeId, connSeq]);

  // Refit terminal immediately when fullscreen toggles
  useEffect(() => {
    if (nodeId === null) return;
    const id = window.setTimeout(() => {
      const fitAddon = fitRef.current;
      const term = termRef.current;
      const ws = wsRef.current;
      if (fitAddon && term) {
        fitAddon.fit();
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'resize',
              cols: term.cols,
              rows: term.rows,
            }),
          );
        }
        term.focus();
      }
    }, 60);
    return () => window.clearTimeout(id);
  }, [fullscreen, nodeId]);

  if (!node) return null;

  const dotColor =
    status === 'connected'
      ? '#42be65'
      : status === 'connecting'
        ? '#f1c21b'
        : '#fa4d56';

  return (
    <OverlayPortal>
      <div
        className={`fixed inset-0 z-50 flex items-center justify-center bg-black/65 ${
          fullscreen ? 'p-0' : 'p-3 sm:p-6'
        }`}
        role="dialog"
        aria-modal="true"
        aria-label={`节点终端 ${node.name}`}
      >
      <div
        className={`flex flex-col overflow-hidden border border-[#393939] bg-[#161616] shadow-2xl ${
          fullscreen
            ? 'h-full w-full rounded-none'
            : 'h-[82vh] w-full max-w-5xl rounded-[var(--r-md)]'
        }`}
      >
        {/* Terminal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#393939] bg-[#262626] px-4 py-2.5 text-[#f4f4f4]">
          <div className="flex min-w-0 items-center gap-2.5">
            <TerminalIcon className="h-4 w-4 shrink-0 text-[#4589ff]" strokeWidth={1.75} />
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: dotColor }}
            />
            <span className="truncate text-[13.5px] font-semibold">
              {node.name}
            </span>
            <span className="hidden sm:inline rounded-[var(--r-xs)] border border-[#393939] bg-[#161616] px-2 py-0.5 font-mono text-[11px] text-[#c6c6c6]">
              {node.public_ip || node.private_ip || '无接入 IP'}
            </span>
            <span className="truncate font-mono text-[11.5px] text-[#a8a8a8]">
              {statusNote}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setConnSeq((s) => s + 1)}
              className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border border-[#525252] bg-[#161616] px-2.5 py-1 text-[12px] text-[#c6c6c6] hover:bg-[#393939] hover:text-[#ffffff] cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
              重连
            </button>
            <button
              type="button"
              onClick={() => setFullscreen((prev) => !prev)}
              aria-label={fullscreen ? '还原窗口' : '全屏终端'}
              className="rounded-[var(--r-sm)] border border-[#525252] bg-[#161616] p-1.5 text-[#c6c6c6] hover:bg-[#393939] hover:text-[#ffffff] cursor-pointer"
            >
              {fullscreen ? (
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭终端"
              className="rounded-[var(--r-sm)] border border-[#525252] bg-[#161616] p-1.5 text-[#c6c6c6] hover:bg-[#da1e28]/25 hover:border-[#fa4d56] hover:text-[#ffb3b8] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {slowNotice && (
          <div className="border-b border-[#f1c21b]/40 bg-[#f1c21b]/15 px-4 py-2 text-[12px] text-[#fddc69]">
            正在等待节点返回终端输出。如果长时间无响应，说明该机器上运行的仍是旧版{' '}
            <code className="font-mono">conduit-deck-node</code>，请先关闭终端并在节点管理复制最新安装命令升级一次。
          </div>
        )}

        {/* xterm.js Canvas */}
        <div
          ref={containerRef}
          onClick={() => termRef.current?.focus()}
          className="min-h-0 flex-1 overflow-hidden p-2.5"
        />
      </div>
    </div>
    </OverlayPortal>
  );
}
