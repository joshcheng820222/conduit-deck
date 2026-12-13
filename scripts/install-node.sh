#!/usr/bin/env bash
set -euo pipefail

PANEL_URL=""
NODE_TOKEN=""
LISTEN_IPV4="0.0.0.0"
LISTEN_IPV6=""
OUTBOUND_BIND_IPV4=""
CONTROL_PROXY="${CONTROL_PROXY:-${NYA_PROXY:-}}"
DISABLE_TERMINAL="${DISABLE_TERMINAL:-0}"
SERVICE_NAME="conduit-deck-node"
UNINSTALL=0

usage() {
  cat <<'EOF'
Usage: install-node.sh -u <PANEL_URL> -t <NODE_TOKEN> [options]

Options:
  -u, --url <PANEL_URL>         Panel base URL (e.g. https://conduit.example.com)
  -t, --token <NODE_TOKEN>      Node token from ConduitDeck panel
      --listen <IPv4>           IPv4 listen address (default: 0.0.0.0)
      --listen6 <IPv6>          IPv6 listen address (default: empty/disabled)
      --outbound <IPv4>         Default outbound bind IPv4 (optional)
      --proxy <PROXY_URL>       Control-plane proxy URL (socks5h://, socks5://, or http://)
      --disable-terminal        Disable remote WebSocket PTY shell execution on this node
  -s, --service <NAME>          Systemd service name (default: conduit-deck-node)
      --uninstall               Stop/disable the target service and remove its files
EOF
}

escape_single_quotes() {
  local s="$1" out="" i c
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" == "'" ]]; then
      out+="'\''"
    else
      out+="$c"
    fi
  done
  printf '%s' "$out"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -u|--url)
      PANEL_URL="${2:-}"
      shift 2
      ;;
    -t|--token)
      NODE_TOKEN="${2:-}"
      shift 2
      ;;
    --listen)
      LISTEN_IPV4="${2:-}"
      shift 2
      ;;
    --listen6)
      LISTEN_IPV6="${2:-}"
      shift 2
      ;;
    --outbound)
      OUTBOUND_BIND_IPV4="${2:-}"
      shift 2
      ;;
    --proxy)
      CONTROL_PROXY="${2:-}"
      shift 2
      ;;
    --disable-terminal)
      DISABLE_TERMINAL=1
      shift
      ;;
    -s|--service)
      SERVICE_NAME="${2:-}"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (or via sudo)." >&2
  exit 1
fi

if [[ -z "$SERVICE_NAME" || "$SERVICE_NAME" =~ [/[:space:]] || "$SERVICE_NAME" == *".."* ]]; then
  echo "Invalid service name: '${SERVICE_NAME}'" >&2
  exit 1
fi

INSTALL_DIR="/opt/${SERVICE_NAME}"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"

if [[ "$UNINSTALL" -eq 1 ]]; then
  systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$UNIT_FILE"
  rm -rf "$INSTALL_DIR"
  systemctl daemon-reload
  echo "Done: ${SERVICE_NAME} uninstalled (${INSTALL_DIR} removed)."
  exit 0
fi

if [[ -z "$PANEL_URL" || -z "$NODE_TOKEN" ]]; then
  echo "Both -u <PANEL_URL> and -t <NODE_TOKEN> are required." >&2
  usage
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" != "x86_64" ]]; then
  echo "Unsupported architecture '$ARCH': ConduitDeck distributes linux-amd64 (x86_64) only." >&2
  exit 1
fi

PANEL_URL="${PANEL_URL%/}"
BIN_PATH="${INSTALL_DIR}/conduit-deck-node"
TMP_BIN="${BIN_PATH}.new.$$"

cleanup_tmp() {
  rm -f "$TMP_BIN"
}
trap cleanup_tmp EXIT

mkdir -p "$INSTALL_DIR"

CURL_ARGS=(-fsSL)
if [[ -n "$CONTROL_PROXY" ]]; then
  CURL_ARGS+=(--proxy "$CONTROL_PROXY")
fi

echo "Downloading conduit-deck-node from ${PANEL_URL}/downloads/conduit-deck-node-linux-amd64 ..."
curl "${CURL_ARGS[@]}" -o "$TMP_BIN" "${PANEL_URL}/downloads/conduit-deck-node-linux-amd64"
chmod 755 "$TMP_BIN"

echo "Running candidate binary preflight (--self-check) ..."
if ! LISTEN_IPV4="$LISTEN_IPV4" \
     LISTEN_IPV6="$LISTEN_IPV6" \
     OUTBOUND_BIND_IPV4="$OUTBOUND_BIND_IPV4" \
     CONTROL_PROXY="$CONTROL_PROXY" \
     DISABLE_TERMINAL="$DISABLE_TERMINAL" \
     "$TMP_BIN" --self-check; then
  echo "ERROR: Candidate binary preflight failed; live ${SERVICE_NAME} was left untouched." >&2
  exit 1
fi

HAD_PREV_BIN=0
WAS_ACTIVE=0
LEGACY_MATCHED=()
LEGACY_STOPPED=()

for legacy_svc in conduit-deck-node conduit-deck-entry conduit-deck-exit conduit-deck-relay conduit-deck-egress conduit-deck-overseas-direct conduit-deck-landing relay-desk-node relay-desk-entry relay-desk-exit relay-desk-relay relay-desk-egress; do
  if [[ "$legacy_svc" != "$SERVICE_NAME" && -f "/opt/${legacy_svc}/start.sh" ]] && grep -Fq "export NODE_TOKEN=\"${NODE_TOKEN}\"" "/opt/${legacy_svc}/start.sh"; then
    LEGACY_MATCHED+=("$legacy_svc")
    if [[ ! -f "${INSTALL_DIR}/config-cache.json" && -f "/opt/${legacy_svc}/config-cache.json" ]]; then
      cp -fp "/opt/${legacy_svc}/config-cache.json" "${INSTALL_DIR}/config-cache.json"
    fi
    if [[ -z "$OUTBOUND_BIND_IPV4" ]]; then
      prev_out="$(sed -n 's/^export OUTBOUND_BIND_IPV4="\([^"]*\)"$/\1/p' "/opt/${legacy_svc}/start.sh" | head -n1 || true)"
      [[ -n "$prev_out" ]] && OUTBOUND_BIND_IPV4="$prev_out"
    fi
  fi
done

if [[ -f "$BIN_PATH" ]]; then
  cp -fp "$BIN_PATH" "${BIN_PATH}.bak"
  HAD_PREV_BIN=1
fi
[[ -f "${INSTALL_DIR}/env.sh" ]] && cp -fp "${INSTALL_DIR}/env.sh" "${INSTALL_DIR}/env.sh.bak"
[[ -f "${INSTALL_DIR}/start.sh" ]] && cp -fp "${INSTALL_DIR}/start.sh" "${INSTALL_DIR}/start.sh.bak"
[[ -f "$UNIT_FILE" ]] && cp -fp "$UNIT_FILE" "${INSTALL_DIR}/service.unit.bak"

if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  WAS_ACTIVE=1
  systemctl stop "$SERVICE_NAME"
fi

for legacy_svc in "${LEGACY_MATCHED[@]+"${LEGACY_MATCHED[@]}"}"; do
  if [[ -n "$legacy_svc" ]] && systemctl is-active --quiet "$legacy_svc" 2>/dev/null; then
    echo "Stopping legacy service ${legacy_svc} (matching token) prior to activating ${SERVICE_NAME} ..."
    systemctl stop "$legacy_svc"
    LEGACY_STOPPED+=("$legacy_svc")
  fi
done

rollback_upgrade() {
  echo "ERROR: ${SERVICE_NAME} failed post-upgrade verification; rolling back to previous installation ..." >&2
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  if [[ "$HAD_PREV_BIN" -eq 1 ]]; then
    [[ -f "${BIN_PATH}.bak" ]] && mv -f "${BIN_PATH}.bak" "$BIN_PATH"
    [[ -f "${INSTALL_DIR}/env.sh.bak" ]] && mv -f "${INSTALL_DIR}/env.sh.bak" "${INSTALL_DIR}/env.sh"
    [[ -f "${INSTALL_DIR}/start.sh.bak" ]] && mv -f "${INSTALL_DIR}/start.sh.bak" "${INSTALL_DIR}/start.sh"
    [[ -f "${INSTALL_DIR}/service.unit.bak" ]] && mv -f "${INSTALL_DIR}/service.unit.bak" "$UNIT_FILE"
    systemctl daemon-reload
    if [[ "$WAS_ACTIVE" -eq 1 ]]; then
      systemctl enable --now "$SERVICE_NAME" || true
    fi
  else
    systemctl disable "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl daemon-reload
  fi
  for legacy_svc in "${LEGACY_STOPPED[@]+"${LEGACY_STOPPED[@]}"}"; do
    if [[ -n "$legacy_svc" ]]; then
      echo "Restoring legacy service ${legacy_svc} ..." >&2
      systemctl start "$legacy_svc" || true
    fi
  done
  echo "Rollback completed." >&2
}

mv -f "$TMP_BIN" "$BIN_PATH"

if [[ -n "$CONTROL_PROXY" ]]; then
  ESCAPED_PROXY="$(escape_single_quotes "$CONTROL_PROXY")"
  cat > "${INSTALL_DIR}/env.sh" <<EOF
# Control-plane proxy environment for PO intranet nodes (generated by install-node.sh)
# Only panel reporting & config sync use this proxy; forwarded dedicated-line traffic is unaffected.
export CONTROL_PROXY='${ESCAPED_PROXY}'
EOF
else
  cat > "${INSTALL_DIR}/env.sh" <<EOF
# Optional control-plane proxy for PO intranet nodes without external internet access.
# Uncomment and customize if needed, then run: systemctl restart ${SERVICE_NAME}
# export CONTROL_PROXY='socks5h://user:pass@127.0.0.1:1080'
EOF
fi
chmod 600 "${INSTALL_DIR}/env.sh"

cat > "${INSTALL_DIR}/start.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cd "${INSTALL_DIR}"
if [[ -f "${INSTALL_DIR}/env.sh" ]]; then
  # shellcheck source=/dev/null
  source "${INSTALL_DIR}/env.sh"
fi
export PANEL_URL="${PANEL_URL}"
export NODE_TOKEN="${NODE_TOKEN}"
export LISTEN_IPV4="${LISTEN_IPV4}"
export LISTEN_IPV6="${LISTEN_IPV6}"
export OUTBOUND_BIND_IPV4="${OUTBOUND_BIND_IPV4}"
export DISABLE_TERMINAL="${DISABLE_TERMINAL}"
export CONFIG_CACHE_PATH="${INSTALL_DIR}/config-cache.json"
export POLL_INTERVAL="\${POLL_INTERVAL:-5}"
export RUST_LOG="\${RUST_LOG:-info}"
exec "${BIN_PATH}"
EOF
chmod 700 "${INSTALL_DIR}/start.sh"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=ConduitDeck Forwarding Node (${SERVICE_NAME})
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
NotifyAccess=all
WatchdogSec=30s
WorkingDirectory=${INSTALL_DIR}
ExecStart=/bin/bash ${INSTALL_DIR}/start.sh
Restart=always
RestartSec=3
TimeoutStopSec=10s
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
if ! systemctl enable --now "$SERVICE_NAME"; then
  if [[ "$HAD_PREV_BIN" -eq 1 || "${#LEGACY_STOPPED[@]}" -gt 0 ]]; then
    rollback_upgrade
  fi
  exit 1
fi

sleep 2
if ! systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  if [[ "$HAD_PREV_BIN" -eq 1 || "${#LEGACY_STOPPED[@]}" -gt 0 ]]; then
    rollback_upgrade
  fi
  exit 1
fi

for legacy_svc in "${LEGACY_MATCHED[@]+"${LEGACY_MATCHED[@]}"}"; do
  if [[ -n "$legacy_svc" ]]; then
    echo "Cleaning up migrated legacy service ${legacy_svc} ..."
    systemctl disable --now "$legacy_svc" 2>/dev/null || true
    rm -f "/etc/systemd/system/${legacy_svc}.service"
    rm -rf "/opt/${legacy_svc}"
  fi
done
if [[ "${#LEGACY_MATCHED[@]}" -gt 0 ]]; then
  systemctl daemon-reload
fi

rm -f "${BIN_PATH}.bak" "${INSTALL_DIR}/env.sh.bak" "${INSTALL_DIR}/start.sh.bak" "${INSTALL_DIR}/service.unit.bak"
systemctl --no-pager --full status "$SERVICE_NAME" || true
echo "Done: ${SERVICE_NAME} installed, verified, and active."
