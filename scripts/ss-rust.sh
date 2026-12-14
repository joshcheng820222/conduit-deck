#!/usr/bin/env bash
# ss-rust.sh - 多协议代理一键管理脚本 (Shadowsocks/SS2022, SOCKS5, Snell v6/v5, AnyTLS, WireGuard)
# 基于 musl / 静态编译二进制，兼容各类 Debian / Ubuntu 发行版，无需高版本 glibc。
set -euo pipefail

SH_VER="2.2.1"
SELF_URL="https://raw.githubusercontent.com/joshcheng820222/ss-rust/master/ss-rust.sh"

# ---------- 可通过环境变量覆盖，便于沙箱化自动化测试 ----------
CFGDIR="${SS_RUST_CFGDIR:-/etc/ss-rust}"
BINDIR="${SS_RUST_BINDIR:-/usr/local/bin}"
UNITDIR="${SS_RUST_UNITDIR:-/etc/systemd/system}"
SKIP_SYSTEMD="${SS_RUST_SKIP_SYSTEMD:-0}"
SKIP_FIREWALL="${SS_RUST_SKIP_FIREWALL:-0}"
PUBLIC_IPV4_OVERRIDE="${SS_RUST_PUBLIC_IPV4:-}"
PUBLIC_IPV6_OVERRIDE="${SS_RUST_PUBLIC_IPV6:-}"
WG_BACKEND_PREF="${SS_RUST_WG_BACKEND:-auto}"
WG_SYSCONFDIR="${SS_RUST_WG_SYSCONFDIR:-/etc/wireguard}"
OFFLINE_FALLBACK="${SS_RUST_OFFLINE_FALLBACK:-0}"
UPSTREAM_TIMEOUT="${SS_RUST_UPSTREAM_TIMEOUT:-12}"
LEGACY_ROOT="${SS_RUST_LEGACY_ROOT:-}"
LEGACY_ROOT="${LEGACY_ROOT%/}"
AUTO_CLEAN_LEGACY="${SS_RUST_AUTO_CLEAN_LEGACY:-1}"

# ---------- 上游保底版本（在线查询失败时回退；由 GitHub Actions 巡检同步） ----------
SS_FALLBACK_VER="v1.25.0"
SINGBOX_FALLBACK_VER="v1.14.9"
SINGBOX_FALLBACK_SHA256_AMD64="24cadd90f6907ea0c5786a7dd61a3bfc1aa6b6fd0c4455fcf8737b57f6018f33"
SINGBOX_FALLBACK_SHA256_ARM64="4b5430e10694163a03abe0781213a4e1d9120394c21b65edcd6337d1b3a0d505"
SNELL_V6_FALLBACK_VER="v6.0.0"
SNELL_V5_FALLBACK_VER="v5.0.1"
SNELL_KB_URL="https://kb.nssurge.com/surge-knowledge-base/release-notes/snell"
SNELL_KB_ZH_URL="https://kb.nssurge.com/surge-knowledge-base/zh/release-notes/snell"

# ---------- 运行期上游解析缓存 ----------
CACHED_SS_LATEST=""
CACHED_SS_SOURCE=""
CACHED_SINGBOX_TAG=""
CACHED_SINGBOX_DIGEST=""
CACHED_SINGBOX_ARCH=""
CACHED_SINGBOX_SOURCE=""
CACHED_SINGBOX_DIGEST_STATUS=""
CACHED_SNELL_KB_FETCHED="0"
CACHED_SNELL_KB_HTML=""
CACHED_SNELL_V6_LATEST=""
CACHED_SNELL_V6_SOURCE=""
CACHED_SNELL_V5_LATEST=""
CACHED_SNELL_V5_SOURCE=""
CACHED_SNELL_NEW_MAJOR=""
CACHED_SCRIPT_LATEST=""
CACHED_SCRIPT_SOURCE=""
SNELL_LAST_DOWNLOADED_VER=""

# ---------- 第三方/旧版协议扫描结果 ----------
LEGACY_IDS=()
LEGACY_CATS=()
LEGACY_NAMES=()
LEGACY_SOURCES=()
LEGACY_UNITS=()
LEGACY_PKGS=()
LEGACY_BINS=()
LEGACY_CFGS=()
LEGACY_NOTES=()
LEGACY_PORTS=()
LEGACY_STATES=()

# ---------- 各协议独立配置、二进制与 systemd 单元 ----------
SS_BIN_SVC="${BINDIR}/ssservice"
SS_BIN_LEGACY="${BINDIR}/ss-rust"
SS_BIN_SERVER="${BINDIR}/ssserver"
SS_BIN_LOCAL="${BINDIR}/sslocal"
SS_CFG="${CFGDIR}/config.json"
SS_UNIT_NAME="ss-rust.service"
SS_UNIT="${UNITDIR}/${SS_UNIT_NAME}"

SOCKS_CFG="${CFGDIR}/socks.json"
SOCKS_AUTH="${CFGDIR}/socks-auth.json"
SOCKS_UNIT_NAME="ss-rust-socks.service"
SOCKS_UNIT="${UNITDIR}/${SOCKS_UNIT_NAME}"

SNELL_BIN="${BINDIR}/snell-server"
SNELL_CFG="${CFGDIR}/snell.conf"
SNELL_META="${CFGDIR}/snell.meta"
SNELL_UNIT_NAME="ss-rust-snell.service"
SNELL_UNIT="${UNITDIR}/${SNELL_UNIT_NAME}"

ANYTLS_BIN="${BINDIR}/ss-rust-anytls"
ANYTLS_CFG="${CFGDIR}/anytls.json"
ANYTLS_CRT="${CFGDIR}/anytls.crt"
ANYTLS_KEY="${CFGDIR}/anytls.key"
ANYTLS_META="${CFGDIR}/anytls.meta"
ANYTLS_UNIT_NAME="ss-rust-anytls.service"
ANYTLS_UNIT="${UNITDIR}/${ANYTLS_UNIT_NAME}"

WG_DIR="${CFGDIR}/wg"
WG_PEERS_DIR="${WG_DIR}/peers"
WG_CLIENTS_DIR="${WG_DIR}/clients"
WG_SERVER_META="${WG_DIR}/server.meta"
WG_SINGBOX_CFG="${WG_DIR}/wg-singbox.json"
WG_IFACE="wg-ssrust"
WG_KERNEL_CFG="${WG_SYSCONFDIR}/${WG_IFACE}.conf"
WG_KERNEL_UNIT_NAME="wg-quick@${WG_IFACE}.service"
WG_USERSPACE_UNIT_NAME="ss-rust-wg.service"
WG_USERSPACE_UNIT="${UNITDIR}/${WG_USERSPACE_UNIT_NAME}"
WG_SYSCTL_FILE="/etc/sysctl.d/99-ss-rust-wg.conf"
WG_SUBNET_V4="10.66.66"
WG_SUBNET_V6="fd42:66:66::"
WG_DEFAULT_PORT="51820"
WG_DEFAULT_MTU="1280"

METHODS=(
  aes-128-gcm
  aes-256-gcm
  chacha20-ietf-poly1305
  2022-blake3-aes-128-gcm
  2022-blake3-aes-256-gcm
  2022-blake3-chacha20-poly1305
)

GREEN=''; YELLOW=''; RED=''; CYAN=''; RESET=''
if [[ -t 1 ]]; then
  GREEN=$'\033[32m'
  YELLOW=$'\033[33m'
  RED=$'\033[31m'
  CYAN=$'\033[36m'
  RESET=$'\033[0m'
fi

gn() { printf '%s%s%s' "$GREEN" "$1" "$RESET"; }
yn() { printf '%s%s%s' "$YELLOW" "$1" "$RESET"; }
rn() { printf '%s%s%s' "$RED" "$1" "$RESET"; }
cn() { printf '%s%s%s' "$CYAN" "$1" "$RESET"; }
hr() { echo "========================================"; }
die() { printf '%b\n' "${RED}Error: $1${RESET}" >&2; exit 1; }
info() { printf '%b\n' "${GREEN}$1${RESET}"; }
note() { printf '%b\n' "${YELLOW}$1${RESET}"; }

# ---------- 基础工具函数 ----------
ensure_cfgdir() {
  install -d -m 0700 "$CFGDIR" || return 1
  chmod 0700 "$CFGDIR" || return 1
}

ensure_bindir() {
  install -d -m 0755 "$BINDIR"
}

write_secret_file() {
  local target=$1 target_dir tmp
  ensure_cfgdir || return 1
  target_dir=$(dirname -- "$target")
  if [[ ! -d $target_dir ]]; then
    mkdir -p "$target_dir" || return 1
  fi
  tmp=$(mktemp "${target_dir}/.secret.tmp.XXXXXX") || return 1
  if ! (
    umask 077
    cat > "$tmp"
  ); then
    rm -f "$tmp"
    return 1
  fi
  if ! chmod 0600 "$tmp" || ! mv -f "$tmp" "$target"; then
    rm -f "$tmp"
    return 1
  fi
  return 0
}

ensure_wg_dirs() {
  ensure_cfgdir
  install -d -m 0700 "$WG_DIR" "$WG_PEERS_DIR" "$WG_CLIENTS_DIR"
  chmod 0700 "$WG_DIR" "$WG_PEERS_DIR" "$WG_CLIENTS_DIR"
}

write_wg_kernel_file() {
  local target=$1
  install -d -m 0700 "$WG_SYSCONFDIR"
  chmod 0700 "$WG_SYSCONFDIR"
  (
    umask 077
    cat > "$target"
  )
  chmod 0600 "$target"
}

meta_get() {
  local file=$1 key=$2
  [[ -f $file ]] || return 0
  awk -F'=' -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); sub(/\r$/, ""); print; exit }' "$file"
}

normalize_ver() {
  local raw=${1:-} ver=""
  ver=$(printf '%s' "$raw" | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?' | head -n1 || true)
  if [[ -n $ver ]]; then
    printf 'v%s' "$ver"
  fi
}

_dec_cmp() {
  local x=$1 y=$2
  x=${x#"${x%%[!0]*}"}
  [[ -z $x ]] && x="0"
  y=${y#"${y%%[!0]*}"}
  [[ -z $y ]] && y="0"
  if [[ $x == "$y" ]]; then
    printf 'eq'
    return 0
  fi
  if (( ${#x} < ${#y} )); then
    printf 'lt'
    return 0
  elif (( ${#x} > ${#y} )); then
    printf 'gt'
    return 0
  fi
  if (LC_ALL=C; [[ $x < $y ]]); then
    printf 'lt'
  else
    printf 'gt'
  fi
}

ver_cmp() {
  local a=${1#v} b=${2#v}
  a=${a%%+*}
  b=${b%%+*}
  if [[ -z $a || -z $b ]]; then
    printf 'unknown'
    return 0
  fi
  if [[ $a == "$b" ]]; then
    printf 'eq'
    return 0
  fi
  local core_a=${a%%-*} core_b=${b%%-*} pre_a="" pre_b=""
  [[ $a == *-* ]] && pre_a=${a#*-}
  [[ $b == *-* ]] && pre_b=${b#*-}

  local -a ca cb
  local IFS='.'
  read -r -a ca <<< "$core_a"
  read -r -a cb <<< "$core_b"
  local max_c=${#ca[@]} i sa sb d_res
  (( ${#cb[@]} > max_c )) && max_c=${#cb[@]}
  for ((i = 0; i < max_c; i++)); do
    sa=${ca[$i]:-0}
    sb=${cb[$i]:-0}
    [[ $sa == "$sb" ]] && continue
    if [[ $sa =~ ^[0-9]+$ && $sb =~ ^[0-9]+$ ]]; then
      d_res=$(_dec_cmp "$sa" "$sb")
      if [[ $d_res != "eq" ]]; then
        printf '%s' "$d_res"
        return 0
      fi
    else
      if (LC_ALL=C; [[ $sa < $sb ]]); then
        printf 'lt'
        return 0
      else
        printf 'gt'
        return 0
      fi
    fi
  done

  if [[ -z $pre_a && -z $pre_b ]]; then
    printf 'eq'
    return 0
  elif [[ -z $pre_a ]]; then
    printf 'gt'
    return 0
  elif [[ -z $pre_b ]]; then
    printf 'lt'
    return 0
  fi

  local -a pa pb
  read -r -a pa <<< "$pre_a"
  read -r -a pb <<< "$pre_b"
  local len_a=${#pa[@]} len_b=${#pb[@]} min_p ia ib
  min_p=$len_a
  (( len_b < min_p )) && min_p=$len_b
  for ((i = 0; i < min_p; i++)); do
    ia=${pa[$i]}
    ib=${pb[$i]}
    [[ $ia == "$ib" ]] && continue
    if [[ $ia =~ ^[0-9]+$ && $ib =~ ^[0-9]+$ ]]; then
      d_res=$(_dec_cmp "$ia" "$ib")
      if [[ $d_res != "eq" ]]; then
        printf '%s' "$d_res"
        return 0
      fi
    elif [[ $ia =~ ^[0-9]+$ ]]; then
      printf 'lt'
      return 0
    elif [[ $ib =~ ^[0-9]+$ ]]; then
      printf 'gt'
      return 0
    else
      if (LC_ALL=C; [[ $ia < $ib ]]); then
        printf 'lt'
        return 0
      else
        printf 'gt'
        return 0
      fi
    fi
  done

  if (( len_a < len_b )); then
    printf 'lt'
  elif (( len_a > len_b )); then
    printf 'gt'
  else
    printf 'eq'
  fi
}

has_ipv6() {
  [[ -r /proc/net/if_inet6 ]] && grep -q . /proc/net/if_inet6 2>/dev/null
}

listen_addr_dual() {
  if has_ipv6; then
    printf '::'
  else
    printf '0.0.0.0'
  fi
}

get_ip4() {
  if [[ -n $PUBLIC_IPV4_OVERRIDE ]]; then
    printf '%s' "$PUBLIC_IPV4_OVERRIDE"
    return 0
  fi
  local ip
  ip=$(curl -fsS4 --max-time 5 https://ip.sb 2>/dev/null || curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || true)
  ip=$(printf '%s' "$ip" | tr -d ' \r\n')
  if [[ -n $ip && $ip != *:* ]]; then
    printf '%s' "$ip"
  else
    printf 'IPv4_Error'
  fi
}

get_ip6() {
  if [[ -n $PUBLIC_IPV6_OVERRIDE ]]; then
    printf '%s' "$PUBLIC_IPV6_OVERRIDE"
    return 0
  fi
  if ! has_ipv6; then
    printf 'IPv6_Error'
    return 0
  fi
  local ip
  ip=$(curl -fsS6 --max-time 5 https://api64.ip.sb 2>/dev/null || curl -fsS6 --max-time 5 https://ifconfig.me 2>/dev/null || true)
  ip=$(printf '%s' "$ip" | tr -d ' \r\n')
  if [[ -n $ip && $ip == *:* ]]; then
    printf '%s' "$ip"
  else
    printf 'IPv6_Error'
  fi
}

node_tag() {
  local raw
  raw=$(uname -n 2>/dev/null || hostname 2>/dev/null || printf 'server')
  raw=$(printf '%s' "$raw" | tr -cd 'A-Za-z0-9._-')
  [[ -n $raw ]] || raw="server"
  printf '%s' "$raw"
}

uri_host() {
  local h=$1
  if [[ $h == *:* ]]; then
    printf '[%s]' "$h"
  else
    printf '%s' "$h"
  fi
}

urlencode() {
  local s=$1 out='' c i
  local LC_ALL=C
  for ((i = 0; i < ${#s}; i++)); do
    c=${s:i:1}
    if [[ $c =~ [a-zA-Z0-9._~-] ]]; then
      out+=$c
    else
      printf -v c '%%%02X' "'${c}"
      out+=$c
    fi
  done
  printf '%s' "$out"
}

b64url_nopad() {
  printf '%s' "$1" | base64 -w0 | tr '+/' '-_' | tr -d '='
}

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\r'/\\r}
  s=${s//$'\n'/\\n}
  printf '%s' "$s"
}

random_chars() {
  local n=$1 chars=$2 out='' clen=${#2} b
  local bytes
  bytes=$(od -An -tu1 -N"$n" /dev/urandom)
  for b in $bytes; do
    out+="${chars:b%clen:1}"
  done
  printf '%s' "$out"
}

valid_port() {
  local p=${1:-}
  [[ $p =~ ^[1-9][0-9]*$ ]] && (( p >= 1 && p <= 65535 ))
}

valid_sni() {
  local s=${1:-}
  [[ -n $s && ${#s} -le 253 && $s =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]
}

valid_wg_peer_name() {
  local n=${1:-}
  [[ $n =~ ^[A-Za-z0-9_-]{1,32}$ ]]
}

valid_wg_mtu() {
  local m=${1:-}
  [[ $m =~ ^[0-9]+$ ]] && (( m >= 1280 && m <= 1500 ))
}

validate_safe_credential() {
  local val=$1 label=${2:-凭据} trimmed
  trimmed=$(printf '%s' "$val" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
  if [[ -z $trimmed ]]; then
    echo "${label} 不能为空或仅包含空白字符." >&2
    return 1
  fi
  if [[ $val != "$trimmed" ]]; then
    echo "${label} 首尾不能包含空白字符." >&2
    return 1
  fi
  if [[ $val == *\"* || $val == *\\* ]]; then
    echo "${label} 不能包含双引号 (\") 或反斜杠 (\\)." >&2
    return 1
  fi
  if [[ $val =~ [[:cntrl:]] ]]; then
    echo "${label} 不能包含控制字符." >&2
    return 1
  fi
  return 0
}

valid_method() {
  local m=$1 x
  for x in "${METHODS[@]}"; do
    [[ $m == "$x" ]] && return 0
  done
  return 1
}

method_by_num() {
  local n=$1
  [[ $n =~ ^[1-6]$ ]] && printf '%s' "${METHODS[$((n - 1))]}"
}

ss2022_key_bytes() {
  case "$1" in
    2022-blake3-aes-128-gcm) printf '16' ;;
    2022-blake3-aes-256-gcm|2022-blake3-chacha20-poly1305) printf '32' ;;
    *) printf '0' ;;
  esac
}

ss_password_ok() {
  local m=$1 p=$2 req decoded_len
  if [[ $m != 2022-* ]]; then
    validate_safe_credential "$p" "Shadowsocks 密码"
    return $?
  fi
  req=$(ss2022_key_bytes "$m")
  (( req > 0 )) || return 1
  [[ $p =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || return 1
  (( ${#p} > 0 && ${#p} % 4 == 0 )) || return 1
  printf '%s' "$p" | base64 -d >/dev/null 2>&1 || return 1
  decoded_len=$(printf '%s' "$p" | base64 -d 2>/dev/null | wc -c | tr -d ' ')
  [[ $decoded_len == "$req" ]]
}

gen_ss_password() {
  local m=$1 bytes key
  if [[ $m == 2022-* ]]; then
    if [[ -x $SS_BIN_SVC ]]; then
      key=$("$SS_BIN_SVC" genkey -m "$m" 2>/dev/null | tr -d '\r\n' || true)
      if [[ -n $key ]] && ss_password_ok "$m" "$key"; then
        printf '%s' "$key"
        return 0
      fi
    fi
    bytes=$(ss2022_key_bytes "$m")
    head -c "$bytes" /dev/urandom | base64 -w0
  else
    random_chars 16 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  fi
}

gen_socks_username() {
  random_chars 10 'abcdefghijklmnopqrstuvwxyz0123456789'
}

gen_socks_password() {
  random_chars 16 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
}

gen_snell_psk() {
  random_chars 32 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
}

gen_anytls_password() {
  random_chars 20 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
}

# ---------- 架构与包依赖 ----------
arch_ss_target() {
  case "$(uname -m)" in
    x86_64) printf 'x86_64-unknown-linux-musl' ;;
    aarch64) printf 'aarch64-unknown-linux-musl' ;;
    *) die "不支持的架构: $(uname -m) (支持 x86_64, aarch64)." ;;
  esac
}

arch_snell() {
  case "$(uname -m)" in
    x86_64) printf 'amd64' ;;
    aarch64) printf 'aarch64' ;;
    *) die "不支持的架构: $(uname -m) (支持 x86_64, aarch64)." ;;
  esac
}

arch_singbox() {
  case "$(uname -m)" in
    x86_64) printf 'amd64' ;;
    aarch64) printf 'arm64' ;;
    *) die "不支持的架构: $(uname -m) (支持 x86_64, aarch64)." ;;
  esac
}

ensure_pkg() {
  local pkg=$1
  if command -v apt-get >/dev/null 2>&1 && [[ $EUID -eq 0 ]]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$pkg" >/dev/null 2>&1 || return 1
    return 0
  fi
  return 1
}

ensure_openssl() {
  if command -v openssl >/dev/null 2>&1; then
    return 0
  fi
  note "未检测到 openssl，尝试自动安装..."
  ensure_pkg openssl || die "未安装 openssl 且自动安装失败，请先手动安装 openssl."
  command -v openssl >/dev/null 2>&1 || die "openssl 不可用."
}

ensure_unzip_tool() {
  if command -v unzip >/dev/null 2>&1; then
    return 0
  fi
  if command -v apt-get >/dev/null 2>&1 && [[ $EUID -eq 0 ]]; then
    note "未检测到 unzip，尝试自动安装..."
    ensure_pkg unzip || true
  fi
  if command -v unzip >/dev/null 2>&1 || command -v python3 >/dev/null 2>&1; then
    return 0
  fi
  die "缺少 unzip (且未找到 python3 zipfile 备选)，请先安装 unzip."
}

ensure_libstdcpp_for_snell6() {
  if ldconfig -p 2>/dev/null | grep 'libstdc++\.so\.6' >/dev/null || dpkg -s libstdc++6 >/dev/null 2>&1; then
    return 0
  fi
  note "Snell v6 需要 libstdc++6，尝试自动安装..."
  ensure_pkg libstdc++6 || die "缺少 libstdc++6 且自动安装失败，请先执行 apt-get install -y libstdc++6."
  ldconfig -p 2>/dev/null | grep 'libstdc++\.so\.6' >/dev/null || dpkg -s libstdc++6 >/dev/null 2>&1 || die "libstdc++6 安装校验失败."
}

# ---------- 端口解析与冲突检测 ----------
json_read_str() {
  local file=$1 jq_expr=$2 sed_key=$3
  [[ -f $file ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -r "$jq_expr" "$file" 2>/dev/null || true
  else
    tr -d '\r\n' < "$file" | sed -nE "s/.*\"${sed_key}\"[[:space:]]*:[[:space:]]*\"([^\"]*)\".*/\1/p" | head -n1
  fi
}

json_read_bare() {
  local file=$1 jq_expr=$2 sed_key=$3
  [[ -f $file ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -r "$jq_expr" "$file" 2>/dev/null || true
  else
    tr -d '\r\n' < "$file" | sed -nE "s/.*\"${sed_key}\"[[:space:]]*:[[:space:]]*([0-9]+|true|false).*/\1/p" | head -n1
  fi
}

config_port_for() {
  local proto=$1
  case "$proto" in
    ss)
      [[ -f $SS_CFG ]] || return 0
      json_read_bare "$SS_CFG" '.server_port // empty' 'server_port'
      ;;
    socks)
      [[ -f $SOCKS_CFG ]] || return 0
      json_read_bare "$SOCKS_CFG" '.locals[0].local_port // empty' 'local_port'
      ;;
    snell)
      [[ -f $SNELL_CFG ]] || return 0
      sed -nE 's/^[[:space:]]*listen[[:space:]]*=[[:space:]]*([^,#]+).*/\1/p' "$SNELL_CFG" \
        | head -n1 | tr -d ' \r' | sed -nE 's/.*:([0-9]+)$/\1/p'
      ;;
    anytls)
      [[ -f $ANYTLS_CFG ]] || return 0
      json_read_bare "$ANYTLS_CFG" '.inbounds[0].listen_port // empty' 'listen_port'
      ;;
    wg)
      [[ -f $WG_SERVER_META ]] || return 0
      meta_get "$WG_SERVER_META" WG_PORT
      ;;
  esac
}

default_port_for() {
  case "$1" in
    ss) printf '2525' ;;
    socks) printf '10808' ;;
    snell) printf '6160' ;;
    anytls) printf '8443' ;;
    wg) printf '%s' "$WG_DEFAULT_PORT" ;;
  esac
}

proto_display_name() {
  case "$1" in
    ss) printf 'Shadowsocks / SS2022' ;;
    socks) printf 'SOCKS5' ;;
    snell) printf 'Snell' ;;
    anytls) printf 'AnyTLS' ;;
    wg) printf 'WireGuard' ;;
  esac
}

port_in_use_by_system() {
  local port=$1 addr addrs=''
  if command -v ss >/dev/null 2>&1; then
    addrs=$(ss -H -tuln 2>/dev/null | awk '{print $5}' || true)
  elif command -v netstat >/dev/null 2>&1; then
    addrs=$(netstat -tuln 2>/dev/null | awk 'NR>2 {print $4}' || true)
  fi
  for addr in $addrs; do
    if [[ ${addr##*:} == "$port" ]]; then
      return 0
    fi
  done
  return 1
}

port_in_use_udp() {
  local port=$1 addr addrs=''
  if command -v ss >/dev/null 2>&1; then
    addrs=$(ss -H -uln 2>/dev/null | awk '{print $4}' || true)
  elif command -v netstat >/dev/null 2>&1; then
    addrs=$(netstat -uln 2>/dev/null | awk 'NR>2 {print $4}' || true)
  fi
  for addr in $addrs; do
    if [[ ${addr##*:} == "$port" ]]; then
      return 0
    fi
  done
  return 1
}

wg_port_listening() {
  local port=$1
  if port_in_use_udp "$port"; then
    return 0
  fi
  if [[ $(wg_installed_backend) == "kernel" ]] && command -v wg >/dev/null 2>&1; then
    local wg_lp
    wg_lp=$(wg show "$WG_IFACE" listen-port 2>/dev/null | tr -d ' \r\n' || true)
    if [[ -n $wg_lp && $wg_lp == "$port" ]]; then
      return 0
    fi
  fi
  return 1
}

port_conflict_reason() {
  local port=$1 self_proto=${2:-} p p_port own_port=""
  if ! valid_port "$port"; then
    echo "端口必须是 1-65535 的整数."
    return 1
  fi
  for p in ss socks snell anytls wg; do
    p_port=$(config_port_for "$p" || true)
    [[ -n $p_port ]] || continue
    if [[ $p == "$self_proto" ]]; then
      own_port=$p_port
    elif [[ $p_port == "$port" ]]; then
      echo "端口 ${port} 已被本脚本管理的 $(proto_display_name "$p") 占用."
      return 1
    fi
  done
  if port_in_use_by_system "$port"; then
    if [[ -n $self_proto && -n $own_port && $own_port == "$port" ]]; then
      return 0
    fi
    echo "端口 ${port} 已被系统其他进程占用 (TCP/UDP 监听中)."
    return 1
  fi
  return 0
}

assert_port_available() {
  local port=$1 self_proto=${2:-} msg
  if ! msg=$(port_conflict_reason "$port" "$self_proto"); then
    die "$msg"
  fi
}

random_free_port() {
  local self_proto=${1:-} try cand
  for ((try = 0; try < 100; try++)); do
    cand=$((20000 + ($(od -An -tu2 -N2 /dev/urandom | tr -d ' \n') % 12000)))
    if port_conflict_reason "$cand" "$self_proto" >/dev/null 2>&1; then
      printf '%s' "$cand"
      return 0
    fi
  done
  die "未能分配空闲随机端口."
}

choose_cli_port() {
  local proto=$1 given=${2:-} def existing
  if [[ -n $given ]]; then
    assert_port_available "$given" "$proto"
    printf '%s' "$given"
    return 0
  fi
  existing=$(config_port_for "$proto" || true)
  if [[ -n $existing ]] && port_conflict_reason "$existing" "$proto" >/dev/null 2>&1; then
    printf '%s' "$existing"
    return 0
  fi
  def=$(default_port_for "$proto")
  if port_conflict_reason "$def" "$proto" >/dev/null 2>&1; then
    printf '%s' "$def"
    return 0
  fi
  random_free_port "$proto"
}

# ---------- 协议状态与服务管理 ----------
wg_installed_backend() {
  meta_get "$WG_SERVER_META" WG_BACKEND
}

wg_uses_anytls_binary() {
  [[ -f $WG_SERVER_META ]] \
    && [[ $(meta_get "$WG_SERVER_META" WG_BACKEND) == "userspace" ]] \
    && [[ -f $WG_SINGBOX_CFG ]]
}

unit_name_for() {
  case "$1" in
    ss) printf '%s' "$SS_UNIT_NAME" ;;
    socks) printf '%s' "$SOCKS_UNIT_NAME" ;;
    snell) printf '%s' "$SNELL_UNIT_NAME" ;;
    anytls) printf '%s' "$ANYTLS_UNIT_NAME" ;;
    wg)
      if [[ $(wg_installed_backend) == "kernel" ]]; then
        printf '%s' "$WG_KERNEL_UNIT_NAME"
      else
        printf '%s' "$WG_USERSPACE_UNIT_NAME"
      fi
      ;;
  esac
}

unit_path_for() {
  printf '%s/%s' "$UNITDIR" "$(unit_name_for "$1")"
}

systemd_exec_first_token() {
  local ufile=$1 raw="" tok=""
  [[ -f $ufile && -r $ufile ]] || return 1
  raw=$(sed -nE 's/^[[:space:]]*ExecStart[[:space:]]*=[[:space:]]*//p' "$ufile" | head -n1 || true)
  raw=$(printf '%s' "$raw" | sed -E 's/^[@:+!-]+[[:space:]]*//')
  [[ -n $raw ]] || return 1
  if [[ $raw == \"* ]]; then
    tok=${raw#\"}
    tok=${tok%%\"*}
  elif [[ $raw == \'* ]]; then
    tok=${raw#\'}
    tok=${tok%%\'*}
  else
    tok=${raw%%[[:space:]]*}
  fi
  [[ -n $tok ]] || return 1
  printf '%s' "$tok"
}

ss_exec_token_is_managed() {
  local tok=${1:-} base=""
  [[ -n $tok ]] || return 1
  base=$(basename -- "$tok" 2>/dev/null || printf '%s' "$tok")
  [[ $base == "ssserver" || $base == "ssservice" ]]
}

ss_unit_is_managed() {
  [[ -f $SS_UNIT ]] || return 1
  local exec_tok=""
  exec_tok=$(systemd_exec_first_token "$SS_UNIT" 2>/dev/null || true)
  ss_exec_token_is_managed "$exec_tok"
}

proto_installed() {
  case "$1" in
    ss) [[ -x $SS_BIN_SVC && -x $SS_BIN_SERVER && -f $SS_CFG && -f $SS_UNIT ]] && ss_unit_is_managed ;;
    socks) [[ -x $SS_BIN_SVC && -x $SS_BIN_LOCAL && -f $SOCKS_CFG && -f $SOCKS_AUTH ]] ;;
    snell) [[ -x $SNELL_BIN && -f $SNELL_CFG ]] ;;
    anytls) [[ -x $ANYTLS_BIN && -f $ANYTLS_CFG ]] ;;
    wg)
      [[ -f $WG_SERVER_META ]] || return 1
      case "$(wg_installed_backend)" in
        kernel) [[ -f $WG_KERNEL_CFG ]] ;;
        userspace) [[ -x $ANYTLS_BIN && -f $WG_SINGBOX_CFG ]] ;;
        *) return 1 ;;
      esac
      ;;
  esac
}

proto_running() {
  [[ $SKIP_SYSTEMD == "1" ]] && return 1
  local unit
  unit=$(unit_name_for "$1")
  [[ $(systemctl is-active "$unit" 2>/dev/null || true) == "active" ]]
}

status_badge() {
  local proto=$1
  if ! proto_installed "$proto"; then
    rn "未安装"
  elif proto_running "$proto"; then
    printf '%s 且 %s' "$(gn "已安装")" "$(gn "运行中")"
  elif [[ $SKIP_SYSTEMD == "1" ]]; then
    printf '%s (%s)' "$(gn "已安装")" "$(yn "跳过systemd")"
  else
    printf '%s 但 %s' "$(gn "已安装")" "$(yn "未运行")"
  fi
}

write_systemd_unit() {
  local unit_file=$1 desc=$2 exec_cmd=$3
  install -d -m 0755 "$UNITDIR"
  cat > "$unit_file" <<EOF
[Unit]
Description=${desc}
After=network-online.target
Wants=network-online.target

[Service]
LimitNOFILE=51200
Type=simple
User=root
Restart=on-failure
RestartSec=5s
ExecStart=${exec_cmd}

[Install]
WantedBy=multi-user.target
EOF
}

firewall_open() {
  local p=$1 mode=${2:-tcp_udp}
  if [[ $SKIP_FIREWALL == "1" ]]; then
    return 0
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep '^Status: active' >/dev/null; then
    [[ $mode == tcp || $mode == tcp_udp ]] && ufw allow "$p/tcp" >/dev/null 2>&1 || true
    [[ $mode == udp || $mode == tcp_udp ]] && ufw allow "$p/udp" >/dev/null 2>&1 || true
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    [[ $mode == tcp || $mode == tcp_udp ]] && firewall-cmd --permanent --add-port="$p/tcp" >/dev/null 2>&1 || true
    [[ $mode == udp || $mode == tcp_udp ]] && firewall-cmd --permanent --add-port="$p/udp" >/dev/null 2>&1 || true
    firewall-cmd --reload >/dev/null 2>&1 || true
  else
    local label="TCP+UDP"
    case "$mode" in
      tcp) label="TCP" ;;
      udp) label="UDP" ;;
      tcp_udp) label="TCP+UDP" ;;
    esac
    note "未检测到 ufw/firewalld，如开启了云防火墙请手动放行 ${p} (${label})!"
  fi
}

enable_systfo() {
  if [[ $SKIP_SYSTEMD == "1" ]]; then
    return 0
  fi
  command -v sysctl >/dev/null 2>&1 && sysctl -q -w net.ipv4.tcp_fastopen=3 >/dev/null 2>&1 || true
}

LAST_PORT_VERIFY_REASON=""

service_owns_listening_port() {
  local proto=$1 port=$2 unit main_pid="" ss_out="" line lp proto_col pid_info_seen=0
  LAST_PORT_VERIFY_REASON=""
  valid_port "$port" || { LAST_PORT_VERIFY_REASON="invalid_port"; return 1; }
  unit=$(unit_name_for "$proto")
  if [[ $proto == "wg" ]]; then
    if [[ $(wg_installed_backend) == "kernel" ]]; then
      if command -v wg >/dev/null 2>&1; then
        local wg_lp
        wg_lp=$(wg show "$WG_IFACE" listen-port 2>/dev/null | tr -d ' \r\n' || true)
        if [[ -n $wg_lp && $wg_lp == "$port" ]]; then
          return 0
        fi
      fi
      LAST_PORT_VERIFY_REASON="wg_iface_port_mismatch"
      return 1
    fi
    main_pid=$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)
    [[ $main_pid =~ ^[1-9][0-9]*$ ]] || { LAST_PORT_VERIFY_REASON="missing_main_pid"; return 1; }
    if command -v ss >/dev/null 2>&1; then
      ss_out=$(ss -H -ulnp 2>/dev/null || true)
      if printf '%s\n' "$ss_out" | grep -q 'users:('; then
        pid_info_seen=1
        while IFS= read -r line; do
          [[ $line == *"pid=${main_pid},"* || $line == *"pid=${main_pid})"* ]] || continue
          lp=$(printf '%s\n' "$line" | awk '{print $4}')
          lp=${lp##*:}
          lp=${lp%%\%*}
          [[ $lp == "$port" ]] && return 0
        done <<< "$ss_out"
        LAST_PORT_VERIFY_REASON="port_not_owned_by_pid"
        return 1
      fi
    fi
    if command -v lsof >/dev/null 2>&1; then
      pid_info_seen=1
      if lsof -nP -a -p "$main_pid" -iUDP:"$port" >/dev/null 2>&1; then
        return 0
      fi
    fi
    if (( pid_info_seen == 0 )); then
      LAST_PORT_VERIFY_REASON="pid_socket_info_unavailable"
    else
      LAST_PORT_VERIFY_REASON="port_not_owned_by_pid"
    fi
    return 1
  fi

  main_pid=$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)
  [[ $main_pid =~ ^[1-9][0-9]*$ ]] || { LAST_PORT_VERIFY_REASON="missing_main_pid"; return 1; }
  if command -v ss >/dev/null 2>&1; then
    ss_out=$(ss -H -tulnp 2>/dev/null || true)
    if printf '%s\n' "$ss_out" | grep -q 'users:('; then
      pid_info_seen=1
      while IFS= read -r line; do
        [[ $line == *"pid=${main_pid},"* || $line == *"pid=${main_pid})"* ]] || continue
        proto_col=$(printf '%s\n' "$line" | awk '{print $1}')
        [[ $proto == "anytls" && $proto_col != tcp* ]] && continue
        lp=$(printf '%s\n' "$line" | awk '{print $5}')
        lp=${lp##*:}
        lp=${lp%%\%*}
        [[ $lp == "$port" ]] && return 0
      done <<< "$ss_out"
      LAST_PORT_VERIFY_REASON="port_not_owned_by_pid"
      return 1
    fi
  fi
  if command -v lsof >/dev/null 2>&1; then
    pid_info_seen=1
    if lsof -nP -a -p "$main_pid" -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      return 0
    fi
  fi
  if (( pid_info_seen == 0 )); then
    LAST_PORT_VERIFY_REASON="pid_socket_info_unavailable"
  else
    LAST_PORT_VERIFY_REASON="port_not_owned_by_pid"
  fi
  return 1
}

_systemd_restart_and_verify_core() {
  local proto=$1 port=$2 do_enable=$3 unit i
  if [[ $SKIP_SYSTEMD == "1" ]]; then
    return 0
  fi
  valid_port "$port" || return 1
  unit=$(unit_name_for "$proto")
  systemctl daemon-reload >/dev/null 2>&1 || true
  if [[ $do_enable == "1" ]]; then
    systemctl enable "$unit" >/dev/null 2>&1 || true
  fi
  if ! systemctl restart "$unit"; then
    journalctl -u "$unit" -n 25 --no-pager >&2 || true
    return 1
  fi
  for ((i = 0; i < 10; i++)); do
    if proto_running "$proto" && service_owns_listening_port "$proto" "$port"; then
      sleep 0.5
      if proto_running "$proto" && service_owns_listening_port "$proto" "$port"; then
        return 0
      fi
    fi
    sleep 0.5
  done
  echo -e "${RED}服务 ${unit} 端口 ${port} 进程归属校验未通过 (${LAST_PORT_VERIFY_REASON:-unknown}).${RESET}" >&2
  journalctl -u "$unit" -n 25 --no-pager >&2 || true
  return 1
}

systemd_restart_and_verify_soft() {
  _systemd_restart_and_verify_core "$1" "$2" 0
}

systemd_apply_and_verify_soft() {
  _systemd_restart_and_verify_core "$1" "$2" 1
}

systemd_apply_and_verify() {
  local proto=$1 port=$2
  systemd_apply_and_verify_soft "$proto" "$port" \
    || die "$(proto_display_name "$proto") 启动或端口 ${port} 监听校验失败，请查看上方日志."
}

# ---------- 二进制下载、上游解析与更新 ----------
extract_github_tag() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.tag_name // empty' 2>/dev/null || true
  else
    awk -F'"' '/"tag_name"[[:space:]]*:/ { if (!seen) { print $4; seen=1 } }'
  fi
}

extract_github_asset_digest() {
  local asset_name=$1 json digest=""
  json=$(cat)
  [[ -n $json ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    digest=$(printf '%s' "$json" | jq -r --arg n "$asset_name" '.assets[]? | select(.name == $n) | .digest // empty' 2>/dev/null | head -n1 || true)
  elif command -v python3 >/dev/null 2>&1; then
    digest=$(printf '%s' "$json" | python3 -c '
import json, sys
name = sys.argv[1]
try:
    data = json.load(sys.stdin)
    for a in data.get("assets", []):
        if a.get("name") == name:
            print(a.get("digest") or "")
            break
except Exception:
    pass
' "$asset_name" 2>/dev/null || true)
  else
    digest=$(printf '%s\n' "$json" | awk -v target="$asset_name" '
      /"name"[[:space:]]*:/ {
        in_target = (index($0, "\"" target "\"") > 0)
      }
      in_target && /"digest"[[:space:]]*:/ {
        val = $0
        sub(/^.*"digest"[[:space:]]*:[[:space:]]*"/, "", val)
        sub(/".*$/, "", val)
        print val
        exit
      }
    ' 2>/dev/null || true)
  fi
  [[ -n $digest ]] || return 0
  local stripped=${digest#sha256:}
  if [[ $stripped =~ ^[0-9a-fA-F]{64}$ ]]; then
    printf '%s' "$stripped"
  else
    printf 'MALFORMED:%s' "$digest"
  fi
}

singbox_pinned_sha256_for_arch() {
  case "${1:-$(arch_singbox)}" in
    amd64) printf '%s' "$SINGBOX_FALLBACK_SHA256_AMD64" ;;
    arm64) printf '%s' "$SINGBOX_FALLBACK_SHA256_ARM64" ;;
    *) printf '' ;;
  esac
}

github_latest_tag_via_redirect() {
  local repo=$1 eff=""
  eff=$(curl -fsSLI --max-time "$UPSTREAM_TIMEOUT" -o /dev/null -w '%{url_effective}' "https://github.com/${repo}/releases/latest" 2>/dev/null || true)
  if [[ $eff =~ /releases/tag/([^/?#]+) ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
}

resolve_ss_latest() {
  [[ -n $CACHED_SS_LATEST ]] && return 0
  if [[ $OFFLINE_FALLBACK == "1" ]]; then
    CACHED_SS_LATEST=$SS_FALLBACK_VER
    CACHED_SS_SOURCE="offline"
    return 0
  fi
  local json tag=""
  if json=$(curl -fsS --max-time "$UPSTREAM_TIMEOUT" "https://api.github.com/repos/shadowsocks/shadowsocks-rust/releases/latest" 2>/dev/null); then
    tag=$(printf '%s\n' "$json" | extract_github_tag)
    [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || tag=""
  fi
  if [[ -n $tag ]]; then
    CACHED_SS_LATEST=$tag
    CACHED_SS_SOURCE="github-api"
    return 0
  fi
  tag=$(github_latest_tag_via_redirect "shadowsocks/shadowsocks-rust" || true)
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || tag=""
  if [[ -n $tag ]]; then
    CACHED_SS_LATEST=$tag
    CACHED_SS_SOURCE="github-redirect"
    return 0
  fi
  CACHED_SS_LATEST=$SS_FALLBACK_VER
  CACHED_SS_SOURCE="fallback"
}

latest_ss_version() {
  resolve_ss_latest
  printf '%s' "$CACHED_SS_LATEST"
}

resolve_singbox_latest() {
  local go_arch=${1:-$(arch_singbox)}
  if [[ -n $CACHED_SINGBOX_TAG && $CACHED_SINGBOX_ARCH == "$go_arch" ]]; then
    return 0
  fi
  CACHED_SINGBOX_ARCH=$go_arch
  if [[ $OFFLINE_FALLBACK == "1" ]]; then
    CACHED_SINGBOX_TAG=$SINGBOX_FALLBACK_VER
    CACHED_SINGBOX_DIGEST=$(singbox_pinned_sha256_for_arch "$go_arch")
    CACHED_SINGBOX_SOURCE="offline"
    CACHED_SINGBOX_DIGEST_STATUS=$([[ -n $CACHED_SINGBOX_DIGEST ]] && printf 'pinned' || printf 'missing')
    return 0
  fi
  local json tag="" digest="" ver_no_v expected_name src=""
  if json=$(curl -fsS --max-time "$UPSTREAM_TIMEOUT" "https://api.github.com/repos/SagerNet/sing-box/releases/latest" 2>/dev/null); then
    tag=$(printf '%s\n' "$json" | extract_github_tag)
    [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || tag=""
    if [[ -n $tag ]]; then
      src="github-api"
      ver_no_v=${tag#v}
      expected_name="sing-box-${ver_no_v}-linux-${go_arch}.tar.gz"
      digest=$(printf '%s\n' "$json" | extract_github_asset_digest "$expected_name" || true)
    fi
  fi
  if [[ -z $tag ]]; then
    tag=$(github_latest_tag_via_redirect "SagerNet/sing-box" || true)
    [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || tag=""
    if [[ -n $tag ]]; then
      src="github-redirect"
    fi
    digest=""
  fi
  if [[ -n $tag ]]; then
    CACHED_SINGBOX_TAG=$tag
    CACHED_SINGBOX_SOURCE=$src
    if [[ $digest == MALFORMED:* ]]; then
      CACHED_SINGBOX_DIGEST=""
      CACHED_SINGBOX_DIGEST_STATUS="malformed"
    elif [[ $digest =~ ^[0-9a-fA-F]{64}$ ]]; then
      CACHED_SINGBOX_DIGEST=$digest
      CACHED_SINGBOX_DIGEST_STATUS="verified"
    elif [[ $tag == "$SINGBOX_FALLBACK_VER" ]]; then
      CACHED_SINGBOX_DIGEST=$(singbox_pinned_sha256_for_arch "$go_arch")
      CACHED_SINGBOX_DIGEST_STATUS=$([[ -n $CACHED_SINGBOX_DIGEST ]] && printf 'pinned' || printf 'missing')
    else
      CACHED_SINGBOX_DIGEST=""
      CACHED_SINGBOX_DIGEST_STATUS="missing"
    fi
  else
    CACHED_SINGBOX_TAG=$SINGBOX_FALLBACK_VER
    CACHED_SINGBOX_SOURCE="fallback"
    CACHED_SINGBOX_DIGEST=$(singbox_pinned_sha256_for_arch "$go_arch")
    CACHED_SINGBOX_DIGEST_STATUS=$([[ -n $CACHED_SINGBOX_DIGEST ]] && printf 'pinned' || printf 'missing')
  fi
}

latest_singbox_release() {
  local archive=$1 go_arch
  if [[ $archive == *-linux-arm64.tar.gz ]]; then
    go_arch="arm64"
  elif [[ $archive == *-linux-amd64.tar.gz ]]; then
    go_arch="amd64"
  else
    go_arch=$(arch_singbox)
  fi
  resolve_singbox_latest "$go_arch"
  printf '%s|%s\n' "$CACHED_SINGBOX_TAG" "$CACHED_SINGBOX_DIGEST"
}

resolve_snell_kb() {
  if [[ $CACHED_SNELL_KB_FETCHED == "1" ]]; then
    return 0
  fi
  CACHED_SNELL_KB_FETCHED="1"
  if [[ $OFFLINE_FALLBACK == "1" ]]; then
    CACHED_SNELL_KB_HTML=""
    return 0
  fi
  local html=""
  html=$(curl -fsSL --max-time "$UPSTREAM_TIMEOUT" "$SNELL_KB_URL" 2>/dev/null || true)
  if [[ -z $html ]]; then
    html=$(curl -fsSL --max-time "$UPSTREAM_TIMEOUT" "$SNELL_KB_ZH_URL" 2>/dev/null || true)
  fi
  CACHED_SNELL_KB_HTML=$html
}

resolve_snell_latest() {
  local major=${1:-6} arch fallback
  case "$major" in
    6)
      [[ -n $CACHED_SNELL_V6_LATEST ]] && return 0
      fallback=$SNELL_V6_FALLBACK_VER
      ;;
    5)
      [[ -n $CACHED_SNELL_V5_LATEST ]] && return 0
      fallback=$SNELL_V5_FALLBACK_VER
      ;;
    *)
      die "不支持的 Snell 版本: ${major} (仅支持 6 或 5)."
      ;;
  esac

  if [[ $OFFLINE_FALLBACK == "1" ]]; then
    if [[ $major == "6" ]]; then
      CACHED_SNELL_V6_LATEST=$fallback
      CACHED_SNELL_V6_SOURCE="offline"
    else
      CACHED_SNELL_V5_LATEST=$fallback
      CACHED_SNELL_V5_SOURCE="offline"
    fi
    return 0
  fi

  arch=$(arch_snell)
  resolve_snell_kb

  local url_cands="" text_cands="" kb_cands="" all_cands="" cand resolved="" src="fallback"
  if [[ -n $CACHED_SNELL_KB_HTML ]]; then
    url_cands=$(printf '%s' "$CACHED_SNELL_KB_HTML" \
      | grep -oE "https://dl\.nssurge\.com/snell/snell-server-v${major}\.[0-9]+\.[0-9]+-linux-" 2>/dev/null \
      | grep -oE "v${major}\.[0-9]+\.[0-9]+" 2>/dev/null || true)
    text_cands=$(printf '%s' "$CACHED_SNELL_KB_HTML" \
      | grep -oE "\bv${major}\.[0-9]+\.[0-9]+\b" 2>/dev/null || true)
  fi

  kb_cands=$(printf '%s\n%s\n' "$url_cands" "$text_cands" \
    | grep -E "^v${major}\.[0-9]+\.[0-9]+$" 2>/dev/null \
    | sort -Vu -r || true)

  all_cands=$(printf '%s\n%s\n' "$kb_cands" "$fallback" \
    | grep -E "^v${major}\.[0-9]+\.[0-9]+$" 2>/dev/null \
    | sort -Vu -r | head -n 8 || true)

  while IFS= read -r cand; do
    [[ -n $cand ]] || continue
    if curl -fsSI --max-time 8 "https://dl.nssurge.com/snell/snell-server-${cand}-linux-${arch}.zip" >/dev/null 2>&1; then
      resolved=$cand
      if [[ -n $kb_cands ]] && printf '%s\n' "$kb_cands" | grep -Fxq "$cand"; then
        src="surge-kb"
      else
        src="fallback-head"
      fi
      break
    fi
  done <<< "$all_cands"

  if [[ -z $resolved ]]; then
    resolved=$fallback
    src="fallback"
  fi

  if [[ $major == "6" ]]; then
    CACHED_SNELL_V6_LATEST=$resolved
    CACHED_SNELL_V6_SOURCE=$src
  else
    CACHED_SNELL_V5_LATEST=$resolved
    CACHED_SNELL_V5_SOURCE=$src
  fi

  if [[ -z $CACHED_SNELL_NEW_MAJOR && -n $CACHED_SNELL_KB_HTML ]]; then
    local new_cands="" nc
    new_cands=$(printf '%s' "$CACHED_SNELL_KB_HTML" \
      | grep -oE 'https://dl\.nssurge\.com/snell/snell-server-v([7-9]|[1-9][0-9]+)\.[0-9]+\.[0-9]+-linux-' 2>/dev/null \
      | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' 2>/dev/null \
      | sort -Vu -r || true)
    for nc in $new_cands; do
      if curl -fsSI --max-time 8 "https://dl.nssurge.com/snell/snell-server-${nc}-linux-${arch}.zip" >/dev/null 2>&1; then
        CACHED_SNELL_NEW_MAJOR=$nc
        break
      fi
    done
  fi
}

latest_snell_version() {
  local major=${1:-6}
  resolve_snell_latest "$major"
  case "$major" in
    6) printf '%s' "$CACHED_SNELL_V6_LATEST" ;;
    5) printf '%s' "$CACHED_SNELL_V5_LATEST" ;;
  esac
}

resolve_script_latest() {
  [[ -n $CACHED_SCRIPT_LATEST ]] && return 0
  if [[ $OFFLINE_FALLBACK == "1" ]]; then
    CACHED_SCRIPT_SOURCE="offline"
    return 0
  fi
  local remote_ver=""
  remote_ver=$(curl -fsSL --max-time "$UPSTREAM_TIMEOUT" "$SELF_URL" 2>/dev/null \
    | sed -nE 's/^SH_VER="([^"]*)"[[:space:]]*$/\1/p' | head -n1 || true)
  if [[ $remote_ver =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    CACHED_SCRIPT_LATEST="v${remote_ver#v}"
    CACHED_SCRIPT_SOURCE="github-raw"
  else
    CACHED_SCRIPT_LATEST=""
    CACHED_SCRIPT_SOURCE="failed"
  fi
}

ensure_ss_links() {
  if [[ -f $SS_BIN_LEGACY && ! -L $SS_BIN_LEGACY && ! -e "${SS_BIN_LEGACY}.glibc-bak" ]]; then
    mv "$SS_BIN_LEGACY" "${SS_BIN_LEGACY}.glibc-bak" || return 1
  fi
  ln -sfn "$SS_BIN_SVC" "$SS_BIN_LEGACY" || return 1
  ln -sfn "$SS_BIN_SVC" "$SS_BIN_SERVER" || return 1
  ln -sfn "$SS_BIN_SVC" "$SS_BIN_LOCAL" || return 1
  return 0
}

stage_ss_binary() {
  local out_path=$1 ver=${2:-} target tmp archive sha
  if ! target=$(arch_ss_target) || [[ -z $target ]]; then
    echo -e "${RED}不支持的 shadowsocks-rust 架构.${RESET}" >&2
    return 1
  fi
  if [[ -z $ver ]]; then
    resolve_ss_latest
    ver=$CACHED_SS_LATEST
  fi
  if ! tmp=$(mktemp -d) || [[ -z $tmp || ! -d $tmp ]]; then
    echo -e "${RED}创建临时目录失败.${RESET}" >&2
    return 1
  fi
  archive="shadowsocks-${ver}.${target}.tar.xz"
  sha="${archive}.sha256"
  info "下载 shadowsocks-rust ${ver} (${target})..."
  if ! curl -fL --retry 3 -o "$tmp/$archive" "https://github.com/shadowsocks/shadowsocks-rust/releases/download/${ver}/${archive}"; then
    rm -rf "$tmp"
    echo -e "${RED}shadowsocks-rust 下载失败.${RESET}" >&2
    return 1
  fi
  if ! curl -fL --retry 3 -o "$tmp/$sha" "https://github.com/shadowsocks/shadowsocks-rust/releases/download/${ver}/${sha}"; then
    rm -rf "$tmp"
    echo -e "${RED}shadowsocks-rust SHA256 校验文件下载失败.${RESET}" >&2
    return 1
  fi
  if ! (cd "$tmp" && sha256sum -c "$sha" >/dev/null); then
    rm -rf "$tmp"
    echo -e "${RED}shadowsocks-rust SHA256 校验失败.${RESET}" >&2
    return 1
  fi
  if ! mkdir -p "$tmp/extract"; then
    rm -rf "$tmp"
    echo -e "${RED}创建解压目录失败.${RESET}" >&2
    return 1
  fi
  if ! tar -xJf "$tmp/$archive" -C "$tmp/extract" ssservice || [[ ! -f $tmp/extract/ssservice ]]; then
    rm -rf "$tmp"
    echo -e "${RED}shadowsocks-rust 解压失败或压缩包内未找到 ssservice.${RESET}" >&2
    return 1
  fi
  if ! install -m 0755 "$tmp/extract/ssservice" "$out_path"; then
    rm -rf "$tmp" "$out_path"
    echo -e "${RED}ssservice 写入临时文件失败.${RESET}" >&2
    return 1
  fi
  rm -rf "$tmp"
  if ! "$out_path" --version >/dev/null 2>&1; then
    rm -f "$out_path"
    echo -e "${RED}ssservice 二进制可执行性自检失败.${RESET}" >&2
    return 1
  fi
  return 0
}

download_ss_binary() {
  ensure_bindir || die '创建二进制目录失败.'
  stage_ss_binary "${SS_BIN_SVC}.new" "${1:-}" || die 'shadowsocks-rust 下载或校验失败.'
  mv -f "${SS_BIN_SVC}.new" "$SS_BIN_SVC" || die '安装 ssservice 失败.'
  ensure_ss_links || die '创建 shadowsocks-rust 符号链接失败.'
}

ensure_ss_binary() {
  local force=${1:-0}
  if [[ $force != "1" && -x $SS_BIN_SVC ]]; then
    ensure_ss_links || return 1
    return 0
  fi
  download_ss_binary
}

stage_snell_binary() {
  local ver_major=$1 out_path=$2 ver_full=${3:-} arch url tmp zipfile vout=""
  if [[ -z $ver_full ]]; then
    resolve_snell_latest "$ver_major"
    case "$ver_major" in
      6) ver_full=$CACHED_SNELL_V6_LATEST ;;
      5) ver_full=$CACHED_SNELL_V5_LATEST ;;
    esac
  fi
  if ! arch=$(arch_snell) || [[ -z $arch ]]; then
    echo -e "${RED}不支持的 Snell 架构.${RESET}" >&2
    return 1
  fi
  if ! ensure_unzip_tool; then
    echo -e "${RED}准备解压工具失败.${RESET}" >&2
    return 1
  fi
  if [[ $ver_major == "6" ]] && ! ensure_libstdcpp_for_snell6; then
    echo -e "${RED}准备 Snell v6 运行库 libstdc++6 失败.${RESET}" >&2
    return 1
  fi
  if ! tmp=$(mktemp -d) || [[ -z $tmp || ! -d $tmp ]]; then
    echo -e "${RED}创建临时目录失败.${RESET}" >&2
    return 1
  fi
  zipfile="snell-server-${ver_full}-linux-${arch}.zip"
  url="https://dl.nssurge.com/snell/${zipfile}"
  info "下载 Snell Server ${ver_full} (${arch})..."
  if ! curl -fL --retry 3 -o "$tmp/$zipfile" "$url"; then
    rm -rf "$tmp"
    echo -e "${RED}Snell ${ver_full} 下载失败.${RESET}" >&2
    return 1
  fi
  if ! mkdir -p "$tmp/extract"; then
    rm -rf "$tmp"
    echo -e "${RED}创建解压目录失败.${RESET}" >&2
    return 1
  fi
  if command -v unzip >/dev/null 2>&1; then
    if ! unzip -oq "$tmp/$zipfile" -d "$tmp/extract"; then
      rm -rf "$tmp"
      echo -e "${RED}Snell 解压失败.${RESET}" >&2
      return 1
    fi
  else
    if ! python3 -m zipfile -e "$tmp/$zipfile" "$tmp/extract"; then
      rm -rf "$tmp"
      echo -e "${RED}Snell 解压失败.${RESET}" >&2
      return 1
    fi
  fi
  if [[ ! -f $tmp/extract/snell-server ]]; then
    rm -rf "$tmp"
    echo -e "${RED}压缩包内未找到 snell-server.${RESET}" >&2
    return 1
  fi
  if ! install -m 0755 "$tmp/extract/snell-server" "$out_path"; then
    rm -rf "$tmp" "$out_path"
    echo -e "${RED}snell-server 写入临时文件失败.${RESET}" >&2
    return 1
  fi
  rm -rf "$tmp"
  vout=$("$out_path" -v 2>&1 || true)
  if [[ -z $vout || $vout == *"error while loading shared libraries"* || $vout == *"Exec format error"* || $vout == *"cannot execute binary file"* ]]; then
    rm -f "$out_path"
    echo -e "${RED}snell-server 可执行性自检失败: ${vout}${RESET}" >&2
    return 1
  fi
  SNELL_LAST_DOWNLOADED_VER=$ver_full
  return 0
}

download_snell_binary() {
  ensure_bindir || die '创建二进制目录失败.'
  stage_snell_binary "$1" "${SNELL_BIN}.new" "${2:-}" || die 'Snell 下载或校验失败.'
  mv -f "${SNELL_BIN}.new" "$SNELL_BIN" || die '安装 snell-server 失败.'
}

stage_anytls_binary() {
  local out_path=$1 ver_override=${2:-} go_arch ver ver_no_v digest="" digest_status="" src_label="" tmp archive extracted
  if ! go_arch=$(arch_singbox) || [[ -z $go_arch ]]; then
    echo -e "${RED}不支持的 sing-box 架构.${RESET}" >&2
    return 1
  fi
  if [[ -n $ver_override ]]; then
    ver=$ver_override
    src_label="override"
    if [[ $ver == "$SINGBOX_FALLBACK_VER" ]]; then
      digest=$(singbox_pinned_sha256_for_arch "$go_arch")
      digest_status=$([[ -n $digest ]] && printf 'pinned' || printf 'missing')
    else
      digest_status="missing"
    fi
  else
    resolve_singbox_latest "$go_arch"
    ver=$CACHED_SINGBOX_TAG
    digest=$CACHED_SINGBOX_DIGEST
    digest_status=$CACHED_SINGBOX_DIGEST_STATUS
    src_label=${CACHED_SINGBOX_SOURCE:-unknown}
  fi
  if [[ $digest_status == "malformed" ]]; then
    echo -e "${RED}sing-box 发布资产的 SHA256 摘要格式异常，已中止下载.${RESET}" >&2
    return 1
  fi
  ver_no_v=${ver#v}
  archive="sing-box-${ver_no_v}-linux-${go_arch}.tar.gz"
  if ! tmp=$(mktemp -d) || [[ -z $tmp || ! -d $tmp ]]; then
    echo -e "${RED}创建临时目录失败.${RESET}" >&2
    return 1
  fi
  info "下载 AnyTLS 内核 sing-box ${ver} (linux-${go_arch})..."
  if ! curl -fL --retry 3 -o "$tmp/$archive" "https://github.com/SagerNet/sing-box/releases/download/${ver}/${archive}"; then
    rm -rf "$tmp"
    echo -e "${RED}sing-box 下载失败.${RESET}" >&2
    return 1
  fi
  if [[ -n $digest && $digest =~ ^[0-9a-fA-F]{64}$ ]]; then
    if ! printf '%s  %s\n' "$digest" "$tmp/$archive" | sha256sum -c - >/dev/null; then
      rm -rf "$tmp"
      echo -e "${RED}sing-box SHA256 校验失败.${RESET}" >&2
      return 1
    fi
    info "sing-box SHA256 校验通过 (${digest_status:-verified})."
  else
    note "提示: 当前未获取到 sing-box ${ver} 官方 SHA256 摘要 (来源: ${src_label})，跳过摘要校验。"
  fi
  if ! mkdir -p "$tmp/extract"; then
    rm -rf "$tmp"
    echo -e "${RED}创建解压目录失败.${RESET}" >&2
    return 1
  fi
  if ! tar -xzf "$tmp/$archive" -C "$tmp/extract" "sing-box-${ver_no_v}-linux-${go_arch}/sing-box" 2>/dev/null \
    && ! tar -xzf "$tmp/$archive" -C "$tmp/extract"; then
    rm -rf "$tmp"
    echo -e "${RED}sing-box 解压失败.${RESET}" >&2
    return 1
  fi
  extracted=$(find "$tmp/extract" -type f -name sing-box | head -n1 || true)
  if [[ -z $extracted || ! -f $extracted ]]; then
    rm -rf "$tmp"
    echo -e "${RED}压缩包内未找到 sing-box.${RESET}" >&2
    return 1
  fi
  if ! install -m 0755 "$extracted" "$out_path"; then
    rm -rf "$tmp" "$out_path"
    echo -e "${RED}sing-box 写入临时文件失败.${RESET}" >&2
    return 1
  fi
  rm -rf "$tmp"
  if ! "$out_path" version >/dev/null 2>&1; then
    rm -f "$out_path"
    echo -e "${RED}sing-box 二进制可执行性自检失败.${RESET}" >&2
    return 1
  fi
  return 0
}

download_anytls_binary() {
  ensure_bindir || die '创建二进制目录失败.'
  stage_anytls_binary "${ANYTLS_BIN}.new" "${1:-}" || die 'sing-box 下载或校验失败.'
  mv -f "${ANYTLS_BIN}.new" "$ANYTLS_BIN" || die '安装 ss-rust-anytls 失败.'
}

ensure_anytls_binary() {
  local force=${1:-0}
  if [[ $force != "1" && -x $ANYTLS_BIN ]]; then
    return 0
  fi
  download_anytls_binary
}

installed_ss_version() {
  [[ -x $SS_BIN_SVC ]] || return 0
  local out
  out=$("$SS_BIN_SVC" --version 2>/dev/null | head -n1 || true)
  normalize_ver "$out"
}

installed_snell_full_version() {
  local out="" ver=""
  if [[ -x $SNELL_BIN ]]; then
    out=$("$SNELL_BIN" -v 2>&1 | head -n1 || true)
    ver=$(printf '%s' "$out" | grep -oE 'snell-server[[:space:]]+v?[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?' | head -n1 || true)
    if [[ -n $ver ]]; then
      ver=$(normalize_ver "$ver")
    else
      ver=$(printf '%s' "$out" | grep -oE 'v[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?' | head -n1 || true)
    fi
    if [[ -z $ver ]]; then
      ver=$(normalize_ver "$out")
    fi
  fi
  if [[ -z $ver && -f $SNELL_META ]]; then
    ver=$(meta_get "$SNELL_META" SNELL_FULL_VER)
    ver=$(normalize_ver "$ver")
  fi
  printf '%s' "$ver"
}

installed_anytls_version() {
  [[ -x $ANYTLS_BIN ]] || return 0
  local out
  out=$("$ANYTLS_BIN" version 2>/dev/null | head -n1 || true)
  normalize_ver "$out"
}

wg_kernel_apt_installed() {
  dpkg-query -W -f='${Version}\n' wireguard-tools 2>/dev/null | tr -d ' \r\n' || true
}

wg_kernel_apt_candidate() {
  apt-cache policy wireguard-tools 2>/dev/null | awk '/Candidate:/ {print $2; exit}' | tr -d ' \r\n' || true
}

# ==========================================================
# 协议 1: Shadowsocks / SS2022
# ==========================================================
write_ss_config() {
  local port=$1 cipher=$2 password=$3 tfo=$4 listen_ip
  listen_ip=$(listen_addr_dual)
  write_secret_file "$SS_CFG" <<EOF
{"server":"$(json_escape "$listen_ip")","server_port":${port},"password":"$(json_escape "$password")","method":"$(json_escape "$cipher")","fast_open":${tfo},"mode":"tcp_and_udp","user":"nobody","timeout":300,"nameserver":"1.1.1.1"}
EOF
}

read_ss_config() {
  [[ -f $SS_CFG ]] || die "未找到 Shadowsocks 配置文件: ${SS_CFG}"
  ss_port=$(json_read_bare "$SS_CFG" '.server_port // empty' 'server_port')
  ss_cipher=$(json_read_str "$SS_CFG" '.method // empty' 'method')
  ss_password=$(json_read_str "$SS_CFG" '.password // empty' 'password')
  ss_tfo=$(json_read_bare "$SS_CFG" 'if .fast_open == true then "true" else "false" end' 'fast_open')
  [[ $ss_tfo == "true" || $ss_tfo == "false" ]] || ss_tfo="false"
}

install_ss_core() {
  local port=$1 cipher=${2:-aes-256-gcm} password=${3:-} tfo=${4:-true}
  assert_port_available "$port" ss
  valid_method "$cipher" || die "不支持的加密方式: ${cipher} (支持: ${METHODS[*]})"
  if [[ -n $password ]]; then
    ss_password_ok "$cipher" "$password" || die "密码与加密方式 ${cipher} 不兼容 (SS2022 须保留 Base64 '=' 填充且解码为 16/32 字节)."
  fi
  ensure_ss_binary
  if [[ -z $password ]]; then
    password=$(gen_ss_password "$cipher")
  fi
  write_ss_config "$port" "$cipher" "$password" "$tfo"
  write_systemd_unit "$SS_UNIT" "Shadowsocks Rust Service" "${SS_BIN_SERVER} -c ${SS_CFG}"
  firewall_open "$port" tcp_udp
  [[ $tfo == "true" ]] && enable_systfo
  systemd_apply_and_verify ss "$port"
  hr
  echo -e " Shadowsocks / SS2022 已部署"
  echo -e " 端口：$(gn "$port")"
  echo -e " 加密：$(gn "$cipher")"
  echo -e " 密码：$(gn "$password")"
  echo -e " TFO ：$(gn "$tfo")"
  hr
}

ss_share_uri() {
  local host=$1 port=$2 cipher=$3 password=$4 tag=$5
  if [[ $cipher == 2022-* ]]; then
    printf 'ss://%s:%s@%s:%s#%s' "$cipher" "$(urlencode "$password")" "$(uri_host "$host")" "$port" "$(urlencode "$tag")"
  else
    printf 'ss://%s@%s:%s#%s' "$(b64url_nopad "${cipher}:${password}")" "$(uri_host "$host")" "$port" "$(urlencode "$tag")"
  fi
}

view_ss() {
  proto_installed ss || die "Shadowsocks 尚未安装."
  read_ss_config
  local ipv4 ipv6 tag node
  ipv4=$(get_ip4); ipv6=$(get_ip6); tag=$(node_tag); node="${tag}-SS"
  echo && echo -e "$(cn "Shadowsocks / SS2022 配置：")"
  echo "————————————————————————————————————————"
  [[ $ipv4 != IPv4_Error ]] && echo -e " 地址 (IPv4)：$(gn "$ipv4")"
  [[ $ipv6 != IPv6_Error ]] && echo -e " 地址 (IPv6)：$(gn "$ipv6")"
  echo -e " 端口：$(gn "$ss_port")"
  echo -e " 加密：$(gn "$ss_cipher")"
  echo -e " 密码：$(gn "$ss_password")"
  echo -e " TFO ：$(gn "$ss_tfo")"
  echo "————————————————————————————————————————"
  echo -e "$(yn "URI 分享链接：")"
  [[ $ipv4 != IPv4_Error ]] && echo " $(ss_share_uri "$ipv4" "$ss_port" "$ss_cipher" "$ss_password" "$node")"
  [[ $ipv6 != IPv6_Error ]] && echo " $(ss_share_uri "$ipv6" "$ss_port" "$ss_cipher" "$ss_password" "${node}-v6")"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Surge 配置：")"
  [[ $ipv4 != IPv4_Error ]] && echo "${node} = ss, ${ipv4}, ${ss_port}, encrypt-method=${ss_cipher}, password=${ss_password}, tfo=${ss_tfo}, udp-relay=true, ecn=true"
  [[ $ipv6 != IPv6_Error ]] && echo "${node}-v6 = ss, ${ipv6}, ${ss_port}, encrypt-method=${ss_cipher}, password=${ss_password}, tfo=${ss_tfo}, udp-relay=true, ecn=true"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Clash (Mihomo) YAML：")"
  local clash_ip=$ipv4; [[ $clash_ip == IPv4_Error ]] && clash_ip=$ipv6
  cat <<EOF
- name: "${node}"
  type: ss
  server: ${clash_ip}
  port: ${ss_port}
  cipher: ${ss_cipher}
  password: "${ss_password}"
  udp: true
  tfo: ${ss_tfo}
EOF
  echo "————————————————————————————————————————"
  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} > 0 )); then
    echo -e " $(yn "第三方/旧版协议检测"): 发现 $(yn "${#LEGACY_IDS[@]}") 项 (${LEGACY_IDS[*]})"
    echo -e "    提示: 可执行 ./ss-rust.sh detect 查看详情，或 ./ss-rust.sh clean-legacy 清理。"
    echo "————————————————————————————————————————"
  fi
  echo
}

# ==========================================================
# 协议 2: SOCKS5 (强制 RFC 1929 用户名+密码认证)
# ==========================================================
write_socks_config() {
  local port=$1 user=$2 pass=$3 listen_ip
  listen_ip=$(listen_addr_dual)
  write_secret_file "$SOCKS_AUTH" <<EOF
{"password":{"users":[{"user_name":"$(json_escape "$user")","password":"$(json_escape "$pass")"}]}}
EOF
  write_secret_file "$SOCKS_CFG" <<EOF
{"locals":[{"protocol":"socks","local_address":"$(json_escape "$listen_ip")","local_port":${port},"mode":"tcp_and_udp","socks5_auth_config_path":"$(json_escape "$SOCKS_AUTH")"}],"servers":[],"timeout":300}
EOF
}

read_socks_config() {
  [[ -f $SOCKS_CFG && -f $SOCKS_AUTH ]] || die "未找到 SOCKS5 配置文件."
  socks_port=$(json_read_bare "$SOCKS_CFG" '.locals[0].local_port // empty' 'local_port')
  socks_user=$(json_read_str "$SOCKS_AUTH" '.password.users[0].user_name // empty' 'user_name')
  socks_pass=$(json_read_str "$SOCKS_AUTH" '.password.users[0].password // empty' 'password')
}

install_socks_core() {
  local port=$1 user=${2:-} pass=${3:-}
  assert_port_available "$port" socks
  [[ -z $user ]] && user=$(gen_socks_username)
  [[ -z $pass ]] && pass=$(gen_socks_password)
  validate_safe_credential "$user" "SOCKS5 用户名" || exit 1
  validate_safe_credential "$pass" "SOCKS5 密码" || exit 1
  (( ${#user} <= 255 && ${#pass} <= 255 )) || die "SOCKS5 用户名和密码长度均不能超过 255 字节 (RFC 1929)."
  ensure_ss_binary
  write_socks_config "$port" "$user" "$pass"
  write_systemd_unit "$SOCKS_UNIT" "Shadowsocks Rust SOCKS5 Service (RFC 1929 Auth)" "${SS_BIN_LOCAL} -c ${SOCKS_CFG}"
  firewall_open "$port" tcp_udp
  systemd_apply_and_verify socks "$port"
  hr
  echo -e " SOCKS5 (强制认证) 已部署"
  echo -e " 端口  ：$(gn "$port")"
  echo -e " 用户名：$(gn "$user")"
  echo -e " 密码  ：$(gn "$pass")"
  echo -e " 认证  ：$(gn "RFC 1929 Username/Password (强制)")"
  hr
}

view_socks() {
  proto_installed socks || die "SOCKS5 尚未安装."
  read_socks_config
  local ipv4 ipv6 tag node u_enc p_enc
  ipv4=$(get_ip4); ipv6=$(get_ip6); tag=$(node_tag); node="${tag}-SOCKS5"
  u_enc=$(urlencode "$socks_user"); p_enc=$(urlencode "$socks_pass")
  echo && echo -e "$(cn "SOCKS5 (强制认证) 配置：")"
  echo "————————————————————————————————————————"
  [[ $ipv4 != IPv4_Error ]] && echo -e " 地址 (IPv4)：$(gn "$ipv4")"
  [[ $ipv6 != IPv6_Error ]] && echo -e " 地址 (IPv6)：$(gn "$ipv6")"
  echo -e " 端口  ：$(gn "$socks_port")"
  echo -e " 用户名：$(gn "$socks_user")"
  echo -e " 密码  ：$(gn "$socks_pass")"
  echo -e " 认证  ：$(gn "RFC 1929 Username/Password")"
  echo "————————————————————————————————————————"
  echo -e "$(yn "URI 分享链接：")"
  [[ $ipv4 != IPv4_Error ]] && echo " socks5://${u_enc}:${p_enc}@$(uri_host "$ipv4"):${socks_port}#$(urlencode "$node")"
  [[ $ipv6 != IPv6_Error ]] && echo " socks5://${u_enc}:${p_enc}@$(uri_host "$ipv6"):${socks_port}#$(urlencode "${node}-v6")"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Surge 配置：")"
  [[ $ipv4 != IPv4_Error ]] && echo "${node} = socks5, ${ipv4}, ${socks_port}, username=${socks_user}, password=${socks_pass}, udp-relay=true"
  [[ $ipv6 != IPv6_Error ]] && echo "${node}-v6 = socks5, ${ipv6}, ${socks_port}, username=${socks_user}, password=${socks_pass}, udp-relay=true"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Clash (Mihomo) YAML：")"
  local clash_ip=$ipv4; [[ $clash_ip == IPv4_Error ]] && clash_ip=$ipv6
  cat <<EOF
- name: "${node}"
  type: socks5
  server: ${clash_ip}
  port: ${socks_port}
  username: "${socks_user}"
  password: "${socks_pass}"
  udp: true
EOF
  echo "————————————————————————————————————————"
  echo -e "$(yn "自测命令：")"
  echo " curl --socks5-hostname \"${socks_user}:${socks_pass}@$(uri_host "$clash_ip"):${socks_port}\" https://ip.sb"
  echo "————————————————————————————————————————"
  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} > 0 )); then
    echo -e " $(yn "第三方/旧版协议检测"): 发现 $(yn "${#LEGACY_IDS[@]}") 项 (${LEGACY_IDS[*]})"
    echo -e "    提示: 可执行 ./ss-rust.sh detect 查看详情，或 ./ss-rust.sh clean-legacy 清理。"
    echo "————————————————————————————————————————"
  fi
  echo
}

# ==========================================================
# 协议 3: Snell (默认 v6.0.0，可选 v5.0.1)
# ==========================================================
detect_snell_version() {
  local out
  if [[ -x $SNELL_BIN ]]; then
    out=$("$SNELL_BIN" -v 2>&1 || true)
    if [[ $out == *"v5."* ]]; then
      printf '5'; return 0
    elif [[ $out == *"v6."* ]]; then
      printf '6'; return 0
    fi
  fi
  if [[ -f $SNELL_META ]]; then
    local v
    v=$(sed -n 's/^SNELL_VERSION=//p' "$SNELL_META" | head -n1 | tr -d ' \r')
    if [[ $v == "5" || $v == "6" ]]; then
      printf '%s' "$v"; return 0
    fi
  fi
  if [[ -f $SNELL_CFG ]] && grep -q 'dns-ip-preference' "$SNELL_CFG" 2>/dev/null; then
    printf '6'
  elif [[ -f $SNELL_CFG ]] && grep -q 'obfs' "$SNELL_CFG" 2>/dev/null; then
    printf '5'
  else
    printf '6'
  fi
}

snell_psk_ok() {
  local psk=$1
  validate_safe_credential "$psk" "Snell PSK" || return 1
  if [[ $psk =~ [[:space:],] ]]; then
    echo "Snell PSK 不能包含空白字符或逗号." >&2
    return 1
  fi
  if (( ${#psk} < 12 || ${#psk} > 255 )); then
    echo "Snell PSK 长度必须为 12-255 字符." >&2
    return 1
  fi
  return 0
}

write_snell_meta() {
  local ver=$1 full_ver=${2:-}
  write_secret_file "$SNELL_META" <<EOF
SNELL_VERSION=${ver}
SNELL_FULL_VER=${full_ver}
EOF
}

write_snell_config() {
  local port=$1 psk=$2 ver=$3 full_ver=${4:-$SNELL_LAST_DOWNLOADED_VER}
  if [[ -z $full_ver ]]; then
    full_ver=$(meta_get "$SNELL_META" SNELL_FULL_VER)
  fi
  if [[ -z $full_ver && -x $SNELL_BIN ]]; then
    full_ver=$(installed_snell_full_version)
  fi
  if [[ $ver == "6" ]]; then
    local listen_val="0.0.0.0:${port}"
    has_ipv6 && listen_val="0.0.0.0:${port},[::]:${port}"
    write_secret_file "$SNELL_CFG" <<EOF
# Managed by ss-rust.sh v${SH_VER} (Snell v6)
[snell-server]
listen = ${listen_val}
psk = ${psk}
mode = default
dns-ip-preference = default
EOF
  else
    local listen_val="0.0.0.0:${port}" ipv6_val="false"
    if has_ipv6; then
      listen_val="::0:${port}"
      ipv6_val="true"
    fi
    write_secret_file "$SNELL_CFG" <<EOF
# Managed by ss-rust.sh v${SH_VER} (Snell v5)
[snell-server]
listen = ${listen_val}
psk = ${psk}
ipv6 = ${ipv6_val}
obfs = off
EOF
  fi
  write_snell_meta "$ver" "$full_ver"
}

read_snell_config() {
  [[ -f $SNELL_CFG ]] || die "未找到 Snell 配置文件: ${SNELL_CFG}"
  snell_port=$(config_port_for snell)
  snell_psk=$(sed -nE 's/^[[:space:]]*psk[[:space:]]*=[[:space:]]*([^[:space:]#]+).*/\1/p' "$SNELL_CFG" | head -n1 | tr -d '\r')
  snell_ver=$(detect_snell_version)
}

install_snell_core() {
  local port=$1 psk=${2:-} ver=${3:-6}
  assert_port_available "$port" snell
  [[ $ver == "6" || $ver == "5" ]] || die "Snell 版本仅支持 6 或 5 (当前: ${ver})."
  [[ -z $psk ]] && psk=$(gen_snell_psk)
  snell_psk_ok "$psk" || exit 1
  download_snell_binary "$ver"
  write_snell_config "$port" "$psk" "$ver" "$SNELL_LAST_DOWNLOADED_VER"
  write_systemd_unit "$SNELL_UNIT" "Snell Proxy Server (v${ver})" "${SNELL_BIN} -c ${SNELL_CFG}"
  firewall_open "$port" tcp_udp
  systemd_apply_and_verify snell "$port"
  hr
  echo -e " Snell v${ver} 已部署"
  echo -e " 端口：$(gn "$port")"
  echo -e " PSK ：$(gn "$psk")"
  echo -e " 版本：$(gn "v${ver}")"
  hr
}

view_snell() {
  proto_installed snell || die "Snell 尚未安装."
  read_snell_config
  local ipv4 ipv6 tag node ver_str
  ipv4=$(get_ip4); ipv6=$(get_ip6); tag=$(node_tag); node="${tag}-Snell"
  ver_str=$("$SNELL_BIN" -v 2>&1 | head -n1 || echo "snell-server v${snell_ver}")
  echo && echo -e "$(cn "Snell 配置：")"
  echo "————————————————————————————————————————"
  [[ $ipv4 != IPv4_Error ]] && echo -e " 地址 (IPv4)：$(gn "$ipv4")"
  [[ $ipv6 != IPv6_Error ]] && echo -e " 地址 (IPv6)：$(gn "$ipv6")"
  echo -e " 端口：$(gn "$snell_port")"
  echo -e " PSK ：$(gn "$snell_psk")"
  echo -e " 版本：$(gn "v${snell_ver}") (${ver_str})"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Surge 配置：")"
  [[ $ipv4 != IPv4_Error ]] && echo "${node} = snell, ${ipv4}, ${snell_port}, psk=${snell_psk}, version=${snell_ver}, reuse=true, tfo=true"
  [[ $ipv6 != IPv6_Error ]] && echo "${node}-v6 = snell, ${ipv6}, ${snell_port}, psk=${snell_psk}, version=${snell_ver}, reuse=true, tfo=true"
  echo "————————————————————————————————————————"
  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} > 0 )); then
    echo -e " $(yn "第三方/旧版协议检测"): 发现 $(yn "${#LEGACY_IDS[@]}") 项 (${LEGACY_IDS[*]})"
    echo -e "    提示: 可执行 ./ss-rust.sh detect 查看详情，或 ./ss-rust.sh clean-legacy 清理。"
    echo "————————————————————————————————————————"
  fi
  echo
}

# ==========================================================
# 协议 4: AnyTLS (sing-box 内核)
# ==========================================================
generate_anytls_self_signed_cert() {
  local sni=$1
  ensure_openssl
  ensure_cfgdir
  (
    umask 077
    if ! openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
      -keyout "$ANYTLS_KEY" -out "$ANYTLS_CRT" -days 3650 \
      -subj "/CN=${sni}" -addext "subjectAltName=DNS:${sni}" >/dev/null 2>&1; then
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
        -keyout "$ANYTLS_KEY" -out "$ANYTLS_CRT" -days 3650 \
        -subj "/CN=${sni}" >/dev/null 2>&1 || die "OpenSSL 生成自签证书失败."
    fi
  )
  chmod 0600 "$ANYTLS_KEY" "$ANYTLS_CRT"
}

cert_sha256_fp() {
  local crt=$1
  [[ -f $crt ]] || return 1
  openssl x509 -in "$crt" -noout -fingerprint -sha256 2>/dev/null \
    | sed -E 's/^.*=//' | tr -d ':\r\n ' | tr 'A-F' 'a-f'
}

write_anytls_config() {
  local port=$1 password=$2 sni=$3 crt=$4 key=$5 mode=$6 listen_ip
  listen_ip=$(listen_addr_dual)
  write_secret_file "$ANYTLS_CFG" <<EOF
{
  "log": {
    "level": "warn",
    "timestamp": true
  },
  "inbounds": [
    {
      "type": "anytls",
      "tag": "anytls-in",
      "listen": "$(json_escape "$listen_ip")",
      "listen_port": ${port},
      "users": [
        {
          "name": "default",
          "password": "$(json_escape "$password")"
        }
      ],
      "padding_scheme": [
        "stop=8",
        "0=30-30",
        "1=100-400",
        "2=400-500,c,500-1000,c,500-1000,c,500-1000,c,500-1000",
        "3=9-9,500-1000",
        "4=500-1000",
        "5=500-1000",
        "6=500-1000",
        "7=500-1000"
      ],
      "tls": {
        "enabled": true,
        "server_name": "$(json_escape "$sni")",
        "certificate_path": "$(json_escape "$crt")",
        "key_path": "$(json_escape "$key")"
      }
    }
  ],
  "outbounds": [
    {
      "type": "direct",
      "tag": "direct"
    }
  ]
}
EOF
  write_secret_file "$ANYTLS_META" <<EOF
CERT_MODE=${mode}
EOF
}

read_anytls_config() {
  [[ -f $ANYTLS_CFG ]] || die "未找到 AnyTLS 配置文件: ${ANYTLS_CFG}"
  anytls_port=$(json_read_bare "$ANYTLS_CFG" '.inbounds[0].listen_port // empty' 'listen_port')
  anytls_pass=$(json_read_str "$ANYTLS_CFG" '.inbounds[0].users[0].password // empty' 'password')
  anytls_sni=$(json_read_str "$ANYTLS_CFG" '.inbounds[0].tls.server_name // empty' 'server_name')
  anytls_crt=$(json_read_str "$ANYTLS_CFG" '.inbounds[0].tls.certificate_path // empty' 'certificate_path')
  anytls_key=$(json_read_str "$ANYTLS_CFG" '.inbounds[0].tls.key_path // empty' 'key_path')
  anytls_cert_mode="self-signed"
  if [[ -f $ANYTLS_META ]]; then
    local m
    m=$(sed -n 's/^CERT_MODE=//p' "$ANYTLS_META" | head -n1 | tr -d ' \r')
    [[ -n $m ]] && anytls_cert_mode=$m
  elif [[ -n $anytls_crt && $anytls_crt != "$ANYTLS_CRT" ]]; then
    anytls_cert_mode="custom"
  fi
}

install_anytls_core() {
  local port=$1 password=${2:-} sni=${3:-www.bing.com} cert_mode=${4:-self-signed} crt_path=${5:-$ANYTLS_CRT} key_path=${6:-$ANYTLS_KEY}
  assert_port_available "$port" anytls
  [[ -z $sni ]] && sni="www.bing.com"
  valid_sni "$sni" || die "无效的 SNI 域名: ${sni}"
  [[ -z $password ]] && password=$(gen_anytls_password)
  validate_safe_credential "$password" "AnyTLS 密码" || exit 1
  ensure_openssl
  ensure_anytls_binary

  if [[ $cert_mode == "self-signed" ]]; then
    crt_path=$ANYTLS_CRT
    key_path=$ANYTLS_KEY
    if [[ -r $ANYTLS_CRT && -r $ANYTLS_KEY ]] \
      && openssl x509 -in "$ANYTLS_CRT" -noout -checkhost "$sni" >/dev/null 2>&1 \
      && openssl pkey -in "$ANYTLS_KEY" -noout >/dev/null 2>&1; then
      chmod 0600 "$ANYTLS_KEY" "$ANYTLS_CRT"
    else
      generate_anytls_self_signed_cert "$sni"
    fi
  elif [[ $cert_mode == "custom" ]]; then
    [[ -r $crt_path ]] || die "自定义证书文件不存在或不可读: ${crt_path}"
    [[ -r $key_path ]] || die "自定义私钥文件不存在或不可读: ${key_path}"
    openssl x509 -in "$crt_path" -noout >/dev/null 2>&1 || die "自定义证书文件格式无效: ${crt_path}"
    openssl pkey -in "$key_path" -noout >/dev/null 2>&1 || die "自定义私钥文件格式无效: ${key_path}"
  else
    die "无效的证书模式: ${cert_mode}"
  fi

  write_anytls_config "$port" "$password" "$sni" "$crt_path" "$key_path" "$cert_mode"
  "$ANYTLS_BIN" check -c "$ANYTLS_CFG" >/dev/null || die "AnyTLS 配置文件校验失败 (sing-box check)."
  write_systemd_unit "$ANYTLS_UNIT" "AnyTLS Proxy Service (sing-box)" "${ANYTLS_BIN} run -c ${ANYTLS_CFG}"
  firewall_open "$port" tcp
  systemd_apply_and_verify anytls "$port"

  local fp
  fp=$(cert_sha256_fp "$crt_path" || true)
  hr
  echo -e " AnyTLS 已部署"
  echo -e " 端口：$(gn "$port")"
  echo -e " 密码：$(gn "$password")"
  echo -e " SNI ：$(gn "$sni")"
  echo -e " 证书：$(gn "$cert_mode") (${crt_path})"
  [[ -n $fp ]] && echo -e " 指纹：$(gn "$fp")"
  hr
}

view_anytls() {
  proto_installed anytls || die "AnyTLS 尚未安装."
  read_anytls_config
  local ipv4 ipv6 tag node fp insecure skip_verify
  ipv4=$(get_ip4); ipv6=$(get_ip6); tag=$(node_tag); node="${tag}-AnyTLS"
  fp=$(cert_sha256_fp "$anytls_crt" || true)
  if [[ $anytls_cert_mode == "custom" ]]; then
    insecure=0
    skip_verify=false
  else
    insecure=1
    skip_verify=true
  fi
  local p_enc s_enc t_enc t6_enc
  p_enc=$(urlencode "$anytls_pass")
  s_enc=$(urlencode "$anytls_sni")
  t_enc=$(urlencode "$node")
  t6_enc=$(urlencode "${node}-v6")

  echo && echo -e "$(cn "AnyTLS 配置：")"
  echo "————————————————————————————————————————"
  [[ $ipv4 != IPv4_Error ]] && echo -e " 地址 (IPv4)：$(gn "$ipv4")"
  [[ $ipv6 != IPv6_Error ]] && echo -e " 地址 (IPv6)：$(gn "$ipv6")"
  echo -e " 端口：$(gn "$anytls_port")"
  echo -e " 密码：$(gn "$anytls_pass")"
  echo -e " SNI ：$(gn "$anytls_sni")"
  echo -e " 证书：$(gn "$anytls_cert_mode") (${anytls_crt})"
  [[ -n $fp ]] && echo -e " SHA-256 指纹：$(gn "$fp")"
  echo "————————————————————————————————————————"
  echo -e "$(yn "URI 分享链接：")"
  [[ $ipv4 != IPv4_Error ]] && echo " anytls://${p_enc}@$(uri_host "$ipv4"):${anytls_port}/?sni=${s_enc}&insecure=${insecure}#${t_enc}"
  [[ $ipv6 != IPv6_Error ]] && echo " anytls://${p_enc}@$(uri_host "$ipv6"):${anytls_port}/?sni=${s_enc}&insecure=${insecure}#${t6_enc}"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Surge 配置 (推荐证书指纹锁定)：")"
  if [[ -n $fp ]]; then
    [[ $ipv4 != IPv4_Error ]] && echo "${node} = anytls, ${ipv4}, ${anytls_port}, password=${anytls_pass}, sni=${anytls_sni}, server-cert-fingerprint-sha256=${fp}, reuse=true"
    [[ $ipv6 != IPv6_Error ]] && echo "${node}-v6 = anytls, ${ipv6}, ${anytls_port}, password=${anytls_pass}, sni=${anytls_sni}, server-cert-fingerprint-sha256=${fp}, reuse=true"
  fi
  echo -e "$(yn "Surge 配置 (skip-cert-verify 备选)：")"
  [[ $ipv4 != IPv4_Error ]] && echo "${node}-SkipVerify = anytls, ${ipv4}, ${anytls_port}, password=${anytls_pass}, sni=${anytls_sni}, skip-cert-verify=${skip_verify}, reuse=true"
  [[ $ipv6 != IPv6_Error ]] && echo "${node}-v6-SkipVerify = anytls, ${ipv6}, ${anytls_port}, password=${anytls_pass}, sni=${anytls_sni}, skip-cert-verify=${skip_verify}, reuse=true"
  echo "————————————————————————————————————————"
  echo -e "$(yn "Clash (Mihomo) YAML：")"
  local clash_ip=$ipv4; [[ $clash_ip == IPv4_Error ]] && clash_ip=$ipv6
  cat <<EOF
- name: "${node}"
  type: anytls
  server: ${clash_ip}
  port: ${anytls_port}
  password: "${anytls_pass}"
  sni: ${anytls_sni}
  skip-cert-verify: ${skip_verify}
  fingerprint: ${fp}
EOF
  echo "————————————————————————————————————————"
  echo -e "$(yn "Sing-box Outbound JSON：")"
  cat <<EOF
{
  "type": "anytls",
  "tag": "${node}",
  "server": "${clash_ip}",
  "server_port": ${anytls_port},
  "password": "${anytls_pass}",
  "tls": {
    "enabled": true,
    "server_name": "${anytls_sni}",
    "insecure": ${skip_verify}
  }
}
EOF
  echo "————————————————————————————————————————"
  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} > 0 )); then
    echo -e " $(yn "第三方/旧版协议检测"): 发现 $(yn "${#LEGACY_IDS[@]}") 项 (${LEGACY_IDS[*]})"
    echo -e "    提示: 可执行 ./ss-rust.sh detect 查看详情，或 ./ss-rust.sh clean-legacy 清理。"
    echo "————————————————————————————————————————"
  fi
  echo
}

# ==========================================================
# 协议 5: WireGuard (双引擎 kernel / userspace + 多设备 Peer 管理)
# ==========================================================
resolve_wg_backend() {
  local pref=${1:-$WG_BACKEND_PREF}
  case "$pref" in
    auto|kernel|userspace) ;;
    *) die "无效的 SS_RUST_WG_BACKEND: ${pref} (可选: auto|kernel|userspace)" ;;
  esac

  if [[ $pref == "userspace" ]]; then
    WG_RESOLVED_BACKEND="userspace"
    return 0
  fi

  if [[ $pref == "kernel" ]]; then
    if [[ $SKIP_SYSTEMD == "1" ]]; then
      WG_RESOLVED_BACKEND="kernel"
      return 0
    fi
    if ! command -v wg >/dev/null 2>&1 || ! command -v wg-quick >/dev/null 2>&1; then
      note "正在安装 wireguard-tools..."
      ensure_pkg wireguard-tools || die "未安装 wireguard-tools 且自动安装失败."
    fi
    if ! command -v iptables >/dev/null 2>&1; then
      note "正在安装 iptables..."
      ensure_pkg iptables || die "未安装 iptables 且自动安装失败."
    fi
    command -v qrencode >/dev/null 2>&1 || ensure_pkg qrencode || true
    modprobe wireguard 2>/dev/null || true
    ip link del dev ssrustwgprobe0 2>/dev/null || true
    if ip link add dev ssrustwgprobe0 type wireguard 2>/dev/null && ip link del dev ssrustwgprobe0 2>/dev/null; then
      if iptables -t nat -L -n >/dev/null 2>&1; then
        WG_RESOLVED_BACKEND="kernel"
        return 0
      fi
      die "已强制 kernel 模式，但 iptables NAT 表不可用."
    fi
    die "已强制 kernel 模式，但当前内核不支持 WireGuard 接口 (ip link add type wireguard 失败)."
  fi

  # pref == auto
  if [[ $SKIP_SYSTEMD == "1" ]]; then
    WG_RESOLVED_BACKEND="userspace"
    return 0
  fi

  if ! command -v wg >/dev/null 2>&1 || ! command -v wg-quick >/dev/null 2>&1; then
    ensure_pkg wireguard-tools || true
  fi
  if ! command -v iptables >/dev/null 2>&1; then
    ensure_pkg iptables || true
  fi
  command -v qrencode >/dev/null 2>&1 || ensure_pkg qrencode || true

  if command -v wg >/dev/null 2>&1 && command -v wg-quick >/dev/null 2>&1 && command -v iptables >/dev/null 2>&1; then
    modprobe wireguard 2>/dev/null || true
    ip link del dev ssrustwgprobe0 2>/dev/null || true
    if ip link add dev ssrustwgprobe0 type wireguard 2>/dev/null \
      && ip link del dev ssrustwgprobe0 2>/dev/null \
      && iptables -t nat -L -n >/dev/null 2>&1; then
      WG_RESOLVED_BACKEND="kernel"
      return 0
    fi
  fi

  note "当前环境不支持内核 WireGuard 或 iptables NAT，自动回退至 userspace (sing-box) 引擎."
  WG_RESOLVED_BACKEND="userspace"
}

wg_gen_keypair() {
  local priv='' pub='' out=''
  if command -v wg >/dev/null 2>&1; then
    priv=$(wg genkey 2>/dev/null | tr -d '\r\n' || true)
    if [[ -n $priv ]]; then
      pub=$(printf '%s\n' "$priv" | wg pubkey 2>/dev/null | tr -d '\r\n' || true)
    fi
  else
    ensure_anytls_binary
    out=$("$ANYTLS_BIN" generate wg-keypair 2>/dev/null || true)
    priv=$(printf '%s\n' "$out" | sed -nE 's/^[[:space:]]*PrivateKey:[[:space:]]*([^[:space:]]+).*/\1/p' | head -n1 | tr -d '\r\n')
    pub=$(printf '%s\n' "$out" | sed -nE 's/^[[:space:]]*PublicKey:[[:space:]]*([^[:space:]]+).*/\1/p' | head -n1 | tr -d '\r\n')
  fi
  [[ ${#priv} -eq 44 && ${#pub} -eq 44 ]] || die "生成 WireGuard 密钥对失败."
  WG_GEN_PRIV=$priv
  WG_GEN_PUB=$pub
}

wg_gen_psk() {
  local psk=''
  if command -v wg >/dev/null 2>&1; then
    psk=$(wg genpsk 2>/dev/null | tr -d '\r\n' || true)
  fi
  if [[ ${#psk} -ne 44 ]]; then
    psk=$(head -c 32 /dev/urandom | base64 -w0)
  fi
  [[ ${#psk} -eq 44 ]] || die "生成 WireGuard PresharedKey 失败."
  printf '%s' "$psk"
}

wg_detect_egress_if4() {
  ip -4 route show default 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}' || true
}

wg_detect_egress_if6() {
  ip -6 route show default 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}' || true
}

wg_configure_sysctl() {
  [[ $SKIP_SYSTEMD == "1" ]] && return 0
  local has_v6=$1
  install -d -m 0755 "$(dirname "$WG_SYSCTL_FILE")"
  {
    echo "net.ipv4.ip_forward=1"
    [[ $has_v6 == "1" ]] && echo "net.ipv6.conf.all.forwarding=1"
  } > "$WG_SYSCTL_FILE"
  chmod 0644 "$WG_SYSCTL_FILE"
  command -v sysctl >/dev/null 2>&1 && sysctl --system >/dev/null 2>&1 || true
}

wg_peer_meta_path() {
  local name=$1
  valid_wg_peer_name "$name" || die "无效的 Peer 名称: ${name} (仅允许 1-32 位字母、数字、下划线或短横线)."
  printf '%s/%s.meta' "$WG_PEERS_DIR" "$name"
}

wg_peer_client_path() {
  local name=$1
  valid_wg_peer_name "$name" || die "无效的 Peer 名称: ${name}"
  printf '%s/%s.conf' "$WG_CLIENTS_DIR" "$name"
}

wg_peer_exists() {
  local name=$1
  valid_wg_peer_name "$name" || return 1
  [[ -f "${WG_PEERS_DIR}/${name}.meta" ]]
}

wg_list_peer_names() {
  [[ -d $WG_PEERS_DIR ]] || return 0
  local prev_nullglob f pname pid rows=()
  prev_nullglob=$(shopt -p nullglob || true)
  shopt -s nullglob
  for f in "${WG_PEERS_DIR}"/*.meta; do
    pname=$(meta_get "$f" PEER_NAME)
    pid=$(meta_get "$f" PEER_ID)
    [[ -n $pname && $pid =~ ^[0-9]+$ ]] || continue
    rows+=("${pid}:${pname}")
  done
  eval "$prev_nullglob"
  (( ${#rows[@]} > 0 )) || return 0
  printf '%s\n' "${rows[@]}" | sort -t: -k1,1n | cut -d: -f2-
}

wg_peer_count() {
  local names
  names=$(wg_list_peer_names || true)
  if [[ -z $names ]]; then
    printf '0'
  else
    printf '%s\n' "$names" | wc -l | tr -d ' '
  fi
}

wg_next_free_octet() {
  local prev_nullglob f id used="" oct
  prev_nullglob=$(shopt -p nullglob || true)
  shopt -s nullglob
  if [[ -d $WG_PEERS_DIR ]]; then
    for f in "${WG_PEERS_DIR}"/*.meta; do
      id=$(meta_get "$f" PEER_ID)
      [[ $id =~ ^[0-9]+$ ]] && used+=" ${id} "
    done
  fi
  eval "$prev_nullglob"
  for ((oct = 2; oct <= 254; oct++)); do
    if [[ $used != *" ${oct} "* ]]; then
      printf '%s' "$oct"
      return 0
    fi
  done
  die "WireGuard 子网 IP 已耗尽 (最多支持 253 个设备: .2 - .254)."
}

wg_next_auto_peer_name() {
  local n=1 cand
  while true; do
    cand="peer${n}"
    if ! wg_peer_exists "$cand"; then
      printf '%s' "$cand"
      return 0
    fi
    ((n++))
  done
}

read_wg_server_meta() {
  [[ -f $WG_SERVER_META ]] || die "未找到 WireGuard 服务端元数据: ${WG_SERVER_META}"
  wg_backend=$(meta_get "$WG_SERVER_META" WG_BACKEND)
  wg_port=$(meta_get "$WG_SERVER_META" WG_PORT)
  wg_mtu=$(meta_get "$WG_SERVER_META" WG_MTU)
  wg_has_ipv6=$(meta_get "$WG_SERVER_META" WG_HAS_IPV6)
  wg_server_priv=$(meta_get "$WG_SERVER_META" WG_SERVER_PRIV)
  wg_server_pub=$(meta_get "$WG_SERVER_META" WG_SERVER_PUB)
  wg_egress_if4=$(meta_get "$WG_SERVER_META" WG_EGRESS_IF4)
  wg_egress_if6=$(meta_get "$WG_SERVER_META" WG_EGRESS_IF6)
  [[ -n $wg_mtu ]] || wg_mtu=$WG_DEFAULT_MTU
  [[ -n $wg_has_ipv6 ]] || wg_has_ipv6="0"
}

write_wg_server_meta() {
  ensure_wg_dirs
  write_secret_file "$WG_SERVER_META" <<EOF
WG_BACKEND=${wg_backend}
WG_PORT=${wg_port}
WG_MTU=${wg_mtu}
WG_HAS_IPV6=${wg_has_ipv6}
WG_SERVER_PRIV=${wg_server_priv}
WG_SERVER_PUB=${wg_server_pub}
WG_EGRESS_IF4=${wg_egress_if4}
WG_EGRESS_IF6=${wg_egress_if6}
EOF
}

read_wg_peer_meta() {
  local meta_file
  meta_file=$(wg_peer_meta_path "$1")
  [[ -f $meta_file ]] || die "Peer '${1}' 不存在."
  peer_name=$(meta_get "$meta_file" PEER_NAME)
  peer_id=$(meta_get "$meta_file" PEER_ID)
  peer_ipv4=$(meta_get "$meta_file" PEER_IPV4)
  peer_ipv6=$(meta_get "$meta_file" PEER_IPV6)
  peer_priv=$(meta_get "$meta_file" PEER_PRIV)
  peer_pub=$(meta_get "$meta_file" PEER_PUB)
  peer_psk=$(meta_get "$meta_file" PEER_PSK)
}

write_wg_peer_meta() {
  local meta_file
  meta_file=$(wg_peer_meta_path "$peer_name")
  ensure_wg_dirs
  write_secret_file "$meta_file" <<EOF
PEER_NAME=${peer_name}
PEER_ID=${peer_id}
PEER_IPV4=${peer_ipv4}
PEER_IPV6=${peer_ipv6}
PEER_PRIV=${peer_priv}
PEER_PUB=${peer_pub}
PEER_PSK=${peer_psk}
EOF
}

wg_render_kernel_config() {
  read_wg_server_meta
  local addr_line="${WG_SUBNET_V4}.1/24"
  [[ $wg_has_ipv6 == "1" ]] && addr_line+=", ${WG_SUBNET_V6}1/64"

  local if4=${wg_egress_if4:-}
  [[ -z $if4 ]] && if4=$(wg_detect_egress_if4)
  local if6=${wg_egress_if6:-}
  [[ $wg_has_ipv6 == "1" && -z $if6 ]] && if6=$(wg_detect_egress_if6)

  local postup="iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t mangle -A FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu"
  local postdown="iptables -D FORWARD -i %i -j ACCEPT || true; iptables -D FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT || true; iptables -t mangle -D FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu || true"
  if [[ -n $if4 ]]; then
    postup="iptables -t nat -A POSTROUTING -s ${WG_SUBNET_V4}.0/24 -o ${if4} -j MASQUERADE; ${postup}"
    postdown="iptables -t nat -D POSTROUTING -s ${WG_SUBNET_V4}.0/24 -o ${if4} -j MASQUERADE || true; ${postdown}"
  fi
  if [[ $wg_has_ipv6 == "1" && -n $if6 ]]; then
    postup+="; ip6tables -t nat -A POSTROUTING -s ${WG_SUBNET_V6}/64 -o ${if6} -j MASQUERADE; ip6tables -A FORWARD -i %i -j ACCEPT; ip6tables -A FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; ip6tables -t mangle -A FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu"
    postdown+="; ip6tables -t nat -D POSTROUTING -s ${WG_SUBNET_V6}/64 -o ${if6} -j MASQUERADE || true; ip6tables -D FORWARD -i %i -j ACCEPT || true; ip6tables -D FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT || true; ip6tables -t mangle -D FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu || true"
  fi

  local tmp_cfg pname
  tmp_cfg=$(umask 077 && mktemp)
  {
    cat <<EOF
# Managed by ss-rust.sh v${SH_VER} (WireGuard kernel)
[Interface]
Address = ${addr_line}
ListenPort = ${wg_port}
PrivateKey = ${wg_server_priv}
MTU = ${wg_mtu}
PostUp = ${postup}
PostDown = ${postdown}
EOF
    while IFS= read -r pname; do
      [[ -n $pname ]] || continue
      read_wg_peer_meta "$pname"
      local allowed="${peer_ipv4}/32"
      [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && allowed+=", ${peer_ipv6}/128"
      cat <<EOF

# Peer: ${peer_name}
[Peer]
PublicKey = ${peer_pub}
PresharedKey = ${peer_psk}
AllowedIPs = ${allowed}
EOF
    done < <(wg_list_peer_names)
  } > "$tmp_cfg"
  write_wg_kernel_file "$WG_KERNEL_CFG" < "$tmp_cfg"
  rm -f "$tmp_cfg"
}

wg_render_singbox_config() {
  read_wg_server_meta
  ensure_anytls_binary
  ensure_wg_dirs

  local addr_json="\"${WG_SUBNET_V4}.1/24\""
  [[ $wg_has_ipv6 == "1" ]] && addr_json+=", \"${WG_SUBNET_V6}1/64\""

  local peers_json="" first=1 pname allowed_json
  while IFS= read -r pname; do
    [[ -n $pname ]] || continue
    read_wg_peer_meta "$pname"
    allowed_json="\"${peer_ipv4}/32\""
    [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && allowed_json+=", \"${peer_ipv6}/128\""
    if (( first == 0 )); then
      peers_json+=$',\n'
    fi
    first=0
    peers_json+=$(cat <<EOF
        {
          "public_key": "$(json_escape "$peer_pub")",
          "pre_shared_key": "$(json_escape "$peer_psk")",
          "allowed_ips": [${allowed_json}]
        }
EOF
)
  done < <(wg_list_peer_names)

  write_secret_file "$WG_SINGBOX_CFG" <<EOF
{
  "log": {
    "level": "warn",
    "timestamp": true
  },
  "endpoints": [
    {
      "type": "wireguard",
      "tag": "wg-ep",
      "system": false,
      "mtu": ${wg_mtu},
      "address": [${addr_json}],
      "private_key": "$(json_escape "$wg_server_priv")",
      "listen_port": ${wg_port},
      "peers": [
${peers_json}
      ]
    }
  ],
  "outbounds": [
    {
      "type": "direct",
      "tag": "direct"
    }
  ],
  "route": {
    "final": "direct"
  }
}
EOF
  "$ANYTLS_BIN" check -c "$WG_SINGBOX_CFG" >/dev/null || die "WireGuard (sing-box) 配置文件校验失败 (sing-box check)."
}

wg_render_server_config() {
  read_wg_server_meta
  if [[ $wg_backend == "kernel" ]]; then
    wg_render_kernel_config
  else
    wg_render_singbox_config
  fi
}

wg_render_client_conf() {
  local target_name=$1 host_override=${2:-}
  read_wg_server_meta
  read_wg_peer_meta "$target_name"

  local endpoint_host=$host_override
  if [[ -z $endpoint_host ]]; then
    endpoint_host=$(get_ip4)
    if [[ $endpoint_host == IPv4_Error ]]; then
      endpoint_host=$(get_ip6)
    fi
  fi
  [[ $endpoint_host == IPv4_Error || $endpoint_host == IPv6_Error || -z $endpoint_host ]] && endpoint_host="YOUR_SERVER_IP"

  local client_addr="${peer_ipv4}/32" allowed_ips="0.0.0.0/0"
  if [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]]; then
    client_addr+=", ${peer_ipv6}/128"
    allowed_ips="0.0.0.0/0, ::/0"
  fi

  local conf_file
  conf_file=$(wg_peer_client_path "$peer_name")
  ensure_wg_dirs
  write_secret_file "$conf_file" <<EOF
[Interface]
PrivateKey = ${peer_priv}
Address = ${client_addr}
DNS = 1.1.1.1, 8.8.8.8
MTU = ${wg_mtu}

[Peer]
PublicKey = ${wg_server_pub}
PresharedKey = ${peer_psk}
Endpoint = $(uri_host "$endpoint_host"):${wg_port}
AllowedIPs = ${allowed_ips}
PersistentKeepalive = 25
EOF
}

wg_render_all_client_confs() {
  local host_override=${1:-} pname
  if [[ -z $host_override ]]; then
    host_override=$(get_ip4)
    if [[ $host_override == IPv4_Error ]]; then
      host_override=$(get_ip6)
    fi
  fi
  while IFS= read -r pname; do
    [[ -n $pname ]] || continue
    wg_render_client_conf "$pname" "$host_override"
  done < <(wg_list_peer_names)
}

wg_reload_peers() {
  [[ $SKIP_SYSTEMD == "1" ]] && return 0
  read_wg_server_meta
  if [[ $wg_backend == "kernel" ]]; then
    if proto_running wg; then
      local stripped
      stripped=$(umask 077 && mktemp)
      if wg-quick strip "$WG_KERNEL_CFG" > "$stripped" 2>/dev/null \
        && wg syncconf "$WG_IFACE" "$stripped" >/dev/null 2>&1; then
        rm -f "$stripped"
        return 0
      fi
      rm -f "$stripped"
      systemctl restart "$WG_KERNEL_UNIT_NAME"
    fi
  else
    if proto_running wg; then
      systemctl restart "$WG_USERSPACE_UNIT_NAME"
    fi
  fi
}

install_wg_core() {
  local port=$1 init_peer=${2:-peer1} mtu=${3:-$WG_DEFAULT_MTU}
  assert_port_available "$port" wg
  [[ -z $init_peer ]] && init_peer="peer1"
  valid_wg_peer_name "$init_peer" || die "无效的 Peer 名称: ${init_peer} (仅允许 1-32 位字母、数字、下划线或短横线)."
  valid_wg_mtu "$mtu" || die "无效的 WireGuard MTU: ${mtu} (允许范围 1280-1500)."

  local old_backend=""
  if [[ -f $WG_SERVER_META ]]; then
    old_backend=$(meta_get "$WG_SERVER_META" WG_BACKEND)
  fi

  if [[ $WG_BACKEND_PREF == "auto" && ( $old_backend == "kernel" || $old_backend == "userspace" ) ]]; then
    if [[ $SKIP_SYSTEMD == "1" ]]; then
      WG_RESOLVED_BACKEND=$old_backend
    else
      resolve_wg_backend "$old_backend"
    fi
  else
    resolve_wg_backend "$WG_BACKEND_PREF"
  fi
  local backend=$WG_RESOLVED_BACKEND

  if [[ -n $old_backend && $old_backend != "$backend" ]]; then
    if [[ $SKIP_SYSTEMD != "1" ]]; then
      systemctl disable --now "$WG_KERNEL_UNIT_NAME" "$WG_USERSPACE_UNIT_NAME" >/dev/null 2>&1 || true
    fi
    rm -f "$WG_USERSPACE_UNIT" "$WG_KERNEL_CFG" "$WG_SINGBOX_CFG"
  fi

  local has_v6=0
  has_ipv6 && has_v6=1

  local s_priv="" s_pub=""
  if [[ -f $WG_SERVER_META ]]; then
    s_priv=$(meta_get "$WG_SERVER_META" WG_SERVER_PRIV)
    s_pub=$(meta_get "$WG_SERVER_META" WG_SERVER_PUB)
  fi
  if [[ ${#s_priv} -ne 44 || ${#s_pub} -ne 44 ]]; then
    wg_gen_keypair
    s_priv=$WG_GEN_PRIV
    s_pub=$WG_GEN_PUB
  fi

  if [[ $backend == "userspace" ]]; then
    ensure_anytls_binary
  else
    wg_configure_sysctl "$has_v6"
  fi

  local eg4="" eg6=""
  eg4=$(wg_detect_egress_if4)
  [[ $has_v6 == "1" ]] && eg6=$(wg_detect_egress_if6)

  wg_backend=$backend
  wg_port=$port
  wg_mtu=$mtu
  wg_has_ipv6=$has_v6
  wg_server_priv=$s_priv
  wg_server_pub=$s_pub
  wg_egress_if4=$eg4
  wg_egress_if6=$eg6
  write_wg_server_meta

  if (( $(wg_peer_count) == 0 )); then
    local oct psk
    oct=$(wg_next_free_octet)
    wg_gen_keypair
    psk=$(wg_gen_psk)
    peer_name=$init_peer
    peer_id=$oct
    peer_ipv4="${WG_SUBNET_V4}.${oct}"
    peer_ipv6="${WG_SUBNET_V6}${oct}"
    peer_priv=$WG_GEN_PRIV
    peer_pub=$WG_GEN_PUB
    peer_psk=$psk
    write_wg_peer_meta
  fi

  wg_render_server_config
  wg_render_all_client_confs

  if [[ $backend == "userspace" ]]; then
    write_systemd_unit "$WG_USERSPACE_UNIT" "WireGuard Userspace Service (sing-box)" "${ANYTLS_BIN} run -c ${WG_SINGBOX_CFG}"
  fi

  firewall_open "$port" udp
  systemd_apply_and_verify wg "$port"

  local pcount
  pcount=$(wg_peer_count)
  hr
  echo -e " WireGuard 已部署"
  echo -e " 引擎  ：$(gn "$backend")"
  echo -e " 端口  ：$(gn "${port}/udp")"
  echo -e " MTU   ：$(gn "$mtu")"
  echo -e " 公钥  ：$(gn "$wg_server_pub")"
  echo -e " 设备数：$(gn "$pcount")"
  hr
}

wg_add_peer_core() {
  proto_installed wg || die "WireGuard 尚未安装，请先安装 WireGuard."
  local name=${1:-}
  if [[ -z $name ]]; then
    name=$(wg_next_auto_peer_name)
  fi
  valid_wg_peer_name "$name" || die "无效的 Peer 名称: ${name} (仅允许 1-32 位字母、数字、下划线或短横线)."
  if wg_peer_exists "$name"; then
    die "Peer '${name}' 已存在，请更换名称."
  fi

  read_wg_server_meta
  local oct psk
  oct=$(wg_next_free_octet)
  wg_gen_keypair
  psk=$(wg_gen_psk)
  peer_name=$name
  peer_id=$oct
  peer_ipv4="${WG_SUBNET_V4}.${oct}"
  peer_ipv6="${WG_SUBNET_V6}${oct}"
  peer_priv=$WG_GEN_PRIV
  peer_pub=$WG_GEN_PUB
  peer_psk=$psk
  write_wg_peer_meta

  wg_render_server_config
  wg_render_client_conf "$name"
  wg_reload_peers

  WG_LAST_ADDED_PEER=$name
  info "已新增 WireGuard Peer: ${name} (${peer_ipv4}/32)"
}

wg_del_peer_core() {
  proto_installed wg || die "WireGuard 尚未安装."
  local name=${1:-}
  [[ -n $name ]] || die "请指定要删除的 Peer 名称 (用法: ./ss-rust.sh wg-del <peer_name>)."
  valid_wg_peer_name "$name" || die "无效的 Peer 名称: ${name}"
  wg_peer_exists "$name" || die "Peer '${name}' 不存在."

  local cnt
  cnt=$(wg_peer_count)
  if (( cnt <= 1 )); then
    die "不能删除最后一个 Peer '${name}'；如需彻底移除请执行 ./ss-rust.sh uninstall wg 或先新增其他 Peer."
  fi

  rm -f "$(wg_peer_meta_path "$name")" "$(wg_peer_client_path "$name")"
  wg_render_server_config
  wg_reload_peers
  info "已删除 WireGuard Peer: ${name}"
}

wg_update_port() {
  local new_port=$1
  proto_installed wg || die "WireGuard 尚未安装."
  assert_port_available "$new_port" wg
  read_wg_server_meta
  wg_port=$new_port
  write_wg_server_meta
  wg_render_server_config
  wg_render_all_client_confs
  firewall_open "$new_port" udp
  systemd_apply_and_verify wg "$new_port"
  info "WireGuard 监听端口已更新为 ${new_port}/udp，并已同步所有客户端配置."
}

wg_update_mtu() {
  local new_mtu=$1
  proto_installed wg || die "WireGuard 尚未安装."
  valid_wg_mtu "$new_mtu" || die "无效的 WireGuard MTU: ${new_mtu} (允许范围 1280-1500)."
  read_wg_server_meta
  wg_mtu=$new_mtu
  write_wg_server_meta
  wg_render_server_config
  wg_render_all_client_confs
  if [[ $SKIP_SYSTEMD != "1" ]] && proto_running wg; then
    systemctl restart "$(unit_name_for wg)"
  fi
  info "WireGuard MTU 已更新为 ${new_mtu}，并已同步所有客户端配置."
}

wg_list_peers() {
  proto_installed wg || die "WireGuard 尚未安装."
  read_wg_server_meta
  echo && echo -e "$(cn "WireGuard Peer 列表 (${wg_backend}, :${wg_port}/udp, MTU=${wg_mtu})：")"
  echo "————————————————————————————————————————————————————————————————————————————————"
  printf " %-16s %-16s %-22s %-44s %s\n" "Peer" "IPv4" "IPv6" "PublicKey" "ConfPath"
  echo "————————————————————————————————————————————————————————————————————————————————"
  local pname v6_col conf_path
  while IFS= read -r pname; do
    [[ -n $pname ]] || continue
    read_wg_peer_meta "$pname"
    v6_col="-"
    [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && v6_col="${peer_ipv6}/128"
    conf_path=$(wg_peer_client_path "$peer_name")
    printf " %-16s %-16s %-22s %-44s %s\n" "$peer_name" "${peer_ipv4}/32" "$v6_col" "$peer_pub" "$conf_path"
  done < <(wg_list_peer_names)
  echo "————————————————————————————————————————————————————————————————————————————————" && echo
}

view_wg_peer() {
  local target_peer=$1
  read_wg_server_meta
  read_wg_peer_meta "$target_peer"

  local ipv4 ipv6 host_ip tag node conf_file allowed_ips
  ipv4=$(get_ip4); ipv6=$(get_ip6); tag=$(node_tag)
  host_ip=$ipv4; [[ $host_ip == IPv4_Error ]] && host_ip=$ipv6
  [[ $host_ip == IPv6_Error || -z $host_ip ]] && host_ip="YOUR_SERVER_IP"
  node="${tag}-WG-${peer_name}"
  conf_file=$(wg_peer_client_path "$peer_name")
  wg_render_client_conf "$peer_name" "$host_ip"

  allowed_ips="0.0.0.0/0"
  [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && allowed_ips="0.0.0.0/0, ::/0"

  echo && echo -e "$(cn "WireGuard Peer 配置 [${peer_name}] (${wg_backend}, :${wg_port}/udp, MTU=${wg_mtu})：")"
  echo "————————————————————————————————————————"
  [[ $ipv4 != IPv4_Error ]] && echo -e " 地址 (IPv4)：$(gn "$ipv4")"
  [[ $ipv6 != IPv6_Error ]] && echo -e " 地址 (IPv6)：$(gn "$ipv6")"
  echo -e " 后端引擎 ：$(gn "$wg_backend")"
  echo -e " 监听端口 ：$(gn "${wg_port}/udp")"
  echo -e " 内网 IPv4：$(gn "${peer_ipv4}/32")"
  [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && echo -e " 内网 IPv6：$(gn "${peer_ipv6}/128")"
  echo -e " MTU      ：$(gn "$wg_mtu")"
  echo -e " 配置文件 ：$(gn "$conf_file")"
  echo "————————————————————————————————————————"
  echo -e "$(yn "1) 标准 WireGuard .conf (${conf_file})：")"
  cat "$conf_file"
  if command -v qrencode >/dev/null 2>&1; then
    echo
    echo -e "$(yn "终端二维码 (WireGuard App 扫码导入)：")"
    qrencode -t ansiutf8 < "$conf_file" || true
  else
    note "未安装 qrencode，跳过终端二维码输出 (可复制上方 .conf 导入)."
  fi
  echo "————————————————————————————————————————"
  echo -e "$(yn "2) Surge 配置：")"
  local surge_sec="wg-${peer_name}"
  cat <<EOF
[Proxy]
${node} = wireguard, section-name = ${surge_sec}

[WireGuard ${surge_sec}]
private-key = ${peer_priv}
self-ip = ${peer_ipv4}
EOF
  [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && echo "self-ip-v6 = ${peer_ipv6}"
  cat <<EOF
dns-server = 1.1.1.1, 8.8.8.8
mtu = ${wg_mtu}
peer = (public-key = ${wg_server_pub}, preshared-key = ${peer_psk}, allowed-ips = "${allowed_ips}", endpoint = $(uri_host "$host_ip"):${wg_port}, keepalive = 25)
EOF
  echo "————————————————————————————————————————"
  echo -e "$(yn "3) Clash (Mihomo) YAML：")"
  cat <<EOF
- name: "${node}"
  type: wireguard
  server: ${host_ip}
  port: ${wg_port}
  ip: ${peer_ipv4}
EOF
  [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]] && echo "  ipv6: ${peer_ipv6}"
  cat <<EOF
  private-key: "${peer_priv}"
  public-key: "${wg_server_pub}"
  pre-shared-key: "${peer_psk}"
  mtu: ${wg_mtu}
  udp: true
  remote-dns-resolve: true
  dns: [1.1.1.1, 8.8.8.8]
EOF
  echo "————————————————————————————————————————"
  echo -e "$(yn "4) Sing-box Endpoints JSON (v1.11+)：")"
  local sb_addr_json="\"${peer_ipv4}/32\"" sb_allowed_json="\"0.0.0.0/0\""
  if [[ $wg_has_ipv6 == "1" && -n $peer_ipv6 ]]; then
    sb_addr_json+=", \"${peer_ipv6}/128\""
    sb_allowed_json+=", \"::/0\""
  fi
  cat <<EOF
{
  "type": "wireguard",
  "tag": "${node}",
  "system": false,
  "mtu": ${wg_mtu},
  "address": [${sb_addr_json}],
  "private_key": "$(json_escape "$peer_priv")",
  "peers": [
    {
      "address": "$(json_escape "$host_ip")",
      "port": ${wg_port},
      "public_key": "$(json_escape "$wg_server_pub")",
      "pre_shared_key": "$(json_escape "$peer_psk")",
      "allowed_ips": [${sb_allowed_json}],
      "persistent_keepalive_interval": 25
    }
  ]
}
EOF
  echo "————————————————————————————————————————"
  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} > 0 )); then
    echo -e " $(yn "第三方/旧版协议检测"): 发现 $(yn "${#LEGACY_IDS[@]}") 项 (${LEGACY_IDS[*]})"
    echo -e "    提示: 可执行 ./ss-rust.sh detect 查看详情，或 ./ss-rust.sh clean-legacy 清理。"
    echo "————————————————————————————————————————"
  fi
  echo
}

view_wg() {
  proto_installed wg || die "WireGuard 尚未安装."
  local target_peer=${1:-} pname
  if [[ -n $target_peer ]]; then
    wg_peer_exists "$target_peer" || die "Peer '${target_peer}' 不存在."
    view_wg_peer "$target_peer"
    return 0
  fi
  wg_list_peers
  while IFS= read -r pname; do
    [[ -n $pname ]] || continue
    view_wg_peer "$pname"
  done < <(wg_list_peer_names)
}

# ==========================================================
# 卸载、服务控制、更新与状态查询
# ==========================================================
cleanup_shared_ss_binary_if_unused() {
  if ! proto_installed ss && ! proto_installed socks; then
    rm -f "$SS_BIN_SVC" "$SS_BIN_LEGACY" "$SS_BIN_SERVER" "$SS_BIN_LOCAL"
  fi
}

cleanup_shared_anytls_binary_if_unused() {
  if ! proto_installed anytls && ! wg_uses_anytls_binary; then
    rm -f "$ANYTLS_BIN"
  fi
}

uninstall_proto() {
  local proto=$1 unit unit_file
  case "$proto" in
    ss)
      unit=$(unit_name_for ss)
      unit_file=$(unit_path_for ss)
      if [[ $SKIP_SYSTEMD != "1" ]]; then
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
      fi
      rm -f "$unit_file" "$SS_CFG"
      cleanup_shared_ss_binary_if_unused
      ;;
    socks)
      unit=$(unit_name_for socks)
      unit_file=$(unit_path_for socks)
      if [[ $SKIP_SYSTEMD != "1" ]]; then
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
      fi
      rm -f "$unit_file" "$SOCKS_CFG" "$SOCKS_AUTH"
      cleanup_shared_ss_binary_if_unused
      ;;
    snell)
      unit=$(unit_name_for snell)
      unit_file=$(unit_path_for snell)
      if [[ $SKIP_SYSTEMD != "1" ]]; then
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
      fi
      rm -f "$unit_file" "$SNELL_CFG" "$SNELL_META" "$SNELL_BIN"
      ;;
    anytls)
      unit=$(unit_name_for anytls)
      unit_file=$(unit_path_for anytls)
      if [[ $SKIP_SYSTEMD != "1" ]]; then
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
      fi
      rm -f "$unit_file" "$ANYTLS_CFG" "$ANYTLS_CRT" "$ANYTLS_KEY" "$ANYTLS_META"
      cleanup_shared_anytls_binary_if_unused
      ;;
    wg)
      if [[ $SKIP_SYSTEMD != "1" ]]; then
        systemctl disable --now "$WG_KERNEL_UNIT_NAME" "$WG_USERSPACE_UNIT_NAME" >/dev/null 2>&1 || true
        rm -f "$WG_SYSCTL_FILE"
        command -v sysctl >/dev/null 2>&1 && sysctl --system >/dev/null 2>&1 || true
      fi
      rm -f "$WG_USERSPACE_UNIT" "$WG_KERNEL_CFG"
      rm -rf "$WG_DIR"
      [[ $WG_SYSCONFDIR != "/etc/wireguard" ]] && { rmdir "$WG_SYSCONFDIR" 2>/dev/null || true; }
      cleanup_shared_anytls_binary_if_unused
      ;;
    *)
      die "未知协议: ${proto}"
      ;;
  esac
  rmdir "$CFGDIR" 2>/dev/null || true
  if [[ $SKIP_SYSTEMD != "1" ]]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  info "已卸载 $(proto_display_name "$proto")."
}

uninstall_all() {
  local p
  for p in ss socks snell anytls; do
    if [[ $SKIP_SYSTEMD != "1" ]]; then
      systemctl disable --now "$(unit_name_for "$p")" >/dev/null 2>&1 || true
    fi
    rm -f "$(unit_path_for "$p")"
  done
  if [[ $SKIP_SYSTEMD != "1" ]]; then
    systemctl disable --now "$WG_KERNEL_UNIT_NAME" "$WG_USERSPACE_UNIT_NAME" >/dev/null 2>&1 || true
    rm -f "$WG_SYSCTL_FILE"
    command -v sysctl >/dev/null 2>&1 && sysctl --system >/dev/null 2>&1 || true
  fi
  rm -f "$WG_USERSPACE_UNIT" "$WG_KERNEL_CFG"
  [[ $WG_SYSCONFDIR != "/etc/wireguard" ]] && { rmdir "$WG_SYSCONFDIR" 2>/dev/null || true; }
  rm -f "$SS_BIN_SVC" "$SS_BIN_LEGACY" "$SS_BIN_SERVER" "$SS_BIN_LOCAL" "$SNELL_BIN" "$ANYTLS_BIN"
  rm -rf "$CFGDIR"
  if [[ $SKIP_SYSTEMD != "1" ]]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  info "已彻底卸载全部协议及配置."
}

svc_action_proto() {
  local action=$1 proto=$2 unit
  proto_installed "$proto" || { note "$(proto_display_name "$proto") 尚未安装，跳过."; return 0; }
  [[ $SKIP_SYSTEMD == "1" ]] && { note "SS_RUST_SKIP_SYSTEMD=1，跳过 systemctl ${action} $(unit_name_for "$proto")."; return 0; }
  unit=$(unit_name_for "$proto")
  systemctl "$action" "$unit"
  info "已执行: systemctl ${action} ${unit}"
}

svc_action_all() {
  local action=$1 p any=0
  for p in ss socks snell anytls wg; do
    if proto_installed "$p"; then
      any=1
      svc_action_proto "$action" "$p"
    fi
  done
  (( any == 1 )) || note "当前没有已安装的协议服务."
}

format_update_badge() {
  local cmp=${1:-unknown} src=${2:-}
  if [[ $src == "fallback" || $src == "fallback-head" || $src == "offline" || $src == "failed" ]]; then
    if [[ $cmp == "lt" ]]; then
      yn "保底(可更新)"
    else
      yn "未联网/保底"
    fi
    return 0
  fi
  case "$cmp" in
    eq) gn "最新" ;;
    lt) yn "可更新" ;;
    gt) cn "版本领先" ;;
    *)  yn "无法检测" ;;
  esac
}

wg_apt_cmp() {
  local cur=$1 cand=$2
  if [[ -z $cur || -z $cand || $cand == "(none)" ]]; then
    printf 'unknown'
  elif [[ $cur == "$cand" ]]; then
    printf 'eq'
  elif command -v dpkg >/dev/null 2>&1; then
    if dpkg --compare-versions "$cur" lt "$cand" 2>/dev/null; then
      printf 'lt'
    elif dpkg --compare-versions "$cur" gt "$cand" 2>/dev/null; then
      printf 'gt'
    else
      printf 'eq'
    fi
  else
    printf 'lt'
  fi
}

check_updates() {
  local any_proto=0 cur_v latest_v latest_disp cmp snell_v="" snell_src=""
  local need_ss=0 need_snell=0 need_anytls=0
  proto_installed ss && need_ss=1
  proto_installed socks && need_ss=1
  if proto_installed snell; then
    need_snell=1
    snell_v=$(detect_snell_version)
  fi
  if proto_installed anytls || wg_uses_anytls_binary; then
    need_anytls=1
  fi

  info "正在查询上游最新版本..."
  resolve_script_latest
  (( need_ss == 1 )) && resolve_ss_latest
  (( need_snell == 1 )) && resolve_snell_latest "$snell_v"
  (( need_anytls == 1 )) && resolve_singbox_latest "$(arch_singbox)"

  echo && echo -e "$(cn "组件版本与上游更新检查：")"
  echo "————————————————————————————————————————————————————————————————————————"
  printf " %-22s %-18s %-20s %s\n" "组件" "当前版本" "上游最新" "状态"
  echo "————————————————————————————————————————————————————————————————————————"

  cur_v="v${SH_VER}"
  latest_v=$CACHED_SCRIPT_LATEST
  cmp=$(ver_cmp "$cur_v" "$latest_v")
  printf " %-22s %-18s %-20s %b\n" "ss-rust.sh" "$cur_v" "${latest_v:-无法获取}" "$(format_update_badge "$cmp" "$CACHED_SCRIPT_SOURCE")"

  if proto_installed ss; then
    any_proto=1
    cur_v=$(installed_ss_version)
    latest_v=$CACHED_SS_LATEST
    latest_disp=${latest_v:-未知}
    [[ $CACHED_SS_SOURCE == "fallback" || $CACHED_SS_SOURCE == "offline" ]] && latest_disp="${latest_disp} (保底)"
    cmp=$(ver_cmp "$cur_v" "$latest_v")
    printf " %-22s %-18s %-20s %b\n" "ss (ss-rust)" "${cur_v:-未知}" "$latest_disp" "$(format_update_badge "$cmp" "$CACHED_SS_SOURCE")"
  fi

  if proto_installed socks; then
    any_proto=1
    cur_v=$(installed_ss_version)
    latest_v=$CACHED_SS_LATEST
    latest_disp=${latest_v:-未知}
    [[ $CACHED_SS_SOURCE == "fallback" || $CACHED_SS_SOURCE == "offline" ]] && latest_disp="${latest_disp} (保底)"
    cmp=$(ver_cmp "$cur_v" "$latest_v")
    printf " %-22s %-18s %-20s %b\n" "socks (ss-rust)" "${cur_v:-未知}" "$latest_disp" "$(format_update_badge "$cmp" "$CACHED_SS_SOURCE")"
  fi

  if proto_installed snell; then
    any_proto=1
    cur_v=$(installed_snell_full_version)
    if [[ $snell_v == "6" ]]; then
      latest_v=$CACHED_SNELL_V6_LATEST
      snell_src=$CACHED_SNELL_V6_SOURCE
    else
      latest_v=$CACHED_SNELL_V5_LATEST
      snell_src=$CACHED_SNELL_V5_SOURCE
    fi
    latest_disp=${latest_v:-未知}
    [[ $snell_src == "fallback" || $snell_src == "fallback-head" || $snell_src == "offline" ]] && latest_disp="${latest_disp} (保底)"
    cmp=$(ver_cmp "$cur_v" "$latest_v")
    printf " %-22s %-18s %-20s %b\n" "snell (v${snell_v})" "${cur_v:-未知}" "$latest_disp" "$(format_update_badge "$cmp" "$snell_src")"
  fi

  if proto_installed anytls; then
    any_proto=1
    cur_v=$(installed_anytls_version)
    latest_v=$CACHED_SINGBOX_TAG
    latest_disp=${latest_v:-未知}
    [[ $CACHED_SINGBOX_SOURCE == "fallback" || $CACHED_SINGBOX_SOURCE == "offline" ]] && latest_disp="${latest_disp} (保底)"
    cmp=$(ver_cmp "$cur_v" "$latest_v")
    printf " %-22s %-18s %-20s %b\n" "anytls (sing-box)" "${cur_v:-未知}" "$latest_disp" "$(format_update_badge "$cmp" "$CACHED_SINGBOX_SOURCE")"
  fi

  if proto_installed wg; then
    any_proto=1
    if wg_uses_anytls_binary; then
      cur_v=$(installed_anytls_version)
      latest_v=$CACHED_SINGBOX_TAG
      latest_disp=${latest_v:-未知}
      [[ $CACHED_SINGBOX_SOURCE == "fallback" || $CACHED_SINGBOX_SOURCE == "offline" ]] && latest_disp="${latest_disp} (保底)"
      cmp=$(ver_cmp "$cur_v" "$latest_v")
      printf " %-22s %-18s %-20s %b\n" "wg (userspace)" "${cur_v:-未知}" "$latest_disp" "$(format_update_badge "$cmp" "$CACHED_SINGBOX_SOURCE")"
    else
      if [[ $SKIP_SYSTEMD == "1" ]]; then
        cur_v=$(wg_kernel_apt_installed)
        printf " %-22s %-18s %-20s %b\n" "wg (kernel)" "${cur_v:-系统内核}" "apt源(已跳过)" "$(format_update_badge unknown offline)"
      else
        cur_v=$(wg_kernel_apt_installed)
        latest_v=$(wg_kernel_apt_candidate)
        cmp=$(wg_apt_cmp "$cur_v" "$latest_v")
        printf " %-22s %-18s %-20s %b\n" "wg (kernel/apt)" "${cur_v:-未知}" "${latest_v:-未知}" "$(format_update_badge "$cmp" "apt")"
      fi
    fi
  fi

  echo "————————————————————————————————————————————————————————————————————————"
  if (( any_proto == 0 )); then
    note "当前尚未安装任何协议组件。"
  fi
  if [[ -n $CACHED_SNELL_NEW_MAJOR ]]; then
    note "检测到 Snell 上游已发布新主版本 ${CACHED_SNELL_NEW_MAJOR}，建议先更新 ss-rust.sh 以获取新主版本配置适配。"
  fi
  echo
}

snapshot_link_state() {
  local p=$1 tag_suffix=${2:-$$} link_bak
  if [[ -L $p ]]; then
    printf 'symlink:%s' "$(readlink "$p" 2>/dev/null || true)"
  elif [[ -f $p ]]; then
    link_bak="${p}.link-bak.${tag_suffix}"
    cp -pf "$p" "$link_bak" || return 1
    printf 'file:%s' "$link_bak"
  elif [[ ! -e $p && ! -L $p ]]; then
    printf 'absent'
  else
    return 1
  fi
}

restore_link_state() {
  local p=$1 snap=$2
  case "$snap" in
    symlink:*)
      local target=${snap#symlink:}
      [[ -n $target ]] || return 1
      ln -sfn "$target" "$p" || return 1
      ;;
    absent)
      rm -f "$p" || return 1
      ;;
    file:*)
      local snap_bak=${snap#file:} rb_tmp="${p}.link-rb.$$"
      [[ -f $snap_bak ]] || return 1
      if ! cp -pf "$snap_bak" "$rb_tmp" || ! mv -f "$rb_tmp" "$p"; then
        rm -f "$rb_tmp"
        return 1
      fi
      cmp -s "$snap_bak" "$p" || return 1
      ;;
    *)
      return 1
      ;;
  esac
  return 0
}

cleanup_ss_link_snapshots() {
  local snap p
  for snap in "${SNAP_SS_LEGACY:-}" "${SNAP_SS_SERVER:-}" "${SNAP_SS_LOCAL:-}"; do
    if [[ $snap == file:* ]]; then
      p=${snap#file:}
      [[ -n $p ]] && rm -f "$p"
    fi
  done
  SNAP_SS_LEGACY=""
  SNAP_SS_SERVER=""
  SNAP_SS_LOCAL=""
  SNAP_SS_GLIBC_BAK_EXISTED=0
}

snapshot_ss_links() {
  local tag_suffix=${1:-$$}
  SNAP_SS_LEGACY=""
  SNAP_SS_SERVER=""
  SNAP_SS_LOCAL=""
  SNAP_SS_GLIBC_BAK_EXISTED=0
  if [[ -e "${SS_BIN_LEGACY}.glibc-bak" || -L "${SS_BIN_LEGACY}.glibc-bak" ]]; then
    SNAP_SS_GLIBC_BAK_EXISTED=1
  fi
  if ! SNAP_SS_LEGACY=$(snapshot_link_state "$SS_BIN_LEGACY" "$tag_suffix") \
    || ! SNAP_SS_SERVER=$(snapshot_link_state "$SS_BIN_SERVER" "$tag_suffix") \
    || ! SNAP_SS_LOCAL=$(snapshot_link_state "$SS_BIN_LOCAL" "$tag_suffix"); then
    cleanup_ss_link_snapshots
    return 1
  fi
  return 0
}

restore_ss_links() {
  local ok=0
  restore_link_state "$SS_BIN_LEGACY" "$SNAP_SS_LEGACY" || ok=1
  restore_link_state "$SS_BIN_SERVER" "$SNAP_SS_SERVER" || ok=1
  restore_link_state "$SS_BIN_LOCAL" "$SNAP_SS_LOCAL" || ok=1
  if (( ok == 0 )) && [[ ${SNAP_SS_GLIBC_BAK_EXISTED:-0} == "0" && ${SNAP_SS_LEGACY:-} == file:* ]]; then
    rm -f "${SS_BIN_LEGACY}.glibc-bak"
  fi
  return "$ok"
}

update_ss_component() {
  local force=${1:-0} cur cmp staged bak
  resolve_ss_latest
  cur=$(installed_ss_version)
  cmp=$(ver_cmp "$cur" "$CACHED_SS_LATEST")
  if [[ $force != "1" && ( $cmp == "eq" || $cmp == "gt" ) ]]; then
    info "shadowsocks-rust 已是最新版本 (${cur})，跳过更新。"
    return 0
  fi

  if ! ensure_bindir; then
    echo -e "${RED}创建二进制目录失败: ${BINDIR}${RESET}" >&2
    return 1
  fi
  staged="${SS_BIN_SVC}.new.$$"
  bak="${SS_BIN_SVC}.update-bak.$$"
  if ! stage_ss_binary "$staged" "$CACHED_SS_LATEST"; then
    rm -f "$staged"
    return 1
  fi

  if [[ ! -e $SS_BIN_SVC ]]; then
    rm -f "$staged"
    echo -e "${RED}未找到现有 ssservice 二进制: ${SS_BIN_SVC}${RESET}" >&2
    return 1
  fi
  if ! cp -pf "$SS_BIN_SVC" "$bak"; then
    rm -f "$staged" "$bak"
    echo -e "${RED}创建 ssservice 备份失败，已中止更新.${RESET}" >&2
    return 1
  fi

  local was_run_ss=0 was_run_socks=0
  if [[ $SKIP_SYSTEMD != "1" ]]; then
    proto_installed ss && proto_running ss && was_run_ss=1
    proto_installed socks && proto_running socks && was_run_socks=1
  fi
  if ! snapshot_ss_links "$$"; then
    rm -f "$staged" "$bak"
    echo -e "${RED}快照 shadowsocks 链接状态失败，已中止更新.${RESET}" >&2
    return 1
  fi

  if ! mv -f "$staged" "$SS_BIN_SVC"; then
    rm -f "$staged"
    cleanup_ss_link_snapshots
    echo -e "${RED}替换 ssservice 二进制失败，原二进制未改动 (备份保留于 ${bak}).${RESET}" >&2
    return 1
  fi

  local failed=0 ss_p socks_p new_v=""
  if ! ensure_ss_links; then
    failed=1
  fi
  if (( failed == 0 )) && [[ $SKIP_SYSTEMD != "1" ]]; then
    if (( was_run_ss == 1 )); then
      ss_p=$(config_port_for ss || true)
      systemd_restart_and_verify_soft ss "$ss_p" || failed=1
    fi
    if (( failed == 0 && was_run_socks == 1 )); then
      socks_p=$(config_port_for socks || true)
      systemd_restart_and_verify_soft socks "$socks_p" || failed=1
    fi
  fi
  if (( failed == 0 )); then
    new_v=$(installed_ss_version)
    [[ -n $new_v ]] || failed=1
  fi

  if (( failed != 0 )); then
    note "shadowsocks-rust 更新校验失败，正在自动回滚至旧版本..."
    local rb_ok=1 rb_tmp="${SS_BIN_SVC}.rb.$$" rb_v=""
    if [[ ! -f $bak ]]; then
      rb_ok=0
    elif ! cp -pf "$bak" "$rb_tmp" || ! mv -f "$rb_tmp" "$SS_BIN_SVC"; then
      rm -f "$rb_tmp"
      rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      cmp -s "$bak" "$SS_BIN_SVC" || rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      rb_v=$(installed_ss_version)
      if [[ -z $rb_v ]] || { [[ -n $cur ]] && [[ $rb_v != "$cur" ]]; }; then
        rb_ok=0
      fi
    fi
    if ! restore_ss_links; then
      rb_ok=0
    fi
    if [[ $SKIP_SYSTEMD != "1" ]]; then
      if (( was_run_ss == 1 )); then
        ss_p=$(config_port_for ss || true)
        systemd_restart_and_verify_soft ss "$ss_p" || rb_ok=0
      fi
      if (( was_run_socks == 1 )); then
        socks_p=$(config_port_for socks || true)
        systemd_restart_and_verify_soft socks "$socks_p" || rb_ok=0
      fi
    fi
    if (( rb_ok == 1 )); then
      rm -f "$bak"
      cleanup_ss_link_snapshots
      echo -e "${RED}shadowsocks-rust 更新失败，已成功回滚到原版本 (${rb_v:-${cur:-unknown}}).${RESET}" >&2
    else
      echo -e "${RED}shadowsocks-rust 更新失败，且自动回滚未完全成功！请检查服务状态并手动处理备份: ${bak}${RESET}" >&2
    fi
    return 1
  fi

  rm -f "$bak"
  cleanup_ss_link_snapshots
  info "shadowsocks-rust 已更新: ${cur:-未知} -> ${new_v:-$CACHED_SS_LATEST}"
  return 0
}

update_snell_component() {
  local force=${1:-0} major latest cur cmp staged bak port
  major=$(detect_snell_version)
  resolve_snell_latest "$major"
  if [[ $major == "6" ]]; then
    latest=$CACHED_SNELL_V6_LATEST
  else
    latest=$CACHED_SNELL_V5_LATEST
  fi
  if [[ -n $CACHED_SNELL_NEW_MAJOR ]]; then
    note "注意: 上游已发布 Snell 新主版本 ${CACHED_SNELL_NEW_MAJOR}，当前按兼容分支 v${major} 更新；如需跨主版本升级请先更新脚本。"
  fi

  cur=$(installed_snell_full_version)
  cmp=$(ver_cmp "$cur" "$latest")
  if [[ $force != "1" && ( $cmp == "eq" || $cmp == "gt" ) ]]; then
    info "Snell (v${major}) 已是最新版本 (${cur})，跳过更新。"
    return 0
  fi

  if ! ensure_bindir; then
    echo -e "${RED}创建二进制目录失败: ${BINDIR}${RESET}" >&2
    return 1
  fi
  staged="${SNELL_BIN}.new.$$"
  bak="${SNELL_BIN}.update-bak.$$"
  if ! stage_snell_binary "$major" "$staged" "$latest"; then
    rm -f "$staged"
    return 1
  fi

  if [[ ! -e $SNELL_BIN ]]; then
    rm -f "$staged"
    echo -e "${RED}未找到现有 snell-server 二进制: ${SNELL_BIN}${RESET}" >&2
    return 1
  fi
  if ! cp -pf "$SNELL_BIN" "$bak"; then
    rm -f "$staged" "$bak"
    echo -e "${RED}创建 Snell 备份失败，已中止更新.${RESET}" >&2
    return 1
  fi

  local meta_bak="${SNELL_META}.update-bak.$$" has_meta_bak=0
  if [[ -f $SNELL_META ]]; then
    if ! cp -pf "$SNELL_META" "$meta_bak"; then
      rm -f "$staged" "$bak" "$meta_bak"
      echo -e "${RED}创建 Snell 元数据备份失败，已中止更新.${RESET}" >&2
      return 1
    fi
    has_meta_bak=1
  fi

  local was_run=0
  if [[ $SKIP_SYSTEMD != "1" ]] && proto_installed snell && proto_running snell; then
    was_run=1
  fi

  if ! mv -f "$staged" "$SNELL_BIN"; then
    rm -f "$staged"
    (( has_meta_bak == 1 )) && rm -f "$meta_bak"
    echo -e "${RED}替换 snell-server 二进制失败，原文件未改动 (备份保留于 ${bak}).${RESET}" >&2
    return 1
  fi

  local failed=0 new_v=""
  if [[ $SKIP_SYSTEMD != "1" ]] && (( was_run == 1 )); then
    port=$(config_port_for snell || true)
    systemd_restart_and_verify_soft snell "$port" || failed=1
  fi
  if (( failed == 0 )); then
    new_v=$(installed_snell_full_version)
    [[ -n $new_v ]] || failed=1
  fi
  if (( failed == 0 )); then
    if ! write_snell_meta "$major" "${SNELL_LAST_DOWNLOADED_VER:-$latest}"; then
      failed=1
    fi
  fi

  if (( failed != 0 )); then
    note "Snell 更新校验失败，正在自动回滚至旧版本..."
    local rb_ok=1 rb_tmp="${SNELL_BIN}.rb.$$" rb_v="" sn_vout="" sn_tok=""
    if [[ ! -f $bak ]]; then
      rb_ok=0
    elif ! cp -pf "$bak" "$rb_tmp" || ! mv -f "$rb_tmp" "$SNELL_BIN"; then
      rm -f "$rb_tmp"
      rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      cmp -s "$bak" "$SNELL_BIN" && [[ -x $SNELL_BIN ]] || rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      sn_vout=$("$SNELL_BIN" -v 2>&1 | head -n1 || true)
      sn_tok=$(printf '%s' "$sn_vout" | grep -oE 'snell-server[[:space:]]+v?[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z.-]+)?' | head -n1 || true)
      if [[ -n $sn_tok ]]; then
        rb_v=$(normalize_ver "$sn_tok")
      else
        rb_v=$(normalize_ver "$sn_vout")
      fi
      if [[ -z $rb_v ]] || { [[ -n $cur ]] && [[ $rb_v != "$cur" ]]; }; then
        rb_ok=0
      fi
    fi
    if (( has_meta_bak == 1 )); then
      local meta_rb_tmp="${SNELL_META}.rb.$$"
      if ! cp -pf "$meta_bak" "$meta_rb_tmp" || ! mv -f "$meta_rb_tmp" "$SNELL_META"; then
        rm -f "$meta_rb_tmp"
        rb_ok=0
      elif ! cmp -s "$meta_bak" "$SNELL_META"; then
        rb_ok=0
      fi
    elif [[ -e $SNELL_META || -L $SNELL_META ]]; then
      if ! rm -f "$SNELL_META" || [[ -e $SNELL_META || -L $SNELL_META ]]; then
        rb_ok=0
      fi
    fi
    if [[ $SKIP_SYSTEMD != "1" ]] && (( was_run == 1 )); then
      port=$(config_port_for snell || true)
      systemd_restart_and_verify_soft snell "$port" || rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      rm -f "$bak"
      (( has_meta_bak == 1 )) && rm -f "$meta_bak"
      echo -e "${RED}Snell 更新失败，已成功回滚到原版本 (${rb_v:-${cur:-unknown}}).${RESET}" >&2
    else
      echo -e "${RED}Snell 更新失败，且自动回滚未完全成功！请检查服务状态并手动处理备份: ${bak}${RESET}" >&2
    fi
    return 1
  fi

  rm -f "$bak"
  (( has_meta_bak == 1 )) && rm -f "$meta_bak"
  info "Snell (v${major}) 已更新: ${cur:-未知} -> ${new_v:-$latest}"
  return 0
}

update_anytls_component() {
  local force=${1:-0} cur cmp staged bak
  resolve_singbox_latest "$(arch_singbox)"
  cur=$(installed_anytls_version)
  cmp=$(ver_cmp "$cur" "$CACHED_SINGBOX_TAG")
  if [[ $force != "1" && ( $cmp == "eq" || $cmp == "gt" ) ]]; then
    info "sing-box (AnyTLS/WG) 已是最新版本 (${cur})，跳过更新。"
    return 0
  fi

  if ! ensure_bindir; then
    echo -e "${RED}创建二进制目录失败: ${BINDIR}${RESET}" >&2
    return 1
  fi
  staged="${ANYTLS_BIN}.new.$$"
  bak="${ANYTLS_BIN}.update-bak.$$"
  if ! stage_anytls_binary "$staged"; then
    rm -f "$staged"
    return 1
  fi

  if proto_installed anytls; then
    if ! "$staged" check -c "$ANYTLS_CFG" >/dev/null 2>&1; then
      "$staged" check -c "$ANYTLS_CFG" >&2 || true
      rm -f "$staged"
      echo -e "${RED}新版本 sing-box 校验 AnyTLS 配置失败，已中止更新并保留原二进制 (${cur:-unknown}).${RESET}" >&2
      return 1
    fi
  fi
  if wg_uses_anytls_binary; then
    if ! "$staged" check -c "$WG_SINGBOX_CFG" >/dev/null 2>&1; then
      "$staged" check -c "$WG_SINGBOX_CFG" >&2 || true
      rm -f "$staged"
      echo -e "${RED}新版本 sing-box 校验 WireGuard 配置失败，已中止更新并保留原二进制 (${cur:-unknown}).${RESET}" >&2
      return 1
    fi
  fi

  if [[ ! -e $ANYTLS_BIN ]]; then
    rm -f "$staged"
    echo -e "${RED}未找到现有 sing-box 二进制: ${ANYTLS_BIN}${RESET}" >&2
    return 1
  fi
  if ! cp -pf "$ANYTLS_BIN" "$bak"; then
    rm -f "$staged" "$bak"
    echo -e "${RED}创建 sing-box 备份失败，已中止更新.${RESET}" >&2
    return 1
  fi

  local was_run_any=0 was_run_wg=0
  if [[ $SKIP_SYSTEMD != "1" ]]; then
    proto_installed anytls && proto_running anytls && was_run_any=1
    wg_uses_anytls_binary && proto_running wg && was_run_wg=1
  fi

  if ! mv -f "$staged" "$ANYTLS_BIN"; then
    rm -f "$staged"
    echo -e "${RED}替换 sing-box 二进制失败，原文件未改动 (备份保留于 ${bak}).${RESET}" >&2
    return 1
  fi

  local failed=0 any_p wg_p new_v=""
  if proto_installed anytls && ! "$ANYTLS_BIN" check -c "$ANYTLS_CFG" >/dev/null 2>&1; then
    failed=1
  fi
  if (( failed == 0 )) && wg_uses_anytls_binary && ! "$ANYTLS_BIN" check -c "$WG_SINGBOX_CFG" >/dev/null 2>&1; then
    failed=1
  fi
  if (( failed == 0 )) && [[ $SKIP_SYSTEMD != "1" ]]; then
    if (( was_run_any == 1 )); then
      any_p=$(config_port_for anytls || true)
      systemd_restart_and_verify_soft anytls "$any_p" || failed=1
    fi
    if (( failed == 0 && was_run_wg == 1 )); then
      wg_p=$(config_port_for wg || true)
      systemd_restart_and_verify_soft wg "$wg_p" || failed=1
    fi
  fi
  if (( failed == 0 )); then
    new_v=$(installed_anytls_version)
    [[ -n $new_v ]] || failed=1
  fi

  if (( failed != 0 )); then
    note "sing-box 更新后校验失败，正在自动回滚至旧版本..."
    local rb_ok=1 rb_tmp="${ANYTLS_BIN}.rb.$$" rb_v=""
    if [[ ! -f $bak ]]; then
      rb_ok=0
    elif ! cp -pf "$bak" "$rb_tmp" || ! mv -f "$rb_tmp" "$ANYTLS_BIN"; then
      rm -f "$rb_tmp"
      rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      cmp -s "$bak" "$ANYTLS_BIN" || rb_ok=0
    fi
    if (( rb_ok == 1 )); then
      rb_v=$(installed_anytls_version)
      if [[ -z $rb_v ]] || { [[ -n $cur ]] && [[ $rb_v != "$cur" ]]; }; then
        rb_ok=0
      fi
    fi
    if [[ $SKIP_SYSTEMD != "1" ]]; then
      if (( was_run_any == 1 )); then
        any_p=$(config_port_for anytls || true)
        systemd_restart_and_verify_soft anytls "$any_p" || rb_ok=0
      fi
      if (( was_run_wg == 1 )); then
        wg_p=$(config_port_for wg || true)
        systemd_restart_and_verify_soft wg "$wg_p" || rb_ok=0
      fi
    fi
    if (( rb_ok == 1 )); then
      rm -f "$bak"
      echo -e "${RED}sing-box 更新失败，已成功回滚到原版本 (${rb_v:-${cur:-unknown}}).${RESET}" >&2
    else
      echo -e "${RED}sing-box 更新失败，且自动回滚未完全成功！请检查服务状态并手动处理备份: ${bak}${RESET}" >&2
    fi
    return 1
  fi

  rm -f "$bak"
  info "sing-box (AnyTLS/WG) 已更新: ${cur:-未知} -> ${new_v:-$CACHED_SINGBOX_TAG}"
  return 0
}

update_wg_kernel_component() {
  local force=${1:-0} cur cand new_v
  if [[ $SKIP_SYSTEMD == "1" ]]; then
    note "WireGuard 使用系统内核模块 (kernel)，SS_RUST_SKIP_SYSTEMD=1 下跳过 apt 升级。"
    return 0
  fi
  if ! command -v apt-get >/dev/null 2>&1 || [[ $EUID -ne 0 ]]; then
    note "WireGuard 使用系统内核模块 (kernel)，当前环境不支持自动 apt 升级 wireguard-tools。"
    return 0
  fi
  cur=$(wg_kernel_apt_installed)
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
  cand=$(wg_kernel_apt_candidate)
  if [[ -z $cand || $cand == "(none)" ]]; then
    note "未能获取 wireguard-tools apt 候选版本，跳过。"
    return 0
  fi
  if [[ $force != "1" && -n $cur && $cur == "$cand" ]]; then
    info "wireguard-tools 已是系统源最新版本 (${cur})，跳过更新。"
    return 0
  fi
  info "升级 wireguard-tools (${cur:-未安装} -> ${cand})..."
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --only-upgrade wireguard-tools >/dev/null 2>&1; then
    echo -e "${RED}wireguard-tools apt 升级失败.${RESET}" >&2
    return 1
  fi
  new_v=$(wg_kernel_apt_installed)
  info "wireguard-tools 已更新: ${cur:-未知} -> ${new_v:-$cand}"
  return 0
}

do_update_target() {
  local target=${1:-all} force=${2:-0} any_installed=0 had_error=0
  case "$target" in
    ss)
      proto_installed ss || die "Shadowsocks 尚未安装."
      update_ss_component "$force"
      ;;
    socks)
      proto_installed socks || die "SOCKS5 尚未安装."
      update_ss_component "$force"
      ;;
    snell)
      proto_installed snell || die "Snell 尚未安装."
      update_snell_component "$force"
      ;;
    anytls)
      proto_installed anytls || die "AnyTLS 尚未安装."
      update_anytls_component "$force"
      ;;
    wg)
      proto_installed wg || die "WireGuard 尚未安装."
      if wg_uses_anytls_binary; then
        update_anytls_component "$force"
      else
        update_wg_kernel_component "$force"
      fi
      ;;
    self)
      update_sh "$force"
      ;;
    all)
      if proto_installed ss || proto_installed socks; then
        any_installed=1
        update_ss_component "$force" || had_error=1
      fi
      if proto_installed snell; then
        any_installed=1
        update_snell_component "$force" || had_error=1
      fi
      if proto_installed anytls || wg_uses_anytls_binary; then
        any_installed=1
        update_anytls_component "$force" || had_error=1
      fi
      if proto_installed wg && ! wg_uses_anytls_binary; then
        any_installed=1
        update_wg_kernel_component "$force" || had_error=1
      fi
      if (( any_installed == 0 )); then
        note "当前没有已安装的协议组件。"
        return 0
      fi
      if (( had_error != 0 )); then
        echo -e "${RED}部分组件更新失败，请查看上方各组件的回滚或恢复状态.${RESET}" >&2
        return 1
      fi
      info "所有已安装组件检查与更新完成，配置完整保留。"
      ;;
    *)
      die "未知更新目标: ${target} (可选: ss|socks|snell|anytls|wg|self|all)"
      ;;
  esac
}

do_update_all() {
  do_update_target all "${1:-0}"
}

view_all() {
  local target=${1:-all} peer=${2:-} any=0
  case "$target" in
    ss) view_ss ;;
    socks) view_socks ;;
    snell) view_snell ;;
    anytls) view_anytls ;;
    wg) view_wg "$peer" ;;
    all)
      if proto_installed ss; then view_ss; any=1; fi
      if proto_installed socks; then view_socks; any=1; fi
      if proto_installed snell; then view_snell; any=1; fi
      if proto_installed anytls; then view_anytls; any=1; fi
      if proto_installed wg; then view_wg "$peer"; any=1; fi
      (( any == 1 )) || note "当前没有已安装的协议."
      ;;
    *)
      die "未知查看目标: ${target} (可选: ss|socks|snell|anytls|wg|all)"
      ;;
  esac
}

view_status() {
  local p port badge ver listen_ok
  echo && echo -e "$(cn "Multi-Protocol 服务状态与端口监听：")"
  echo "————————————————————————————————————————"
  for p in ss socks snell anytls wg; do
    badge=$(status_badge "$p")
    if proto_installed "$p"; then
      port=$(config_port_for "$p" || true)
      case "$p" in
        ss)
          read_ss_config
          ver=$("$SS_BIN_SVC" --version 2>/dev/null | head -n1 || echo "未知")
          echo -e " $(proto_display_name "$p"): [${badge}] | 端口: $(gn "${port:-?}") | 加密: ${ss_cipher} | ${ver}"
          ;;
        socks)
          read_socks_config
          ver=$("$SS_BIN_SVC" --version 2>/dev/null | head -n1 || echo "未知")
          echo -e " $(proto_display_name "$p"): [${badge}] | 端口: $(gn "${port:-?}") | 用户: ${socks_user} | ${ver}"
          ;;
        snell)
          read_snell_config
          ver=$("$SNELL_BIN" -v 2>&1 | head -n1 || echo "snell-server v${snell_ver}")
          echo -e " $(proto_display_name "$p"): [${badge}] | 端口: $(gn "${port:-?}") | 版本: v${snell_ver} | ${ver}"
          ;;
        anytls)
          read_anytls_config
          ver=$("$ANYTLS_BIN" version 2>/dev/null | head -n1 || echo "sing-box")
          echo -e " $(proto_display_name "$p"): [${badge}] | 端口: $(gn "${port:-?}") | SNI: ${anytls_sni} | ${ver}"
          ;;
        wg)
          read_wg_server_meta
          local pcount; pcount=$(wg_peer_count)
          if [[ $wg_backend == "kernel" ]]; then
            ver=$(wg --version 2>/dev/null | head -n1 || echo "wireguard-kernel")
          else
            ver=$("$ANYTLS_BIN" version 2>/dev/null | head -n1 || echo "sing-box")
          fi
          echo -e " $(proto_display_name "$p"): [${badge}] | 端口: $(gn "${port:-?}/udp") | 引擎: ${wg_backend} | Peers: ${pcount} | ${ver}"
          ;;
      esac
      if [[ $SKIP_SYSTEMD != "1" && -n $port ]]; then
        listen_ok=0
        if [[ $p == "wg" ]]; then
          wg_port_listening "$port" && listen_ok=1
        else
          port_in_use_by_system "$port" && listen_ok=1
        fi
        if (( listen_ok == 0 )); then
          note "   警告: 端口 ${port} 当前未监听!"
        fi
      fi
    else
      echo -e " $(proto_display_name "$p"): [${badge}]"
    fi
  done
  echo "————————————————————————————————————————"
  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} > 0 )); then
    echo -e " $(yn "第三方/旧版协议检测"): 发现 $(yn "${#LEGACY_IDS[@]}") 项 (${LEGACY_IDS[*]})"
    echo -e "    提示: 可执行 ./ss-rust.sh detect 查看详情，或 ./ss-rust.sh clean-legacy 清理。"
    echo "————————————————————————————————————————"
  fi
  echo
}

update_sh() {
  local force=${1:-0} cur="v${SH_VER}" dest_dir tmp bak new_ver_raw new_ver cmp
  if [[ $force != "1" ]]; then
    resolve_script_latest
    if [[ -n $CACHED_SCRIPT_LATEST ]]; then
      cmp=$(ver_cmp "$cur" "$CACHED_SCRIPT_LATEST")
      if [[ $cmp == "eq" || $cmp == "gt" ]]; then
        info "ss-rust.sh 已是最新版本 (${cur})。"
        return 0
      fi
      info "发现新版本脚本: ${cur} -> ${CACHED_SCRIPT_LATEST}，准备更新..."
    fi
  fi
  dest_dir=$(dirname -- "$0")
  [[ -w $dest_dir ]] || die "脚本所在目录不可写: ${dest_dir}"
  tmp=$(mktemp "${dest_dir}/.ss-rust.sh.new.XXXXXX") || die '创建临时文件失败.'
  if ! curl -fsSL --retry 3 --max-time "$UPSTREAM_TIMEOUT" -o "$tmp" "$SELF_URL"; then
    rm -f "$tmp"
    die '脚本更新失败.'
  fi
  if [[ ! -s $tmp ]] || ! grep -q '^SH_VER=' "$tmp" || ! bash -n "$tmp"; then
    rm -f "$tmp"
    die '下载的脚本校验失败.'
  fi
  new_ver_raw=$(sed -nE 's/^SH_VER="([^"]*)"[[:space:]]*$/\1/p' "$tmp" | head -n1 || true)
  if [[ ! $new_ver_raw =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    rm -f "$tmp"
    die "下载的脚本版本号无效: ${new_ver_raw:-empty}"
  fi
  new_ver="v${new_ver_raw#v}"
  if [[ $force != "1" ]]; then
    cmp=$(ver_cmp "$cur" "$new_ver")
    if [[ $cmp == "eq" || $cmp == "gt" ]]; then
      rm -f "$tmp"
      info "远端脚本版本 (${new_ver}) 不高于当前版本 (${cur})，已跳过覆盖（如需强制覆盖请使用 --force）."
      return 0
    fi
  fi
  if ! chmod 0755 "$tmp"; then
    rm -f "$tmp"
    die '设置脚本权限失败.'
  fi
  bak="${dest_dir}/.ss-rust.sh.bak.$$"
  if [[ -e $0 ]] && ! cp -pf "$0" "$bak"; then
    rm -f "$tmp" "$bak"
    die '备份当前脚本失败，已中止更新.'
  fi
  if ! mv -f "$tmp" "$0"; then
    rm -f "$tmp"
    die "替换脚本失败，备份保留于 ${bak}."
  fi
  rm -f "$bak"
  info "脚本已更新到最新版 (${new_ver})，请重新运行生效."
  exit 0
}

# ==========================================================
# 交互式向导 (xOS 风格)
# ==========================================================
prompt_port_for() {
  local proto=$1 def msg
  def=$(default_port_for "$proto")
  if ! port_conflict_reason "$def" "$proto" >/dev/null 2>&1; then
    def=$(random_free_port "$proto")
  fi
  while true; do
    echo -e "请输入 $(proto_display_name "$proto") 监听端口 [1-65535]"
    read -r -e -p "(默认：${def})：" input_port
    [[ -z $input_port ]] && input_port=$def
    if msg=$(port_conflict_reason "$input_port" "$proto"); then
      echo && hr && echo -e " 端口：$(gn "$input_port")" && hr && echo
      return 0
    fi
    echo -e "${RED}${msg}${RESET}"
  done
}

prompt_ss_cipher() {
  while true; do
    hr
    echo -e "请选择 Shadowsocks 加密方式："
    echo -e " $(gn "1.") aes-128-gcm"
    echo -e " $(gn "2.") aes-256-gcm $(gn "(默认/推荐)")"
    echo -e " $(gn "3.") chacha20-ietf-poly1305"
    echo -e " $(gn "4.") 2022-blake3-aes-128-gcm $(yn "(16字节 Base64)")"
    echo -e " $(gn "5.") 2022-blake3-aes-256-gcm $(yn "(32字节 Base64)")"
    echo -e " $(gn "6.") 2022-blake3-chacha20-poly1305 $(yn "(32字节 Base64)")"
    hr
    read -r -e -p "(默认：2. aes-256-gcm)：" input_cipher
    [[ -z $input_cipher ]] && input_cipher="2"
    local m
    if m=$(method_by_num "$input_cipher"); [[ -n $m ]]; then
      input_cipher=$m
    fi
    if valid_method "$input_cipher"; then
      echo && hr && echo -e " 加密：$(gn "$input_cipher")" && hr && echo
      return 0
    fi
    echo "输入错误，请输入 1-6 或完整加密名称。"
  done
}

prompt_ss_password() {
  local cipher=$1 bytes
  while true; do
    echo -e "请输入 Shadowsocks 密码"
    if [[ $cipher == 2022-* ]]; then
      bytes=$(ss2022_key_bytes "$cipher")
      note "当前 ${cipher} 须为标准 Base64 (${bytes} 字节，保留 '=' 填充；留空自动生成)"
    fi
    read -r -e -p "(默认：随机生成)：" input_pass
    if [[ -z $input_pass ]]; then
      ensure_ss_binary
      input_pass=$(gen_ss_password "$cipher")
      echo && hr && echo -e " 密码：$(gn "$input_pass")" && hr && echo
      return 0
    fi
    if ss_password_ok "$cipher" "$input_pass"; then
      echo && hr && echo -e " 密码：$(gn "$input_pass")" && hr && echo
      return 0
    fi
    echo -e "${RED}密码格式与 ${cipher} 不兼容，请重试。${RESET}"
  done
}

prompt_ss_tfo() {
  hr
  echo -e "是否开启 TCP Fast Open ？"
  echo -e " $(gn "1.") 开启  $(gn "2.") 关闭"
  hr
  read -r -e -p "(默认：1. 开启)：" input_tfo
  [[ -z $input_tfo ]] && input_tfo="1"
  if [[ $input_tfo == "1" ]]; then
    input_tfo=true
  else
    input_tfo=false
  fi
  echo && hr && echo -e " TFO 状态：$(gn "$input_tfo")" && hr && echo
}

wizard_install_ss() {
  check_legacy_conflict_for_proto ss 1
  prompt_port_for ss
  prompt_ss_cipher
  prompt_ss_password "$input_cipher"
  prompt_ss_tfo
  install_ss_core "$input_port" "$input_cipher" "$input_pass" "$input_tfo"
  view_ss
}

prompt_socks_creds() {
  while true; do
    echo -e "请输入 SOCKS5 用户名 (RFC 1929 强制认证，留空自动生成 10 位随机用户名)"
    read -r -e -p "(默认：随机生成)：" input_socks_user
    [[ -z $input_socks_user ]] && input_socks_user=$(gen_socks_username)
    if validate_safe_credential "$input_socks_user" "SOCKS5 用户名" && (( ${#input_socks_user} <= 255 )); then
      break
    fi
  done
  while true; do
    echo -e "请输入 SOCKS5 密码 (留空自动生成 16 位强随机密码)"
    read -r -e -p "(默认：随机生成)：" input_socks_pass
    [[ -z $input_socks_pass ]] && input_socks_pass=$(gen_socks_password)
    if validate_safe_credential "$input_socks_pass" "SOCKS5 密码" && (( ${#input_socks_pass} <= 255 )); then
      break
    fi
  done
  echo && hr
  echo -e " 用户名：$(gn "$input_socks_user")"
  echo -e " 密码  ：$(gn "$input_socks_pass")"
  hr && echo
}

wizard_install_socks() {
  check_legacy_conflict_for_proto socks 1
  prompt_port_for socks
  prompt_socks_creds
  install_socks_core "$input_port" "$input_socks_user" "$input_socks_pass"
  view_socks
}

prompt_snell_version() {
  resolve_snell_latest 6
  resolve_snell_latest 5
  local v6_disp=${CACHED_SNELL_V6_LATEST:-$SNELL_V6_FALLBACK_VER}
  local v5_disp=${CACHED_SNELL_V5_LATEST:-$SNELL_V5_FALLBACK_VER}
  while true; do
    hr
    echo -e "请选择 Snell 服务端版本："
    echo -e " $(gn "1.") Snell v6 (${v6_disp}) $(gn "(默认/推荐)")"
    echo -e " $(gn "2.") Snell v5 (${v5_disp}) $(yn "(兼容 Surge 5)")"
    if [[ -n $CACHED_SNELL_NEW_MAJOR ]]; then
      note "提示: 上游已发布 Snell ${CACHED_SNELL_NEW_MAJOR}，当前脚本支持 v6/v5。"
    fi
    hr
    read -r -e -p "(默认：1. v6)：" v_choice
    case "${v_choice:-1}" in
      1|6|v6) input_snell_ver="6"; return 0 ;;
      2|5|v5) input_snell_ver="5"; return 0 ;;
      *) echo "输入错误，请输入 1 或 2。" ;;
    esac
  done
}

prompt_snell_psk() {
  while true; do
    echo -e "请输入 Snell PSK 密钥 (12-255 字符，留空自动生成 32 位随机密钥)"
    read -r -e -p "(默认：随机生成)：" input_snell_psk
    [[ -z $input_snell_psk ]] && input_snell_psk=$(gen_snell_psk)
    if snell_psk_ok "$input_snell_psk"; then
      echo && hr && echo -e " PSK：$(gn "$input_snell_psk")" && hr && echo
      return 0
    fi
  done
}

wizard_install_snell() {
  check_legacy_conflict_for_proto snell 1
  prompt_snell_version
  prompt_port_for snell
  prompt_snell_psk
  install_snell_core "$input_port" "$input_snell_psk" "$input_snell_ver"
  view_snell
}

prompt_anytls_password() {
  while true; do
    echo -e "请输入 AnyTLS 密码 (留空自动生成 20 位随机密码)"
    read -r -e -p "(默认：随机生成)：" input_anytls_pass
    [[ -z $input_anytls_pass ]] && input_anytls_pass=$(gen_anytls_password)
    if validate_safe_credential "$input_anytls_pass" "AnyTLS 密码"; then
      echo && hr && echo -e " 密码：$(gn "$input_anytls_pass")" && hr && echo
      return 0
    fi
  done
}

prompt_anytls_sni_and_cert() {
  while true; do
    echo -e "请输入 AnyTLS 伪装域名 / SNI"
    read -r -e -p "(默认：www.bing.com)：" input_anytls_sni
    [[ -z $input_anytls_sni ]] && input_anytls_sni="www.bing.com"
    if valid_sni "$input_anytls_sni"; then
      break
    fi
    echo -e "${RED}无效域名，请重新输入。${RESET}"
  done
  hr
  echo -e "请选择 TLS 证书模式："
  echo -e " $(gn "1.") 自动生成 10 年自签 ECDSA 证书 $(gn "(默认/无需域名)")"
  echo -e " $(gn "2.") 指定已有证书与私钥文件路径"
  hr
  read -r -e -p "(默认：1. 自动自签)：" cert_choice
  if [[ ${cert_choice:-1} == "2" ]]; then
    input_anytls_cert_mode="custom"
    while true; do
      read -r -e -p "请输入证书文件完整路径 (.crt/.pem)：" input_anytls_crt
      [[ -r $input_anytls_crt ]] && break
      echo -e "${RED}文件不存在或不可读。${RESET}"
    done
    while true; do
      read -r -e -p "请输入私钥文件完整路径 (.key)：" input_anytls_key
      [[ -r $input_anytls_key ]] && break
      echo -e "${RED}文件不存在或不可读。${RESET}"
    done
  else
    input_anytls_cert_mode="self-signed"
    input_anytls_crt="$ANYTLS_CRT"
    input_anytls_key="$ANYTLS_KEY"
  fi
}

wizard_install_anytls() {
  check_legacy_conflict_for_proto anytls 1
  prompt_port_for anytls
  prompt_anytls_password
  prompt_anytls_sni_and_cert
  install_anytls_core "$input_port" "$input_anytls_pass" "$input_anytls_sni" "$input_anytls_cert_mode" "$input_anytls_crt" "$input_anytls_key"
  view_anytls
}

prompt_wg_peer_name() {
  local def=${1:-peer1}
  while true; do
    echo -e "请输入初始设备 / Peer 名称 (1-32 位字母、数字、_ 或 -)"
    read -r -e -p "(默认：${def})：" input_wg_peer
    [[ -z $input_wg_peer ]] && input_wg_peer=$def
    if valid_wg_peer_name "$input_wg_peer"; then
      echo && hr && echo -e " Peer 名称：$(gn "$input_wg_peer")" && hr && echo
      return 0
    fi
    echo -e "${RED}Peer 名称格式无效，仅支持 1-32 位字母、数字、下划线或短横线。${RESET}"
  done
}

prompt_wg_mtu() {
  local def=${1:-$WG_DEFAULT_MTU}
  while true; do
    echo -e "请输入 WireGuard MTU [1280-1500]"
    read -r -e -p "(默认：${def})：" input_wg_mtu
    [[ -z $input_wg_mtu ]] && input_wg_mtu=$def
    if valid_wg_mtu "$input_wg_mtu"; then
      echo && hr && echo -e " MTU：$(gn "$input_wg_mtu")" && hr && echo
      return 0
    fi
    echo -e "${RED}MTU 必须是 1280-1500 的整数。${RESET}"
  done
}

wizard_install_wg() {
  check_legacy_conflict_for_proto wg 1
  prompt_port_for wg
  prompt_wg_peer_name peer1
  install_wg_core "$input_port" "$input_wg_peer" "$WG_DEFAULT_MTU"
  view_wg
}

wg_manage_menu() {
  proto_installed wg || { echo -e "${RED}WireGuard 尚未安装。${RESET}"; return 1; }
  while true; do
    read_wg_server_meta
    local pcount
    pcount=$(wg_peer_count)
    echo && hr
    echo -e " WireGuard 多设备与参数管理 (${wg_backend}, :${wg_port}/udp, MTU=${wg_mtu}, 设备数=${pcount})"
    hr
    echo -e " $(gn "1.") 新增设备 Peer (自动分配下一空闲内网 IP)"
    echo -e " $(gn "2.") 查看设备列表与配置 / 二维码"
    echo -e " $(gn "3.") 删除 / 吊销设备 Peer"
    echo -e " $(gn "4.") 修改监听端口 (${wg_port}/udp)"
    echo -e " $(gn "5.") 修改 MTU (${wg_mtu})"
    echo -e " $(gn "0.") 返回"
    hr
    read -r -e -p "请输入选项 [0-5]：" wch
    case "${wch:-0}" in
      1)
        local def_name
        def_name=$(wg_next_auto_peer_name)
        read -r -e -p "请输入新设备名称 (默认：${def_name})：" new_peer
        [[ -z $new_peer ]] && new_peer=$def_name
        if ! valid_wg_peer_name "$new_peer"; then
          echo -e "${RED}Peer 名称格式无效，仅支持 1-32 位字母、数字、下划线或短横线。${RESET}"
        elif wg_peer_exists "$new_peer"; then
          echo -e "${RED}Peer '${new_peer}' 已存在。${RESET}"
        else
          wg_add_peer_core "$new_peer"
          view_wg_peer "$new_peer"
        fi
        ;;
      2)
        wg_list_peers
        read -r -e -p "输入要查看详情/二维码的 Peer 名称 (回车查看全部)：" vp
        if [[ -z $vp ]]; then
          view_wg
        elif wg_peer_exists "$vp"; then
          view_wg_peer "$vp"
        else
          echo -e "${RED}Peer '${vp}' 不存在。${RESET}"
        fi
        ;;
      3)
        wg_list_peers
        read -r -e -p "请输入要删除吊销的 Peer 名称 (留空取消)：" dp
        if [[ -n $dp ]]; then
          if ! valid_wg_peer_name "$dp" || ! wg_peer_exists "$dp"; then
            echo -e "${RED}Peer '${dp}' 不存在或名称无效。${RESET}"
          elif (( $(wg_peer_count) <= 1 )); then
            echo -e "${RED}不能删除最后一个 Peer '${dp}'；请先新增其他 Peer 或卸载 WireGuard。${RESET}"
          else
            wg_del_peer_core "$dp"
          fi
        fi
        ;;
      4)
        prompt_port_for wg
        wg_update_port "$input_port"
        ;;
      5)
        prompt_wg_mtu "$wg_mtu"
        wg_update_mtu "$input_wg_mtu"
        ;;
      0) return 0 ;;
      *) echo "输入错误，请输入 0-5。" ;;
    esac
  done
}

wizard_install_all() {
  info "开始一键安装全部 5 个隔离协议..."
  wizard_install_ss
  wizard_install_socks
  wizard_install_snell
  wizard_install_anytls
  wizard_install_wg
  info "全部 5 个协议部署完成！"
}

select_proto_menu() {
  local prompt_title=$1 include_all=${2:-1}
  SELECTED_PROTO=""
  echo && hr && echo -e "$prompt_title"
  echo -e " $(gn "1.") Shadowsocks / SS2022"
  echo -e " $(gn "2.") SOCKS5"
  echo -e " $(gn "3.") Snell"
  echo -e " $(gn "4.") AnyTLS"
  echo -e " $(gn "5.") WireGuard"
  [[ $include_all == "1" ]] && echo -e " $(gn "6.") 全部已安装协议"
  hr
  read -r -e -p "(默认：取消)：" sel
  case "${sel:-}" in
    1) SELECTED_PROTO='ss' ;;
    2) SELECTED_PROTO='socks' ;;
    3) SELECTED_PROTO='snell' ;;
    4) SELECTED_PROTO='anytls' ;;
    5) SELECTED_PROTO='wg' ;;
    6) [[ $include_all == "1" ]] && SELECTED_PROTO='all' || SELECTED_PROTO='' ;;
    *) SELECTED_PROTO='' ;;
  esac
}

config_menu() {
  local target
  select_proto_menu "请选择要修改配置的协议：" 0
  target=$SELECTED_PROTO
  [[ -n $target ]] || { echo "已取消..."; return 0; }
  proto_installed "$target" || { echo -e "${RED}$(proto_display_name "$target") 尚未安装。${RESET}"; return 1; }
  case "$target" in
    ss)
      read_ss_config
      echo && hr
      echo -e " $(gn "1.") 修改 端口 (${ss_port})"
      echo -e " $(gn "2.") 修改 加密 (${ss_cipher})"
      echo -e " $(gn "3.") 修改 密码"
      echo -e " $(gn "4.") 修改 TFO (${ss_tfo})"
      echo -e " $(gn "5.") 修改 全部配置"
      hr
      read -r -e -p "(默认：取消)：" ch
      case "${ch:-}" in
        1) prompt_port_for ss; install_ss_core "$input_port" "$ss_cipher" "$ss_password" "$ss_tfo" ;;
        2) prompt_ss_cipher
           if ! ss_password_ok "$input_cipher" "$ss_password"; then
             note "原密码与 ${input_cipher} 不兼容，需重新设置密码。"
             prompt_ss_password "$input_cipher"
             ss_password=$input_pass
           fi
           install_ss_core "$ss_port" "$input_cipher" "$ss_password" "$ss_tfo" ;;
        3) prompt_ss_password "$ss_cipher"; install_ss_core "$ss_port" "$ss_cipher" "$input_pass" "$ss_tfo" ;;
        4) prompt_ss_tfo; install_ss_core "$ss_port" "$ss_cipher" "$ss_password" "$input_tfo" ;;
        5) wizard_install_ss ;;
        *) echo "已取消..." ;;
      esac
      ;;
    socks)
      read_socks_config
      echo && hr
      echo -e " $(gn "1.") 修改 端口 (${socks_port})"
      echo -e " $(gn "2.") 修改 用户名/密码"
      echo -e " $(gn "3.") 修改 全部配置"
      hr
      read -r -e -p "(默认：取消)：" ch
      case "${ch:-}" in
        1) prompt_port_for socks; install_socks_core "$input_port" "$socks_user" "$socks_pass" ;;
        2) prompt_socks_creds; install_socks_core "$socks_port" "$input_socks_user" "$input_socks_pass" ;;
        3) wizard_install_socks ;;
        *) echo "已取消..." ;;
      esac
      ;;
    snell)
      read_snell_config
      echo && hr
      echo -e " $(gn "1.") 修改 端口 (${snell_port})"
      echo -e " $(gn "2.") 修改 PSK"
      echo -e " $(gn "3.") 切换 Snell 版本 (当前 v${snell_ver})"
      echo -e " $(gn "4.") 修改 全部配置"
      hr
      read -r -e -p "(默认：取消)：" ch
      case "${ch:-}" in
        1) prompt_port_for snell; install_snell_core "$input_port" "$snell_psk" "$snell_ver" ;;
        2) prompt_snell_psk; install_snell_core "$snell_port" "$input_snell_psk" "$snell_ver" ;;
        3) prompt_snell_version; install_snell_core "$snell_port" "$snell_psk" "$input_snell_ver" ;;
        4) wizard_install_snell ;;
        *) echo "已取消..." ;;
      esac
      ;;
    anytls)
      read_anytls_config
      echo && hr
      echo -e " $(gn "1.") 修改 端口 (${anytls_port})"
      echo -e " $(gn "2.") 修改 密码"
      echo -e " $(gn "3.") 修改 SNI 与 TLS 证书 (${anytls_sni} / ${anytls_cert_mode})"
      echo -e " $(gn "4.") 修改 全部配置"
      hr
      read -r -e -p "(默认：取消)：" ch
      case "${ch:-}" in
        1) prompt_port_for anytls; install_anytls_core "$input_port" "$anytls_pass" "$anytls_sni" "$anytls_cert_mode" "$anytls_crt" "$anytls_key" ;;
        2) prompt_anytls_password; install_anytls_core "$anytls_port" "$input_anytls_pass" "$anytls_sni" "$anytls_cert_mode" "$anytls_crt" "$anytls_key" ;;
        3) prompt_anytls_sni_and_cert; install_anytls_core "$anytls_port" "$anytls_pass" "$input_anytls_sni" "$input_anytls_cert_mode" "$input_anytls_crt" "$input_anytls_key" ;;
        4) wizard_install_anytls ;;
        *) echo "已取消..." ;;
      esac
      ;;
    wg)
      read_wg_server_meta
      echo && hr
      echo -e " $(gn "1.") 修改 监听端口 (${wg_port}/udp)"
      echo -e " $(gn "2.") 修改 MTU (${wg_mtu})"
      echo -e " $(gn "3.") 多设备 Peer 管理 (新增 / 查看 / 删除)"
      echo -e " $(gn "4.") 重新部署 WireGuard"
      hr
      read -r -e -p "(默认：取消)：" ch
      case "${ch:-}" in
        1) prompt_port_for wg; wg_update_port "$input_port" ;;
        2) prompt_wg_mtu "$wg_mtu"; wg_update_mtu "$input_wg_mtu" ;;
        3) wg_manage_menu ;;
        4) wizard_install_wg ;;
        *) echo "已取消..." ;;
      esac
      ;;
  esac
}

menu_update() {
  check_updates
  echo
  hr
  echo -e " $(gn "1.") 一键更新全部可更新组件"
  echo -e " $(gn "2.") 强制重新下载并更新全部已安装组件"
  echo -e " $(gn "3.") 按协议单独更新"
  echo -e " $(gn "4.") 检查并更新脚本本身 (ss-rust.sh)"
  echo -e " $(gn "0.") 返回"
  hr
  read -r -e -p "请输入选项 [0-4] (默认：0)：" uch
  case "${uch:-0}" in
    1) do_update_target all 0 || note "部分组件更新未成功，失败项已保留原版本。" ;;
    2) do_update_target all 1 || note "部分组件更新未成功，失败项已保留原版本。" ;;
    3)
      local target fch force_flag=0
      select_proto_menu "请选择要更新的协议：" 0
      target=$SELECTED_PROTO
      [[ -n $target ]] || { echo "已取消..."; return 0; }
      proto_installed "$target" || { echo -e "${RED}$(proto_display_name "$target") 尚未安装。${RESET}"; return 0; }
      read -r -e -p "是否强制重新下载覆盖? [y/N]：" fch
      [[ ${fch:-n} =~ ^[Yy]$ ]] && force_flag=1
      do_update_target "$target" "$force_flag" || note "更新未成功，已保留原版本。"
      ;;
    4) update_sh 0 ;;
    0) return 0 ;;
    *) echo "输入错误，请输入 0-4。" ;;
  esac
}

menu_uninstall() {
  local target
  select_proto_menu "请选择要卸载的协议：" 1
  target=$SELECTED_PROTO
  [[ -n $target ]] || { echo "已取消..."; return 0; }
  if [[ $target == "all" ]]; then
    uninstall_all
  else
    uninstall_proto "$target"
  fi
}

menu_svc() {
  local action=$1 target
  select_proto_menu "请选择要 ${action} 的服务：" 1
  target=$SELECTED_PROTO
  [[ -n $target ]] || { echo "已取消..."; return 0; }
  if [[ $target == "all" ]]; then
    svc_action_all "$action"
  else
    svc_action_proto "$action" "$target"
  fi
}

menu_view() {
  local target
  select_proto_menu "请选择要查看配置的协议：" 1
  target=$SELECTED_PROTO
  [[ -n $target ]] || { echo "已取消..."; return 0; }
  view_all "$target"
}

banner_detail() {
  local p=$1 port
  if ! proto_installed "$p"; then
    return 0
  fi
  port=$(config_port_for "$p" || true)
  case "$p" in
    ss)
      local c; c=$(json_read_str "$SS_CFG" '.method // empty' 'method')
      printf ' (%s:%s)' "${port:-?}" "${c:-?}"
      ;;
    socks)
      printf ' (:%s RFC1929)' "${port:-?}"
      ;;
    snell)
      local v; v=$(detect_snell_version)
      printf ' (:%s v%s)' "${port:-?}" "$v"
      ;;
    anytls)
      local s; s=$(json_read_str "$ANYTLS_CFG" '.inbounds[0].tls.server_name // empty' 'server_name')
      printf ' (:%s %s)' "${port:-?}" "${s:-?}"
      ;;
    wg)
      local b cnt
      b=$(wg_installed_backend)
      cnt=$(wg_peer_count)
      printf ' (%s :%s/udp peers:%s)' "${b:-?}" "${port:-?}" "${cnt:-0}"
      ;;
  esac
}

# ==========================================================
# 第三方 / 旧版协议检测与卸载
# ==========================================================
legacy_path() {
  local p=$1
  [[ $p == /* ]] || p="/${p}"
  printf '%s%s' "$LEGACY_ROOT" "$p"
}

legacy_is_managed_unit() {
  case "$1" in
    "$SS_UNIT_NAME"|"$SOCKS_UNIT_NAME"|"$SNELL_UNIT_NAME"|"$ANYTLS_UNIT_NAME"|"$WG_USERSPACE_UNIT_NAME"|"$WG_KERNEL_UNIT_NAME")
      return 0 ;;
    *)
      return 1 ;;
  esac
}

legacy_canonical_rel() {
  local full=$1 parent base canon_parent canon_full canon_root rel
  [[ -n $full ]] || return 1
  [[ $full != *$'\n'* && $full != *$'\r'* ]] || return 1
  [[ ! $full =~ [[:cntrl:]] ]] || return 1
  [[ $full == /* ]] || return 1
  [[ $full != *//* ]] || return 1
  [[ $full != */../* && $full != */.. && $full != ../* && $full != .. ]] || return 1
  [[ $full != */./* && $full != */. ]] || return 1

  while [[ $full != "/" && $full == */ ]]; do
    full=${full%/}
  done
  [[ -n $full && $full != "/" ]] || return 1

  parent=$(dirname -- "$full")
  base=$(basename -- "$full")
  [[ -n $base && $base != "." && $base != ".." && $base != */* ]] || return 1

  if [[ -d $parent ]]; then
    canon_parent=$(readlink -f -- "$parent" 2>/dev/null || true)
  else
    canon_parent=$(readlink -m -- "$parent" 2>/dev/null || true)
  fi
  [[ -n $canon_parent ]] || return 1
  canon_full="${canon_parent%/}/${base}"

  if [[ -n $LEGACY_ROOT ]]; then
    if [[ -d $LEGACY_ROOT ]]; then
      canon_root=$(readlink -f -- "$LEGACY_ROOT" 2>/dev/null || true)
    else
      canon_root=$(readlink -m -- "$LEGACY_ROOT" 2>/dev/null || true)
    fi
    [[ -n $canon_root && $canon_root != "/" ]] || return 1
    canon_root=${canon_root%/}
    if [[ $canon_parent != "$canon_root" && $canon_parent != "${canon_root}/"* ]]; then
      return 1
    fi
    rel=${canon_full#"$canon_root"}
  else
    rel=$canon_full
  fi
  printf '%s' "$rel"
}

legacy_unit_name_allowed_for_component() {
  local u=$1 comp_id=${2:-} allow_legacy_ss_cfg=${3:-0}
  [[ -n $u && $u != */* && $u =~ ^[A-Za-z0-9_.@-]+$ ]] || return 1
  if legacy_is_managed_unit "$u"; then
    if [[ $comp_id == "ss-rust-legacy" && $allow_legacy_ss_cfg == "1" && $u == "$SS_UNIT_NAME" ]] && ! proto_installed ss; then
      return 0
    fi
    return 1
  fi
  case "$comp_id" in
    ss-libev)
      case "$u" in shadowsocks-libev.service|shadowsocks-libev-server@*.service|ss-libev.service) return 0 ;; esac ;;
    ss-rust-3p)
      case "$u" in shadowsocks-rust.service|shadowsocks-rust@*.service|ssserver.service|ss-server.service) return 0 ;; esac ;;
    ss-rust-legacy)
      return 1 ;;
    ss-other)
      case "$u" in shadowsocks.service|shadowsocks-go.service|go-shadowsocks2.service|shadowsocksr.service|ssr.service) return 0 ;; esac ;;
    danted)
      case "$u" in danted.service) return 0 ;; esac ;;
    gost)
      case "$u" in gost.service|gost@*.service) return 0 ;; esac ;;
    microsocks)
      case "$u" in microsocks.service) return 0 ;; esac ;;
    3proxy)
      case "$u" in 3proxy.service) return 0 ;; esac ;;
    snell-3p)
      case "$u" in snell.service|snell-server.service|snell@*.service|snell-v*.service) return 0 ;; esac ;;
    anytls-3p)
      case "$u" in anytls.service|anytls-server.service|anytls-rs.service) return 0 ;; esac ;;
    singbox-3p)
      case "$u" in sing-box.service|sing-box@*.service|singbox.service) return 0 ;; esac ;;
    wg-*)
      local wg_if=${comp_id#wg-}
      [[ -n $wg_if && $wg_if != "$WG_IFACE" && $wg_if =~ ^[A-Za-z0-9_.-]+$ ]] || return 1
      [[ $u == "wg-quick@${wg_if}.service" ]] && return 0 ;;
    awg-3p)
      case "$u" in awg-quick@*.service) return 0 ;; esac ;;
    xray)
      case "$u" in xray.service|xray@*.service) return 0 ;; esac ;;
    v2ray)
      case "$u" in v2ray.service|v2ray@*.service) return 0 ;; esac ;;
    hysteria)
      case "$u" in hysteria-server.service|hysteria-server@*.service|hysteria.service|hy2.service) return 0 ;; esac ;;
    tuic)
      case "$u" in tuic.service|tuic-server.service) return 0 ;; esac ;;
    trojan)
      case "$u" in trojan.service|trojan-go.service|trojan-gfw.service) return 0 ;; esac ;;
    x-ui)
      case "$u" in x-ui.service|3x-ui.service) return 0 ;; esac ;;
    mihomo)
      case "$u" in mihomo.service|clash.service|clash-meta.service) return 0 ;; esac ;;
  esac
  return 1
}

legacy_unit_name_allowed() {
  local u=$1 allow_legacy_ss_cfg=${2:-0} comp_id=${3:-}
  [[ -n $u && $u != */* && $u =~ ^[A-Za-z0-9_.@-]+$ ]] || return 1
  if [[ -n $comp_id ]]; then
    legacy_unit_name_allowed_for_component "$u" "$comp_id" "$allow_legacy_ss_cfg"
    return $?
  fi
  if legacy_is_managed_unit "$u"; then
    if [[ $allow_legacy_ss_cfg == "1" && $u == "$SS_UNIT_NAME" ]] && ! proto_installed ss; then
      return 0
    fi
    return 1
  fi
  case "$u" in
    shadowsocks-libev.service|shadowsocks-libev-server@*.service|ss-libev.service| \
    shadowsocks-rust.service|shadowsocks-rust@*.service|ssserver.service|ss-server.service| \
    shadowsocks.service|shadowsocks-go.service|go-shadowsocks2.service|shadowsocksr.service|ssr.service| \
    danted.service|gost.service|gost@*.service|microsocks.service|3proxy.service| \
    snell.service|snell-server.service|snell@*.service|snell-v*.service| \
    anytls.service|anytls-server.service|anytls-rs.service| \
    sing-box.service|sing-box@*.service|singbox.service| \
    awg-quick@*.service|xray.service|xray@*.service|v2ray.service|v2ray@*.service| \
    hysteria-server.service|hysteria-server@*.service|hysteria.service|hy2.service| \
    tuic.service|tuic-server.service|trojan.service|trojan-go.service|trojan-gfw.service| \
    x-ui.service|3x-ui.service|mihomo.service|clash.service|clash-meta.service)
      return 0
      ;;
    wg-quick@*.service)
      local wg_if=${u#wg-quick@}
      wg_if=${wg_if%.service}
      [[ -n $wg_if && $wg_if != "$WG_IFACE" && $wg_if =~ ^[A-Za-z0-9_.-]+$ ]]
      return $?
      ;;
    *)
      return 1
      ;;
  esac
}

legacy_rel_owned_by_component() {
  local comp_id=$1 kind=$2 rel=$3 allow_legacy_ss_cfg=${4:-0}
  if [[ $kind == "dir" ]]; then
    case "$comp_id" in
      ss-libev) [[ $rel == "/etc/shadowsocks-libev" ]] ;;
      ss-rust-3p) [[ $rel == "/etc/shadowsocks-rust" ]] ;;
      ss-other) [[ $rel == "/etc/shadowsocks-go" || $rel == "/etc/shadowsocksr" ]] ;;
      gost) [[ $rel == "/etc/gost" ]] ;;
      3proxy) [[ $rel == "/etc/3proxy" ]] ;;
      snell-3p) case "$rel" in /etc/snell|/usr/local/snell|/root/snell|/opt/snell) return 0 ;; esac; return 1 ;;
      anytls-3p) case "$rel" in /etc/anytls|/usr/local/etc/anytls|/usr/local/anytls) return 0 ;; esac; return 1 ;;
      singbox-3p) case "$rel" in /etc/sing-box|/usr/local/etc/sing-box) return 0 ;; esac; return 1 ;;
      awg-3p) [[ $rel == "/etc/amnezia/amneziawg" ]] ;;
      xray) case "$rel" in /usr/local/etc/xray|/etc/xray|/usr/local/share/xray) return 0 ;; esac; return 1 ;;
      v2ray) case "$rel" in /usr/local/etc/v2ray|/etc/v2ray|/usr/local/share/v2ray) return 0 ;; esac; return 1 ;;
      hysteria) [[ $rel == "/etc/hysteria" ]] ;;
      tuic) [[ $rel == "/etc/tuic" ]] ;;
      trojan) case "$rel" in /etc/trojan|/etc/trojan-go|/usr/local/etc/trojan) return 0 ;; esac; return 1 ;;
      x-ui) case "$rel" in /usr/local/x-ui|/etc/x-ui) return 0 ;; esac; return 1 ;;
      mihomo) case "$rel" in /etc/mihomo|/etc/clash) return 0 ;; esac; return 1 ;;
      *) return 1 ;;
    esac
    return $?
  fi

  case "$rel" in
    /etc/systemd/system/multi-user.target.wants/*.service)
      local u=${rel#/etc/systemd/system/multi-user.target.wants/}
      legacy_unit_name_allowed_for_component "$u" "$comp_id" "$allow_legacy_ss_cfg"
      return $?
      ;;
    /etc/systemd/system/*.service)
      local u=${rel#/etc/systemd/system/}
      legacy_unit_name_allowed_for_component "$u" "$comp_id" "$allow_legacy_ss_cfg"
      return $?
      ;;
  esac

  case "$comp_id" in
    ss-libev)
      [[ $rel == "/usr/local/bin/ss-server" ]] ;;
    ss-rust-3p)
      [[ $rel == "/usr/local/bin/ssserver" || $rel == "/usr/bin/ssserver" ]] ;;
    ss-rust-legacy)
      if [[ $rel == "/etc/ss-rust/config.json" ]]; then
        [[ $allow_legacy_ss_cfg == "1" ]] && ! proto_installed ss
        return $?
      fi
      [[ $rel == "/usr/local/bin/ss-rust" || $rel == "/usr/local/bin/ss-rust.glibc-bak" || $rel == "/etc/ss-rust.json" ]] ;;
    ss-other)
      case "$rel" in /etc/shadowsocks.json|/usr/local/bin/go-shadowsocks2|/usr/local/bin/shadowsocks-server) return 0 ;; esac; return 1 ;;
    danted)
      [[ $rel == "/etc/danted.conf" ]] ;;
    gost)
      [[ $rel == "/usr/local/bin/gost" || $rel == "/usr/bin/gost" ]] ;;
    microsocks)
      [[ $rel == "/usr/local/bin/microsocks" ]] ;;
    3proxy)
      [[ $rel == "/usr/local/bin/3proxy" || $rel == "/etc/3proxy.cfg" ]] ;;
    snell-3p)
      case "$rel" in /etc/snell-server.conf|/etc/snell.conf|/usr/local/bin/snell-server|/usr/bin/snell-server|/usr/local/snell/snell-server) return 0 ;; esac; return 1 ;;
    anytls-3p)
      case "$rel" in /usr/local/bin/anytls-server|/usr/bin/anytls-server|/usr/local/bin/anytls-rs|/usr/local/anytls/anytls-server) return 0 ;; esac; return 1 ;;
    singbox-3p)
      [[ $rel == "/usr/local/bin/sing-box" || $rel == "/usr/bin/sing-box" ]] ;;
    wg-*)
      local wg_if=${comp_id#wg-}
      [[ -n $wg_if && $wg_if != "$WG_IFACE" && $wg_if =~ ^[A-Za-z0-9_.-]+$ ]] || return 1
      [[ $rel == "/etc/wireguard/${wg_if}.conf" ]] ;;
    awg-3p)
      [[ $rel == "/usr/local/bin/amneziawg-go" || $rel == "/usr/bin/awg" ]] ;;
    xray)
      [[ $rel == "/usr/local/bin/xray" || $rel == "/usr/bin/xray" ]] ;;
    v2ray)
      [[ $rel == "/usr/local/bin/v2ray" || $rel == "/usr/bin/v2ray" ]] ;;
    hysteria)
      [[ $rel == "/usr/local/bin/hysteria" || $rel == "/usr/bin/hysteria" ]] ;;
    tuic)
      [[ $rel == "/usr/local/bin/tuic-server" || $rel == "/usr/local/bin/tuic" ]] ;;
    trojan)
      [[ $rel == "/usr/local/bin/trojan" || $rel == "/usr/local/bin/trojan-go" ]] ;;
    x-ui)
      [[ $rel == "/usr/bin/x-ui" || $rel == "/usr/local/bin/x-ui" || $rel == "/usr/local/x-ui/x-ui" ]] ;;
    mihomo)
      [[ $rel == "/usr/local/bin/mihomo" || $rel == "/usr/local/bin/clash" || $rel == "/usr/local/bin/clash-meta" ]] ;;
    *)
      return 1 ;;
  esac
}

legacy_path_allowed_for_deletion() {
  local full=$1 kind=${2:-file} allow_legacy_ss_cfg=${3:-0} comp_id=${4:-} rel canon_full norm_cfg
  rel=$(legacy_canonical_rel "$full") || return 1

  if [[ -e $full || -L $full ]]; then
    if [[ $kind == "dir" ]]; then
      [[ ! -L $full && -d $full ]] || return 1
    else
      [[ -L $full || -f $full ]] || return 1
    fi
  fi

  norm_cfg=$(readlink -m -- "${CFGDIR%/}" 2>/dev/null || printf '%s' "${CFGDIR%/}")
  canon_full=$(readlink -m -- "$full" 2>/dev/null || printf '%s' "$full")
  if [[ -n $norm_cfg && ( $canon_full == "$norm_cfg" || $canon_full == "${norm_cfg}/"* ) ]]; then
    if [[ $kind == "file" && $allow_legacy_ss_cfg == "1" ]] && ! proto_installed ss && [[ $canon_full == "${norm_cfg}/config.json" ]] && [[ -z $comp_id || $comp_id == "ss-rust-legacy" ]]; then
      :
    else
      return 1
    fi
  fi
  if [[ $canon_full == "$WG_KERNEL_CFG" || $rel == "/etc/wireguard/${WG_IFACE}.conf" ]]; then
    return 1
  fi

  if [[ -n $comp_id ]]; then
    legacy_rel_owned_by_component "$comp_id" "$kind" "$rel" "$allow_legacy_ss_cfg" || return 1
  elif [[ $kind == "dir" ]]; then
    case "$rel" in
      /etc/shadowsocks-libev|/etc/shadowsocks-rust|/etc/shadowsocks-go|/etc/shadowsocksr| \
      /etc/gost|/etc/3proxy|/etc/snell|/usr/local/snell|/root/snell|/opt/snell| \
      /etc/anytls|/usr/local/etc/anytls|/usr/local/anytls|/etc/sing-box|/usr/local/etc/sing-box| \
      /etc/amnezia/amneziawg|/usr/local/etc/xray|/etc/xray|/usr/local/share/xray| \
      /usr/local/etc/v2ray|/etc/v2ray|/usr/local/share/v2ray|/etc/hysteria|/etc/tuic| \
      /etc/trojan|/etc/trojan-go|/usr/local/etc/trojan|/usr/local/x-ui|/etc/x-ui| \
      /etc/mihomo|/etc/clash)
        ;;
      *)
        return 1
        ;;
    esac
  else
    local allowed=0
    case "$rel" in
      /etc/systemd/system/multi-user.target.wants/*.service)
        local u=${rel#/etc/systemd/system/multi-user.target.wants/}
        legacy_unit_name_allowed "$u" "$allow_legacy_ss_cfg" && allowed=1
        ;;
      /etc/systemd/system/*.service)
        local u=${rel#/etc/systemd/system/}
        legacy_unit_name_allowed "$u" "$allow_legacy_ss_cfg" && allowed=1
        ;;
      /etc/wireguard/*.conf)
        local wg_base=${rel#/etc/wireguard/}
        local wg_if=${wg_base%.conf}
        if [[ $wg_base != */* && -n $wg_if && $wg_if != "$WG_IFACE" && $wg_if =~ ^[A-Za-z0-9_.-]+$ ]]; then
          allowed=1
        fi
        ;;
      /etc/ss-rust/config.json)
        if [[ $allow_legacy_ss_cfg == "1" ]] && ! proto_installed ss; then
          allowed=1
        fi
        ;;
      /etc/shadowsocks.json|/etc/ss-rust.json|/etc/danted.conf|/etc/3proxy.cfg|/etc/snell-server.conf|/etc/snell.conf| \
      /usr/local/bin/ss-server|/usr/local/bin/ssserver|/usr/bin/ssserver| \
      /usr/local/bin/ss-rust|/usr/local/bin/ss-rust.glibc-bak| \
      /usr/local/bin/go-shadowsocks2|/usr/local/bin/shadowsocks-server| \
      /usr/local/bin/gost|/usr/bin/gost|/usr/local/bin/microsocks|/usr/local/bin/3proxy| \
      /usr/local/bin/snell-server|/usr/bin/snell-server|/usr/local/snell/snell-server| \
      /usr/local/bin/anytls-server|/usr/bin/anytls-server|/usr/local/bin/anytls-rs|/usr/local/anytls/anytls-server| \
      /usr/local/bin/sing-box|/usr/bin/sing-box|/usr/local/bin/amneziawg-go|/usr/bin/awg| \
      /usr/local/bin/xray|/usr/bin/xray|/usr/local/bin/v2ray|/usr/bin/v2ray| \
      /usr/local/bin/hysteria|/usr/bin/hysteria|/usr/local/bin/tuic-server|/usr/local/bin/tuic| \
      /usr/local/bin/trojan|/usr/local/bin/trojan-go|/usr/bin/x-ui|/usr/local/bin/x-ui|/usr/local/x-ui/x-ui| \
      /usr/local/bin/mihomo|/usr/local/bin/clash|/usr/local/bin/clash-meta)
        allowed=1
        ;;
    esac
    (( allowed == 1 )) || return 1
  fi

  if [[ $kind == "dir" ]]; then
    return 0
  fi

  # 保护本脚本已安装协议正在使用的二进制与符号链接
  case "$rel" in
    /usr/local/bin/ssservice|/usr/local/bin/ssserver|/usr/local/bin/sslocal)
      if proto_installed ss || proto_installed socks; then
        return 1
      fi
      ;;
    /usr/local/bin/ss-rust)
      if proto_installed ss || proto_installed socks; then
        if [[ -L $full ]]; then
          local ss_link_target="" expected_svc=""
          ss_link_target=$(readlink -f -- "$full" 2>/dev/null || true)
          expected_svc=$(readlink -f -- "$SS_BIN_SVC" 2>/dev/null || printf '%s' "$SS_BIN_SVC")
          if [[ $ss_link_target == "$expected_svc" || $ss_link_target == "$(legacy_path "/usr/local/bin/ssservice")" ]]; then
            return 1
          fi
        fi
      fi
      ;;
    /usr/local/bin/snell-server)
      proto_installed snell && return 1
      ;;
    /usr/local/bin/ss-rust-anytls)
      if proto_installed anytls || wg_uses_anytls_binary; then
        return 1
      fi
      ;;
  esac
  if [[ $canon_full == "$SS_BIN_SVC" || $canon_full == "$SS_BIN_SERVER" || $canon_full == "$SS_BIN_LOCAL" ]]; then
    if proto_installed ss || proto_installed socks; then
      return 1
    fi
  fi
  [[ $canon_full == "$SNELL_BIN" ]] && proto_installed snell && return 1
  if [[ $canon_full == "$ANYTLS_BIN" ]] && { proto_installed anytls || wg_uses_anytls_binary; }; then
    return 1
  fi

  if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] && [[ $rel == /usr/* || $rel == /bin/* || $rel == /sbin/* || $rel == /lib/* ]]; then
    if command -v dpkg >/dev/null 2>&1 && dpkg -S "$canon_full" >/dev/null 2>&1; then
      return 1
    fi
  fi

  return 0
}

legacy_path_safe_to_delete() {
  local full=$1 allow_legacy_ss_cfg=${2:-0} comp_id=${3:-} kind="file"
  if [[ ! -L $full && -d $full ]]; then
    kind="dir"
  fi
  legacy_path_allowed_for_deletion "$full" "$kind" "$allow_legacy_ss_cfg" "$comp_id"
}

legacy_safe_remove() {
  local path=$1 allow_legacy_ss_cfg=${2:-0} comp_id=${3:-}
  [[ -e $path || -L $path ]] || return 0
  if [[ -z $comp_id ]]; then
    note "跳过未绑定组件的删除路径: ${path}"
    return 1
  fi
  if [[ -L $path || -f $path ]]; then
    if ! legacy_path_allowed_for_deletion "$path" file "$allow_legacy_ss_cfg" "$comp_id"; then
      note "跳过受保护或非组件白名单路径 (${comp_id}): ${path}"
      return 1
    fi
    rm -f -- "$path" || return 1
  elif [[ -d $path ]]; then
    if ! legacy_path_allowed_for_deletion "$path" dir "$allow_legacy_ss_cfg" "$comp_id"; then
      note "跳过受保护或非组件白名单目录 (${comp_id}): ${path}"
      return 1
    fi
    rm -rf -- "$path" || return 1
  else
    note "跳过非普通文件/目录路径: ${path}"
    return 1
  fi
  if [[ -e $path || -L $path ]]; then
    echo -e "${RED}删除路径后仍存在: ${path}${RESET}" >&2
    return 1
  fi
  return 0
}

legacy_safe_rmdir_if_empty() {
  local path=$1 allow_legacy_ss_cfg=${2:-0} rel=""
  [[ -d $path && ! -L $path ]] || return 0
  rel=$(legacy_canonical_rel "$path") || return 1
  if [[ $rel == "/etc/ss-rust" ]] && (( allow_legacy_ss_cfg == 1 )) && ! proto_installed ss; then
    rmdir -- "$path" 2>/dev/null || true
    return 0
  fi
  return 1
}

legacy_unit_file_path() {
  local u=$1 d
  for d in \
    "$(legacy_path "/etc/systemd/system")" \
    "$(legacy_path "/etc/systemd/system/multi-user.target.wants")" \
    "$(legacy_path "/lib/systemd/system")" \
    "$(legacy_path "/usr/lib/systemd/system")"; do
    if [[ -e "${d}/${u}" || -L "${d}/${u}" ]]; then
      printf '%s/%s' "$d" "$u"
      return 0
    fi
  done
  return 1
}

legacy_unit_exists() {
  legacy_unit_file_path "$1" >/dev/null 2>&1
}

legacy_pkg_installed() {
  local pkg=$1
  [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] || return 1
  command -v dpkg-query >/dev/null 2>&1 || return 1
  dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q 'install ok installed'
}

legacy_unit_state() {
  local u=$1 st=""
  if [[ -n $LEGACY_ROOT || $SKIP_SYSTEMD == "1" ]]; then
    printf 'inactive'
    return 0
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    printf 'unknown'
    return 1
  fi
  if ! st=$(systemctl show -p ActiveState --value "$u" 2>/dev/null) || [[ -z $st ]]; then
    printf 'unknown'
    return 1
  fi
  printf '%s' "$st"
  return 0
}

legacy_unit_active() {
  local u=$1 st=""
  [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] || return 1
  if ! st=$(legacy_unit_state "$u"); then
    return 0
  fi
  case "$st" in
    active|activating|reloading|deactivating) return 0 ;;
    *) return 1 ;;
  esac
}

legacy_unit_confirmed_stopped() {
  local u=$1 show_out="" active_st="" main_pid="" line
  [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] || return 0
  command -v systemctl >/dev/null 2>&1 || return 1
  if ! show_out=$(systemctl show -p ActiveState -p MainPID "$u" 2>/dev/null); then
    return 1
  fi
  while IFS= read -r line; do
    case "$line" in
      ActiveState=*) active_st=${line#ActiveState=} ;;
      MainPID=*) main_pid=${line#MainPID=} ;;
    esac
  done <<< "$show_out"
  case "$active_st" in
    inactive|failed) ;;
    *) return 1 ;;
  esac
  [[ $main_pid == "0" ]] || return 1
  return 0
}

legacy_extract_ports_from_config() {
  local pipe_paths=$1 p files="" f raw_ports="" port seen=" " out=""
  local prev_nullglob paths_arr=()
  prev_nullglob=$(shopt -p nullglob || true)
  shopt -s nullglob

  IFS='|' read -ra paths_arr <<< "$pipe_paths"
  for p in "${paths_arr[@]}"; do
    [[ -n $p ]] || continue
    if [[ -f $p ]]; then
      files+="${p}"$'\n'
    elif [[ -d $p ]]; then
      while IFS= read -r f; do
        [[ -n $f ]] && files+="${f}"$'\n'
      done < <(find "$p" -maxdepth 2 -type f \( -name '*.json' -o -name '*.conf' -o -name '*.yaml' -o -name '*.yml' -o -name '*.toml' -o -name '*.ini' \) 2>/dev/null || true)
    fi
  done
  eval "$prev_nullglob"

  while IFS= read -r f; do
    [[ -n $f && -r $f ]] || continue
    raw_ports+=$(awk '
      BEGIN { IGNORECASE = 0 }
      /^[[:space:]]*(#|;|\/\/)/ { next }
      {
        line = $0
        # JSON: "server_port": 8388 / "listen_port": 8443 / "local_port": 1080 / "port": 443
        if (match(line, /"(server_port|listen_port|local_port|port)"[[:space:]]*:[[:space:]]*[0-9]+/)) {
          seg = substr(line, RSTART, RLENGTH)
          sub(/^.*:[[:space:]]*/, "", seg)
          print seg
        }
        # INI/YAML host:port on listen line
        if (match(line, /^[[:space:]]*listen[[:space:]]*[:=][[:space:]]*[^#]*:[0-9]+/)) {
          seg = substr(line, RSTART, RLENGTH)
          sub(/^.*:/, "", seg)
          sub(/[^0-9].*$/, "", seg)
          if (seg ~ /^[0-9]+$/) print seg
        }
        # ListenPort = 51820 / port: 1080 / port = 1080
        if (match(line, /(^|[[:space:]])(ListenPort|server_port|port)[[:space:]]*[:=][[:space:]]*[0-9]+/)) {
          seg = substr(line, RSTART, RLENGTH)
          sub(/^.*[:=][[:space:]]*/, "", seg)
          if (seg ~ /^[0-9]+$/) print seg
        }
      }
    ' "$f" 2>/dev/null || true)$'\n'
  done <<< "$files"

  for port in $raw_ports; do
    if valid_port "$port" && [[ $seen != *" ${port} "* ]]; then
      seen+="${port} "
      out+="${out:+,}${port}"
    fi
  done
  printf '%s' "$out"
}

legacy_live_ports_for_unit() {
  local units=$1 u pid="" all_pids="" ports="" line p seen=" " out=""
  [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] || return 0
  command -v ss >/dev/null 2>&1 || return 0
  for u in $units; do
    pid=$(systemctl show -p MainPID --value "$u" 2>/dev/null || true)
    [[ $pid =~ ^[1-9][0-9]*$ ]] && all_pids+=" pid=${pid},"
  done
  [[ -n $all_pids ]] || return 0

  while IFS= read -r line; do
    for pid in $all_pids; do
      if [[ $line == *"$pid"* ]]; then
        p=$(printf '%s\n' "$line" | awk '{print $5}')
        p=${p##*:}
        p=${p%%\%*}
        if valid_port "$p" && [[ $seen != *" ${p} "* ]]; then
          seen+="${p} "
          out+="${out:+,}${p}"
        fi
      fi
    done
  done < <(ss -H -tulnp 2>/dev/null || true)
  printf '%s' "$out"
}

legacy_add_item() {
  LEGACY_IDS+=("$1")
  LEGACY_CATS+=("$2")
  LEGACY_NAMES+=("$3")
  LEGACY_SOURCES+=("$4")
  LEGACY_UNITS+=("$5")
  LEGACY_PKGS+=("$6")
  LEGACY_BINS+=("$7")
  LEGACY_CFGS+=("$8")
  LEGACY_PORTS+=("$9")
  LEGACY_STATES+=("${10}")
  LEGACY_NOTES+=("${11:-}")
}

legacy_pipe_append_unique() {
  local current=$1 cand=$2 item
  [[ -n $cand ]] || { printf '%s' "$current"; return 0; }
  local IFS='|'
  for item in $current; do
    [[ $item == "$cand" ]] && { printf '%s' "$current"; return 0; }
  done
  if [[ -n $current ]]; then
    printf '%s|%s' "$current" "$cand"
  else
    printf '%s' "$cand"
  fi
}

legacy_cfg_covered() {
  local current=$1 cand=$2 item
  local IFS='|'
  for item in $current; do
    [[ -n $item ]] || continue
    if [[ $cand == "$item" || $cand == "${item}/"* ]]; then
      return 0
    fi
  done
  return 1
}

legacy_scan_entry() {
  local id=$1 cat=$2 name=$3 unit_pats=$4 pkg_list=$5 bin_paths=$6 cfg_paths=$7
  local found_units="" seen_units=" " found_pkgs="" found_bins="" found_cfgs="" found_notes="" port_scan_cfgs=""
  local dir pat f u pkg rel_b full_b rel_c full_c
  local unit_pat_arr=()
  read -r -a unit_pat_arr <<< "$unit_pats"

  local prev_nullglob
  prev_nullglob=$(shopt -p nullglob || true)
  shopt -s nullglob

  for pat in "${unit_pat_arr[@]}"; do
    [[ -n $pat && $pat != */* ]] || continue
    for dir in \
      "$(legacy_path "/etc/systemd/system")" \
      "$(legacy_path "/etc/systemd/system/multi-user.target.wants")" \
      "$(legacy_path "/lib/systemd/system")" \
      "$(legacy_path "/usr/lib/systemd/system")"; do
      for f in "${dir}"/${pat}; do
        [[ -e $f || -L $f ]] || continue
        u=$(basename "$f")
        [[ $u == *@.service ]] && continue
        legacy_is_managed_unit "$u" && continue
        if [[ $seen_units != *" ${u} "* ]]; then
          seen_units+="${u} "
          found_units+="${found_units:+ }${u}"
        fi
      done
    done
  done
  eval "$prev_nullglob"

  for pkg in $pkg_list; do
    if legacy_pkg_installed "$pkg"; then
      found_pkgs+="${found_pkgs:+ }${pkg}"
    fi
  done

  for rel_b in $bin_paths; do
    full_b=$(legacy_path "$rel_b")
    if [[ -e $full_b || -L $full_b ]]; then
      if legacy_path_allowed_for_deletion "$full_b" file 0 "$id"; then
        found_bins=$(legacy_pipe_append_unique "$found_bins" "$full_b")
      fi
    fi
  done

  for rel_c in $cfg_paths; do
    full_c=$(legacy_path "$rel_c")
    if [[ -e $full_c || -L $full_c ]]; then
      local ckind="file"
      [[ ! -L $full_c && -d $full_c ]] && ckind="dir"
      if legacy_path_allowed_for_deletion "$full_c" "$ckind" 0 "$id"; then
        found_cfgs=$(legacy_pipe_append_unique "$found_cfgs" "$full_c")
        port_scan_cfgs=$(legacy_pipe_append_unique "$port_scan_cfgs" "$full_c")
      fi
    fi
  done

  # 从发现的 systemd ExecStart 提取额外路径：仅本组件白名单路径纳入删除，未知或跨组件路径仅作信息提示
  local ufile exec_line exec_bin exec_cfg
  for u in $found_units; do
    ufile=$(legacy_unit_file_path "$u" || true)
    [[ -n $ufile && -r $ufile ]] || continue
    exec_line=$(sed -nE 's/^[[:space:]]*ExecStart[[:space:]]*=[[:space:]]*//p' "$ufile" | head -n1 || true)
    [[ -n $exec_line ]] || continue
    exec_bin=$(systemd_exec_first_token "$ufile" 2>/dev/null || true)
    if [[ $exec_bin == /* ]]; then
      local full_eb
      full_eb=$(legacy_path "$exec_bin")
      if [[ -e $full_eb || -L $full_eb ]]; then
        if legacy_path_allowed_for_deletion "$full_eb" file 0 "$id"; then
          found_bins=$(legacy_pipe_append_unique "$found_bins" "$full_eb")
        elif [[ $full_eb != "$(legacy_path "/usr/bin/env")" ]]; then
          found_notes=$(legacy_pipe_append_unique "$found_notes" "ExecStart二进制(未自动删除): ${full_eb}")
        fi
      fi
    fi
    exec_cfg=$(printf '%s\n' "$exec_line" | sed -nE 's/.*[[:space:]](-c|--config|-config)[[:space:]]+([^[:space:]]+).*/\2/p' | head -n1 || true)
    if [[ $exec_cfg == /* ]]; then
      local full_ec eckind="file"
      full_ec=$(legacy_path "$exec_cfg")
      if [[ -e $full_ec || -L $full_ec ]]; then
        [[ ! -L $full_ec && -d $full_ec ]] && eckind="dir"
        port_scan_cfgs=$(legacy_pipe_append_unique "$port_scan_cfgs" "$full_ec")
        if legacy_path_allowed_for_deletion "$full_ec" "$eckind" 0 "$id"; then
          if ! legacy_cfg_covered "$found_cfgs" "$full_ec"; then
            found_cfgs=$(legacy_pipe_append_unique "$found_cfgs" "$full_ec")
          fi
        elif ! legacy_cfg_covered "$found_cfgs" "$full_ec"; then
          found_notes=$(legacy_pipe_append_unique "$found_notes" "ExecStart配置(未自动删除): ${full_ec}")
        fi
      fi
    fi
  done

  if [[ -z $found_units && -z $found_pkgs && -z $found_bins && -z $found_cfgs ]]; then
    return 0
  fi

  local src="文件残留" state="残留文件" active_any=0 ports=""
  if [[ -n $found_pkgs && -n $found_units ]]; then
    src="apt+systemd"
  elif [[ -n $found_pkgs ]]; then
    src="apt"
  elif [[ -n $found_units ]]; then
    src="systemd"
  fi

  for u in $found_units; do
    if legacy_unit_active "$u"; then
      active_any=1
      break
    fi
  done
  if (( active_any == 1 )); then
    state="运行中"
  elif [[ -n $found_units || -n $found_pkgs ]]; then
    state="已停止"
  fi

  if (( active_any == 1 )); then
    ports=$(legacy_live_ports_for_unit "$found_units")
  fi
  if [[ -z $ports && -n $port_scan_cfgs ]]; then
    ports=$(legacy_extract_ports_from_config "$port_scan_cfgs")
  fi
  [[ -n $ports ]] || ports="-"

  legacy_add_item "$id" "$cat" "$name" "$src" "$found_units" "$found_pkgs" "$found_bins" "$found_cfgs" "$ports" "$state" "$found_notes"
}

scan_legacy_protocols() {
  LEGACY_IDS=()
  LEGACY_CATS=()
  LEGACY_NAMES=()
  LEGACY_SOURCES=()
  LEGACY_UNITS=()
  LEGACY_PKGS=()
  LEGACY_BINS=()
  LEGACY_CFGS=()
  LEGACY_NOTES=()
  LEGACY_PORTS=()
  LEGACY_STATES=()

  # 1. Shadowsocks
  legacy_scan_entry "ss-libev" "ss" "Shadowsocks-libev" \
    "shadowsocks-libev.service shadowsocks-libev-server@*.service ss-libev.service" \
    "shadowsocks-libev" \
    "/usr/local/bin/ss-server" \
    "/etc/shadowsocks-libev"

  legacy_scan_entry "ss-rust-3p" "ss" "第三方/旧版 shadowsocks-rust" \
    "shadowsocks-rust.service shadowsocks-rust@*.service ssserver.service ss-server.service" \
    "shadowsocks-rust" \
    "/usr/local/bin/ssserver /usr/bin/ssserver" \
    "/etc/shadowsocks-rust"

  # 检测早期非本脚本（或 glibc 版）ss-rust 二进制残留
  if ! proto_installed ss; then
    local leg_bin leg_bak leg_ufile="" leg_exec="" leg_exec_tok="" leg_tok_base="" leg_units="" leg_bins="" leg_cfgs="" leg_notes="" leg_port_cfgs="" leg_state="残留文件" leg_src="文件残留" leg_ports="-"
    leg_bin=$(legacy_path "/usr/local/bin/ss-rust")
    leg_bak=$(legacy_path "/usr/local/bin/ss-rust.glibc-bak")
    if [[ -e $leg_bin || -L $leg_bin ]]; then
      if legacy_path_allowed_for_deletion "$leg_bin" file 0 "ss-rust-legacy"; then
        leg_bins=$(legacy_pipe_append_unique "$leg_bins" "$leg_bin")
      fi
    fi
    if legacy_unit_exists "$SS_UNIT_NAME"; then
      leg_ufile=$(legacy_unit_file_path "$SS_UNIT_NAME" || true)
      if [[ -n $leg_ufile && -r $leg_ufile ]]; then
        leg_exec=$(sed -nE 's/^[[:space:]]*ExecStart[[:space:]]*=[[:space:]]*//p' "$leg_ufile" | head -n1 || true)
        leg_exec_tok=$(systemd_exec_first_token "$leg_ufile" 2>/dev/null || true)
        [[ -n $leg_exec_tok ]] && leg_tok_base=$(basename -- "$leg_exec_tok" 2>/dev/null || true)
      fi
      # 仅当首可执行文件为旧版 ss-rust（而非本脚本 ssserver / ssservice）时，才认定为旧版 ss-rust
      if ! ss_exec_token_is_managed "$leg_exec_tok"; then
        if [[ $leg_tok_base == "ss-rust" || -n $leg_bins ]]; then
          leg_units="$SS_UNIT_NAME"
          leg_src="systemd"
          if legacy_unit_active "$SS_UNIT_NAME"; then
            leg_state="运行中"
          else
            leg_state="已停止"
          fi
        fi
      fi
    fi
    if [[ -n $leg_units || -n $leg_bins ]]; then
      if [[ -e $leg_bak ]] && legacy_path_allowed_for_deletion "$leg_bak" file 0 "ss-rust-legacy"; then
        leg_bins=$(legacy_pipe_append_unique "$leg_bins" "$leg_bak")
      fi
      local leg_cfg_cand leg_exec_cfg=""
      if ! ss_exec_token_is_managed "$leg_exec_tok"; then
        if [[ -n $leg_exec ]]; then
          leg_exec_cfg=$(printf '%s\n' "$leg_exec" | sed -nE 's/.*[[:space:]](-c|--config|-config)[[:space:]]+([^[:space:]]+).*/\2/p' | head -n1 || true)
          if [[ $leg_exec_cfg == /* ]]; then
            leg_cfg_cand=$(legacy_path "$leg_exec_cfg")
            if [[ -e $leg_cfg_cand ]]; then
              leg_port_cfgs=$(legacy_pipe_append_unique "$leg_port_cfgs" "$leg_cfg_cand")
              if legacy_path_allowed_for_deletion "$leg_cfg_cand" file 1 "ss-rust-legacy"; then
                leg_cfgs=$(legacy_pipe_append_unique "$leg_cfgs" "$leg_cfg_cand")
              else
                leg_notes=$(legacy_pipe_append_unique "$leg_notes" "ExecStart配置(未自动删除): ${leg_cfg_cand}")
              fi
            fi
          fi
        fi
        leg_cfg_cand=$(legacy_path "/etc/ss-rust/config.json")
        if [[ -e $leg_cfg_cand ]] && legacy_path_allowed_for_deletion "$leg_cfg_cand" file 1 "ss-rust-legacy"; then
          leg_cfgs=$(legacy_pipe_append_unique "$leg_cfgs" "$leg_cfg_cand")
          leg_port_cfgs=$(legacy_pipe_append_unique "$leg_port_cfgs" "$leg_cfg_cand")
        fi
      fi
      leg_cfg_cand=$(legacy_path "/etc/ss-rust.json")
      if [[ -e $leg_cfg_cand ]] && legacy_path_allowed_for_deletion "$leg_cfg_cand" file 1 "ss-rust-legacy"; then
        leg_cfgs=$(legacy_pipe_append_unique "$leg_cfgs" "$leg_cfg_cand")
        leg_port_cfgs=$(legacy_pipe_append_unique "$leg_port_cfgs" "$leg_cfg_cand")
      fi
      if [[ $leg_state == "运行中" ]]; then
        leg_ports=$(legacy_live_ports_for_unit "$leg_units")
      fi
      if [[ -z $leg_ports || $leg_ports == "-" ]] && [[ -n $leg_port_cfgs ]]; then
        leg_ports=$(legacy_extract_ports_from_config "$leg_port_cfgs")
      fi
      [[ -n $leg_ports ]] || leg_ports="-"
      legacy_add_item "ss-rust-legacy" "ss" "旧版 ss-rust (非本脚本管理)" "$leg_src" "$leg_units" "" "$leg_bins" "$leg_cfgs" "$leg_ports" "$leg_state" "$leg_notes"
    fi
  fi

  legacy_scan_entry "ss-other" "ss" "Shadowsocks (Python/Go/SSR)" \
    "shadowsocks.service shadowsocks-go.service go-shadowsocks2.service shadowsocksr.service ssr.service" \
    "shadowsocks" \
    "/usr/local/bin/go-shadowsocks2 /usr/local/bin/shadowsocks-server" \
    "/etc/shadowsocks.json /etc/shadowsocks-go /etc/shadowsocksr"

  # 2. SOCKS5
  legacy_scan_entry "danted" "socks" "Dante SOCKS5 (danted)" \
    "danted.service" \
    "dante-server" \
    "" \
    "/etc/danted.conf"

  legacy_scan_entry "gost" "socks" "GOST 代理" \
    "gost.service gost@*.service" \
    "" \
    "/usr/local/bin/gost /usr/bin/gost" \
    "/etc/gost"

  legacy_scan_entry "microsocks" "socks" "MicroSocks" \
    "microsocks.service" \
    "microsocks" \
    "/usr/local/bin/microsocks" \
    ""

  legacy_scan_entry "3proxy" "socks" "3proxy" \
    "3proxy.service" \
    "3proxy" \
    "/usr/local/bin/3proxy" \
    "/etc/3proxy /etc/3proxy.cfg"

  # 3. Snell
  legacy_scan_entry "snell-3p" "snell" "第三方/旧版 Snell" \
    "snell.service snell-server.service snell@*.service snell-v*.service" \
    "" \
    "/usr/local/bin/snell-server /usr/bin/snell-server /usr/local/snell/snell-server" \
    "/etc/snell /etc/snell-server.conf /etc/snell.conf /usr/local/snell /root/snell /opt/snell"

  # 4. AnyTLS / sing-box
  legacy_scan_entry "anytls-3p" "anytls" "独立 AnyTLS (anytls-go/rs)" \
    "anytls.service anytls-server.service anytls-rs.service" \
    "" \
    "/usr/local/bin/anytls-server /usr/bin/anytls-server /usr/local/bin/anytls-rs /usr/local/anytls/anytls-server" \
    "/etc/anytls /usr/local/etc/anytls"

  legacy_scan_entry "singbox-3p" "anytls" "系统/第三方 sing-box" \
    "sing-box.service sing-box@*.service singbox.service" \
    "sing-box" \
    "/usr/local/bin/sing-box /usr/bin/sing-box" \
    "/etc/sing-box /usr/local/etc/sing-box"

  # 5. WireGuard (非 wg-ssrust 接口)
  local prev_nullglob dir f bname iface seen_wg=" " wg_ifaces=""
  prev_nullglob=$(shopt -p nullglob || true)
  shopt -s nullglob
  for f in "$(legacy_path "/etc/wireguard")"/*.conf; do
    [[ -e $f || -L $f ]] || continue
    bname=$(basename "$f")
    iface=${bname%.conf}
    [[ -n $iface && $iface != "$WG_IFACE" ]] || continue
    if [[ $seen_wg != *" ${iface} "* ]]; then
      seen_wg+="${iface} "
      wg_ifaces+="${iface}"$'\n'
    fi
  done
  for dir in \
    "$(legacy_path "/etc/systemd/system")" \
    "$(legacy_path "/etc/systemd/system/multi-user.target.wants")" \
    "$(legacy_path "/lib/systemd/system")" \
    "$(legacy_path "/usr/lib/systemd/system")"; do
    for f in "${dir}"/wg-quick@*.service; do
      [[ -e $f || -L $f ]] || continue
      bname=$(basename "$f")
      iface=${bname#wg-quick@}
      iface=${iface%.service}
      [[ -n $iface && $iface != "$WG_IFACE" ]] || continue
      if [[ $seen_wg != *" ${iface} "* ]]; then
        seen_wg+="${iface} "
        wg_ifaces+="${iface}"$'\n'
      fi
    done
  done
  eval "$prev_nullglob"

  if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] && command -v systemctl >/dev/null 2>&1; then
    while IFS= read -r bname; do
      [[ -n $bname ]] || continue
      iface=${bname#wg-quick@}
      iface=${iface%.service}
      [[ -n $iface && $iface != "$WG_IFACE" ]] || continue
      if [[ $seen_wg != *" ${iface} "* ]]; then
        seen_wg+="${iface} "
        wg_ifaces+="${iface}"$'\n'
      fi
    done < <(systemctl list-units --type=service --state=active --plain --no-legend 'wg-quick@*' 2>/dev/null | awk '{print $1}' || true)
  fi

  while IFS= read -r iface; do
    [[ -n $iface ]] || continue
    local wg_u="wg-quick@${iface}.service" wg_units="" wg_cfgs="" wg_src="文件残留" wg_state="残留文件" wg_ports="" wg_cfg_path
    wg_cfg_path=$(legacy_path "/etc/wireguard/${iface}.conf")
    if [[ -e $wg_cfg_path ]] && legacy_path_allowed_for_deletion "$wg_cfg_path" file 0 "wg-${iface}"; then
      wg_cfgs=$wg_cfg_path
    fi
    if legacy_unit_exists "$wg_u" || legacy_unit_active "$wg_u"; then
      wg_units=$wg_u
      wg_src="systemd"
      if legacy_unit_active "$wg_u"; then
        wg_state="运行中"
      else
        wg_state="已停止"
      fi
    fi
    if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] && command -v wg >/dev/null 2>&1; then
      wg_ports=$(wg show "$iface" listen-port 2>/dev/null | tr -d ' \r\n' || true)
    fi
    if [[ -z $wg_ports && -n $wg_cfgs ]]; then
      wg_ports=$(legacy_extract_ports_from_config "$wg_cfgs")
    fi
    if [[ -n $wg_ports ]]; then
      wg_ports="${wg_ports}/udp"
    else
      wg_ports="-"
    fi
    legacy_add_item "wg-${iface}" "wg" "其他 WireGuard (${iface})" "$wg_src" "$wg_units" "" "" "$wg_cfgs" "$wg_ports" "$wg_state"
  done <<< "$wg_ifaces"

  legacy_scan_entry "awg-3p" "wg" "AmneziaWG" \
    "awg-quick@*.service" \
    "" \
    "/usr/local/bin/amneziawg-go /usr/bin/awg" \
    "/etc/amnezia/amneziawg"

  # 6. 常见主流代理 / 面板
  legacy_scan_entry "xray" "other" "Xray" \
    "xray.service xray@*.service" \
    "" \
    "/usr/local/bin/xray /usr/bin/xray" \
    "/usr/local/etc/xray /etc/xray /usr/local/share/xray"

  legacy_scan_entry "v2ray" "other" "V2Ray" \
    "v2ray.service v2ray@*.service" \
    "v2ray" \
    "/usr/local/bin/v2ray /usr/bin/v2ray" \
    "/usr/local/etc/v2ray /etc/v2ray /usr/local/share/v2ray"

  legacy_scan_entry "hysteria" "other" "Hysteria / Hy2" \
    "hysteria-server.service hysteria-server@*.service hysteria.service hy2.service" \
    "" \
    "/usr/local/bin/hysteria /usr/bin/hysteria" \
    "/etc/hysteria"

  legacy_scan_entry "tuic" "other" "TUIC" \
    "tuic.service tuic-server.service" \
    "" \
    "/usr/local/bin/tuic-server /usr/local/bin/tuic" \
    "/etc/tuic"

  legacy_scan_entry "trojan" "other" "Trojan / Trojan-Go" \
    "trojan.service trojan-go.service trojan-gfw.service" \
    "trojan" \
    "/usr/local/bin/trojan /usr/local/bin/trojan-go" \
    "/etc/trojan /etc/trojan-go /usr/local/etc/trojan"

  legacy_scan_entry "x-ui" "other" "x-ui / 3x-ui 面板" \
    "x-ui.service 3x-ui.service" \
    "" \
    "/usr/bin/x-ui /usr/local/bin/x-ui" \
    "/usr/local/x-ui /etc/x-ui"

  legacy_scan_entry "mihomo" "other" "Mihomo / Clash" \
    "mihomo.service clash.service clash-meta.service" \
    "" \
    "/usr/local/bin/mihomo /usr/local/bin/clash /usr/local/bin/clash-meta" \
    "/etc/mihomo /etc/clash"
}

legacy_summary_badge() {
  local cnt=${#LEGACY_IDS[@]}
  if (( cnt == 0 )); then
    gn "未发现冲突"
    return 0
  fi
  local preview="" i
  for ((i = 0; i < cnt && i < 3; i++)); do
    preview+="${preview:+, }${LEGACY_IDS[$i]}"
  done
  (( cnt > 3 )) && preview+=", ..."
  printf '%s (%s，选 16 清理)' "$(yn "发现 ${cnt} 项")" "$preview"
}

print_legacy_inventory() {
  local cnt=${#LEGACY_IDS[@]} i
  if (( cnt == 0 )); then
    echo && info "未检测到其他版本或第三方代理协议，环境干净。" && echo
    return 0
  fi
  echo && echo -e "$(cn "检测到其他版本 / 第三方代理协议 (${cnt} 项)：")"
  echo "————————————————————————————————————————————————————————————————————————————"
  printf " %-4s %-16s %-8s %-26s %-10s %-12s %s\n" "No." "ID" "Cat" "Name" "State" "Ports" "Source"
  echo "————————————————————————————————————————————————————————————————————————————"
  for ((i = 0; i < cnt; i++)); do
    printf " %-4s %-16s %-8s %-26s %-10s %-12s %s\n" \
      "$((i + 1))" "${LEGACY_IDS[$i]}" "${LEGACY_CATS[$i]}" "${LEGACY_NAMES[$i]}" \
      "${LEGACY_STATES[$i]}" "${LEGACY_PORTS[$i]}" "${LEGACY_SOURCES[$i]}"
    [[ -n ${LEGACY_UNITS[$i]} ]] && echo "      systemd : ${LEGACY_UNITS[$i]}"
    [[ -n ${LEGACY_PKGS[$i]} ]] && echo "      apt包   : ${LEGACY_PKGS[$i]}"
    [[ -n ${LEGACY_BINS[$i]} ]] && echo "      二进制  : ${LEGACY_BINS[$i]//|/, }"
    [[ -n ${LEGACY_CFGS[$i]} ]] && echo "      配置路径: ${LEGACY_CFGS[$i]//|/, }"
    [[ -n ${LEGACY_NOTES[$i]:-} ]] && echo "      附注    : ${LEGACY_NOTES[$i]//|/, }"
  done
  echo "————————————————————————————————————————————————————————————————————————————" && echo
}

uninstall_legacy_index() {
  local idx=$1 u pkg path allow_legacy_ss=0 had_err=0 stop_err=0
  local comp_id=${LEGACY_IDS[$idx]}
  local units=${LEGACY_UNITS[$idx]}
  local pkgs=${LEGACY_PKGS[$idx]}
  local bins=${LEGACY_BINS[$idx]}
  local cfgs=${LEGACY_CFGS[$idx]}

  if [[ $comp_id == "ss-rust-legacy" ]] && ! proto_installed ss; then
    allow_legacy_ss=1
  fi

  for u in $units; do
    if legacy_is_managed_unit "$u"; then
      if ! { (( allow_legacy_ss == 1 )) && [[ $u == "$SS_UNIT_NAME" ]]; }; then
        continue
      fi
    fi
    if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]]; then
      local stop_rc=0 wait_i st_now load_st=""
      systemctl stop "$u" >/dev/null 2>&1 || stop_rc=$?
      if (( stop_rc != 0 )); then
        if ! load_st=$(systemctl show -p LoadState --value "$u" 2>/dev/null); then
          echo -e "${RED}无法确认 systemd 服务状态: ${u}${RESET}" >&2
          stop_err=1
          had_err=1
        elif [[ $load_st != "not-found" ]]; then
          echo -e "${RED}停止 systemd 服务失败 (systemctl stop 退出 ${stop_rc}，状态 ${load_st}): ${u}${RESET}" >&2
          stop_err=1
          had_err=1
        fi
      else
        for ((wait_i = 0; wait_i < 3; wait_i++)); do
          if legacy_unit_confirmed_stopped "$u"; then
            break
          fi
          st_now=$(legacy_unit_state "$u" || true)
          [[ $st_now == "deactivating" || $st_now == "activating" || $st_now == "reloading" ]] || break
          sleep 0.5
        done
        if ! legacy_unit_confirmed_stopped "$u"; then
          systemctl kill "$u" >/dev/null 2>&1 || true
          sleep 0.5
        fi
      fi
      if ! legacy_unit_confirmed_stopped "$u"; then
        st_now=$(legacy_unit_state "$u" || true)
        echo -e "${RED}未能确认 systemd 服务已停止 (当前状态: ${st_now:-unknown}): ${u}${RESET}" >&2
        stop_err=1
        had_err=1
      fi
      if (( stop_err == 0 )) && [[ $u =~ ^wg-quick@(.+)\.service$ ]]; then
        local wg_if=${BASH_REMATCH[1]}
        if [[ $wg_if != "$WG_IFACE" ]]; then
          wg-quick down "$wg_if" >/dev/null 2>&1 || true
          ip link del dev "$wg_if" >/dev/null 2>&1 || true
        fi
      fi
    fi
  done

  if (( stop_err != 0 )); then
    echo -e "${RED}组件 ${LEGACY_NAMES[$idx]} (${LEGACY_IDS[$idx]}) 有服务仍在运行，已中止删除单元/包/二进制与配置，请先手动停止相关进程.${RESET}" >&2
    return 1
  fi

  for u in $units; do
    if legacy_is_managed_unit "$u"; then
      if ! { (( allow_legacy_ss == 1 )) && [[ $u == "$SS_UNIT_NAME" ]]; }; then
        continue
      fi
    fi
    if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]]; then
      systemctl disable "$u" >/dev/null 2>&1 || true
      systemctl reset-failed "$u" >/dev/null 2>&1 || true
    fi
    local uf1 uf2
    uf1=$(legacy_path "/etc/systemd/system/${u}")
    uf2=$(legacy_path "/etc/systemd/system/multi-user.target.wants/${u}")
    legacy_safe_remove "$uf1" "$allow_legacy_ss" "$comp_id" || had_err=1
    legacy_safe_remove "$uf2" "$allow_legacy_ss" "$comp_id" || had_err=1
  done

  if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" && $EUID -eq 0 ]] && command -v apt-get >/dev/null 2>&1; then
    for pkg in $pkgs; do
      if ! DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq "$pkg" >/dev/null 2>&1; then
        echo -e "${RED}apt-get purge ${pkg} 失败.${RESET}" >&2
        had_err=1
      fi
    done
  fi

  for u in $units; do
    if legacy_is_managed_unit "$u"; then
      if ! { (( allow_legacy_ss == 1 )) && [[ $u == "$SS_UNIT_NAME" ]]; }; then
        continue
      fi
    fi
    local vendor_u1 vendor_u2
    vendor_u1=$(legacy_path "/lib/systemd/system/${u}")
    vendor_u2=$(legacy_path "/usr/lib/systemd/system/${u}")
    if [[ -e $vendor_u1 || -L $vendor_u1 || -e $vendor_u2 || -L $vendor_u2 ]]; then
      echo -e "${RED}残留发行版/vendor systemd 单元未能自动移除: ${u}${RESET}" >&2
      had_err=1
    fi
  done

  local IFS='|'
  for path in $bins; do
    [[ -n $path ]] || continue
    legacy_safe_remove "$path" "$allow_legacy_ss" "$comp_id" || had_err=1
  done
  for path in $cfgs; do
    [[ -n $path ]] || continue
    legacy_safe_remove "$path" "$allow_legacy_ss" "$comp_id" || had_err=1
  done
  unset IFS

  if (( allow_legacy_ss == 1 )); then
    legacy_safe_rmdir_if_empty "$(legacy_path "/etc/ss-rust")" 1 || true
  fi

  if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi

  if (( had_err == 0 )); then
    info "已卸载第三方/旧版组件: ${LEGACY_NAMES[$idx]} (${LEGACY_IDS[$idx]})"
    return 0
  fi
  echo -e "${RED}组件 ${LEGACY_NAMES[$idx]} (${LEGACY_IDS[$idx]}) 未完全卸载，请检查上方残留提示.${RESET}" >&2
  return 1
}

confirm_and_uninstall_legacy_indices() {
  local indices=("$@") idx confirm_ans="" had_fail=0
  (( ${#indices[@]} > 0 )) || return 0
  echo && hr
  echo -e "$(yn "以下第三方/旧版组件将被停止并彻底删除：")"
  for idx in "${indices[@]}"; do
    echo -e " - [$(gn "${LEGACY_IDS[$idx]}")] ${LEGACY_NAMES[$idx]} (状态: ${LEGACY_STATES[$idx]}, 端口: ${LEGACY_PORTS[$idx]})"
    [[ -n ${LEGACY_UNITS[$idx]} ]] && echo "     停止/移除 unit: ${LEGACY_UNITS[$idx]}"
    [[ -n ${LEGACY_PKGS[$idx]} ]] && echo "     apt purge 包  : ${LEGACY_PKGS[$idx]}"
    [[ -n ${LEGACY_BINS[$idx]} ]] && echo "     删除二进制    : ${LEGACY_BINS[$idx]//|/, }"
    [[ -n ${LEGACY_CFGS[$idx]} ]] && echo "     删除配置/目录 : ${LEGACY_CFGS[$idx]//|/, }"
    [[ -n ${LEGACY_NOTES[$idx]:-} ]] && echo "     附注(不删)    : ${LEGACY_NOTES[$idx]//|/, }"
  done
  hr
  read -r -e -p "确认彻底卸载以上 ${#indices[@]} 项？请输入 yes 确认 (默认取消)：" confirm_ans
  if [[ $confirm_ans == "yes" || $confirm_ans == "YES" ]]; then
    for idx in "${indices[@]}"; do
      uninstall_legacy_index "$idx" || had_fail=1
    done
    return "$had_fail"
  fi
  echo "已取消卸载。"
  return 0
}

menu_detect_legacy() {
  scan_legacy_protocols
  print_legacy_inventory
  local cnt=${#LEGACY_IDS[@]} sel token idx matched=() seen=" "
  (( cnt > 0 )) || return 0
  echo "输入要卸载的序号（支持多个，如 1 3）、输入 all 全部卸载，或直接回车取消："
  read -r -e -p "请选择 [1-${cnt} / all / 0=取消]：" sel
  sel=$(printf '%s' "$sel" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
  if [[ -z $sel || $sel == "0" ]]; then
    echo "已取消..."
    return 0
  fi
  if [[ $sel == "all" || $sel == "ALL" ]]; then
    for ((idx = 0; idx < cnt; idx++)); do
      matched+=("$idx")
    done
  else
    for token in $sel; do
      if ! [[ $token =~ ^[1-9][0-9]*$ ]] || (( token < 1 || token > cnt )); then
        echo -e "${RED}无效序号: ${token} (有效范围 1-${cnt}).${RESET}"
        return 0
      fi
      idx=$((token - 1))
      if [[ $seen != *" ${idx} "* ]]; then
        seen+="${idx} "
        matched+=("$idx")
      fi
    done
  fi
  confirm_and_uninstall_legacy_indices "${matched[@]}"
}

cli_clean_legacy() {
  local target="" yes_flag=0 arg
  for arg in "$@"; do
    case "$arg" in
      --yes|-y) yes_flag=1 ;;
      *)
        if [[ -z $target ]]; then
          target=$arg
        else
          die "参数过多: ${arg} (用法: ./ss-rust.sh clean-legacy [id|all] [--yes])"
        fi
        ;;
    esac
  done

  scan_legacy_protocols
  if (( ${#LEGACY_IDS[@]} == 0 )); then
    info "未检测到其他版本或第三方代理协议，无需清理。"
    return 0
  fi

  if [[ -z $target ]]; then
    if [[ -t 0 ]]; then
      menu_detect_legacy
      return $?
    fi
    print_legacy_inventory
    die "非交互模式请指定卸载目标并加上 --yes 确认 (例如: ./ss-rust.sh clean-legacy all --yes 或 ./ss-rust.sh clean-legacy <id> --yes)."
  fi

  local matched=() i
  if [[ $target == "all" ]]; then
    for ((i = 0; i < ${#LEGACY_IDS[@]}; i++)); do
      matched+=("$i")
    done
  else
    for ((i = 0; i < ${#LEGACY_IDS[@]}; i++)); do
      if [[ ${LEGACY_IDS[$i]} == "$target" ]]; then
        matched+=("$i")
      fi
    done
    (( ${#matched[@]} > 0 )) || die "未找到匹配的第三方/旧版组件 ID: ${target} (请先运行 ./ss-rust.sh detect 查看可用 ID)."
  fi

  if (( yes_flag == 1 )); then
    local had_fail=0
    for i in "${matched[@]}"; do
      uninstall_legacy_index "$i" || had_fail=1
    done
    return "$had_fail"
  fi

  if [[ -t 0 ]]; then
    confirm_and_uninstall_legacy_indices "${matched[@]}"
    return $?
  fi

  echo -e "${YELLOW}匹配到以下待卸载组件：${RESET}" >&2
  for i in "${matched[@]}"; do
    echo " - [${LEGACY_IDS[$i]}] ${LEGACY_NAMES[$i]} (状态: ${LEGACY_STATES[$i]}, 端口: ${LEGACY_PORTS[$i]})" >&2
  done
  die "非交互模式执行卸载必须显式传入 --yes 确认 (例如: ./ss-rust.sh clean-legacy ${target} --yes)."
}

check_legacy_conflict_for_proto() {
  local proto=$1 interactive=${2:-0} target_port=${3:-} i matched=() clean_ch="" had_fail=0 wait_i
  scan_legacy_protocols
  for ((i = 0; i < ${#LEGACY_IDS[@]}; i++)); do
    if [[ ${LEGACY_CATS[$i]} == "$proto" ]]; then
      matched+=("$i")
    fi
  done
  (( ${#matched[@]} > 0 )) || return 0

  echo && hr
  note "检测到 VPS 上存在同类第三方/旧版 $(proto_display_name "$proto") 组件："
  for i in "${matched[@]}"; do
    echo -e " - [$(yn "${LEGACY_IDS[$i]}")] ${LEGACY_NAMES[$i]} | 状态: ${LEGACY_STATES[$i]} | 端口: ${LEGACY_PORTS[$i]} | 来源: ${LEGACY_SOURCES[$i]}"
  done
  hr
  if (( interactive == 1 )); then
    read -r -e -p "是否先卸载上述冲突组件再继续安装？ [y/N]：" clean_ch
    if [[ ${clean_ch:-n} =~ ^[Yy]$ ]]; then
      confirm_and_uninstall_legacy_indices "${matched[@]}"
    fi
  elif [[ $AUTO_CLEAN_LEGACY == "1" ]]; then
    note "正在自动卸载上述冲突的第三方/旧版 $(proto_display_name "$proto") 组件，随后继续部署..."
    for i in "${matched[@]}"; do
      uninstall_legacy_index "$i" || had_fail=1
    done
    (( had_fail == 0 )) || die "自动卸载冲突的第三方/旧版 $(proto_display_name "$proto") 组件失败，请检查上方残留或进程提示后重试."
    if [[ -z $LEGACY_ROOT && $SKIP_SYSTEMD != "1" ]]; then
      if [[ -n $target_port ]] && valid_port "$target_port"; then
        for ((wait_i = 0; wait_i < 10; wait_i++)); do
          port_in_use_by_system "$target_port" || break
          sleep 0.3
        done
      else
        sleep 0.3
      fi
    fi
  else
    note "提示: 检测到同类第三方/旧版服务，如需清理可执行 ./ss-rust.sh detect 或 ./ss-rust.sh clean-legacy。"
  fi
}

start_menu() {
  while true; do
    scan_legacy_protocols
    echo -e "$(yn " Multi-Protocol 代理一键管理脚本") $(rn "[v${SH_VER}]")

==================状态==================
 Shadowsocks / SS2022 : [$(status_badge ss)]$(banner_detail ss)
 SOCKS5 (强制认证)    : [$(status_badge socks)]$(banner_detail socks)
 Snell                : [$(status_badge snell)]$(banner_detail snell)
 AnyTLS               : [$(status_badge anytls)]$(banner_detail anytls)
 WireGuard (双引擎)   : [$(status_badge wg)]$(banner_detail wg)
 第三方/旧版协议      : [$(legacy_summary_badge)]
========================================
 $(gn " 0.") 更新脚本
==================安装==================
 $(gn " 1.") 安装 Shadowsocks / SS2022
 $(gn " 2.") 安装 SOCKS5 (强制用户名密码认证)
 $(gn " 3.") 安装 Snell (默认 v6，可选 v5)
 $(gn " 4.") 安装 AnyTLS (sing-box 内核)
 $(gn " 5.") 安装 WireGuard (自动内核优先 + 静态回退)
 $(gn " 6.") 一键安装全部 5 协议
==================管理==================
 $(gn " 7.") 检查更新与升级组件内核
 $(gn " 8.") 卸载协议 (单个或全部)
 $(gn " 9.") 启动服务 (单个或全部)
 $(gn "10.") 停止服务 (单个或全部)
 $(gn "11.") 重启服务 (单个或全部)
 $(gn "12.") 修改配置 (按协议)
 $(gn "13.") 查看配置与客户端分享链接
 $(gn "14.") 查看运行状态与监听端口
 $(gn "15.") WireGuard 多设备 Peer 管理
 $(gn "16.") 检测与卸载其他版本/第三方协议
========================================
 $(gn "00.") 退出脚本
========================================" && echo
    read -r -e -p " 请输入数字 [0-16] (退出输入 00)：" num
    case "$num" in
      0) update_sh ;;
      1) wizard_install_ss ;;
      2) wizard_install_socks ;;
      3) wizard_install_snell ;;
      4) wizard_install_anytls ;;
      5) wizard_install_wg ;;
      6) wizard_install_all ;;
      7) menu_update ;;
      8) menu_uninstall ;;
      9) menu_svc start ;;
      10) menu_svc stop ;;
      11) menu_svc restart ;;
      12) config_menu ;;
      13) menu_view ;;
      14) view_status ;;
      15) wg_manage_menu ;;
      16) menu_detect_legacy ;;
      00) exit 0 ;;
      *) echo "请输入正确数字 [0-16] (退出输入 00)" ;;
    esac
    echo && echo -n " 按回车键返回主菜单..." && read -r
    clear 2>/dev/null || true
  done
}

# ==========================================================
# 帮助与非交互 CLI 入口
# ==========================================================
show_help() {
  cat <<EOF
ss-rust.sh v${SH_VER} - 多协议代理一键管理脚本 (SS/SS2022, SOCKS5, Snell, AnyTLS, WireGuard)

用法:
  ./ss-rust.sh                              交互式主菜单
  ./ss-rust.sh <port> [method] [password]   兼容旧版：非交互安装 Shadowsocks (默认 aes-256-gcm)
  ./ss-rust.sh ss [port] [method] [password]
                                            非交互安装 Shadowsocks / SS2022
  ./ss-rust.sh socks [port] [user] [pass]   非交互安装 SOCKS5 (强制 RFC 1929 认证；省略账密自动生成)
  ./ss-rust.sh snell [port] [psk] [version] 非交互安装 Snell (version: 6 或 5，默认 6)
  ./ss-rust.sh anytls [port] [pass] [sni]   非交互安装 AnyTLS (默认 10 年自签证书，SNI 默认 www.bing.com)
  ./ss-rust.sh wg [port] [peer_name] [mtu]  非交互安装 WireGuard (默认端口 51820/udp, peer1, MTU 1280)
  ./ss-rust.sh wg-add [peer_name]           新增 WireGuard Peer (省略名称自动编号 peer2/peer3...) 并打印配置
  ./ss-rust.sh wg-del <peer_name>           删除并吊销指定 WireGuard Peer (至少保留 1 个)
  ./ss-rust.sh wg-list                      列出所有 WireGuard Peers 及内网 IP / .conf 路径
  ./ss-rust.sh view [ss|socks|snell|anytls|wg|all] [peer_name]
                                            查看已安装配置与分享链接 (默认 all)
  ./ss-rust.sh status                       查看所有协议运行状态与监听端口
  ./ss-rust.sh detect                       扫描 VPS 上其他版本或第三方代理协议
  ./ss-rust.sh clean-legacy [id|all] [--yes]
                                            安全卸载检测到的第三方/旧版协议 (非交互须加 --yes)
  ./ss-rust.sh check-update                 检查脚本与已安装协议的上游最新版本
  ./ss-rust.sh update [ss|socks|snell|anytls|wg|self|all] [--force]
                                            安全更新组件或脚本自身 (失败自动回滚；默认 all)
  ./ss-rust.sh uninstall [ss|socks|snell|anytls|wg|all]
                                            卸载指定或全部协议 (默认 all)
  ./ss-rust.sh -h | --help | help           显示此帮助

Shadowsocks 支持加密 (6 种):
  aes-128-gcm, aes-256-gcm (默认), chacha20-ietf-poly1305,
  2022-blake3-aes-128-gcm, 2022-blake3-aes-256-gcm, 2022-blake3-chacha20-poly1305

沙箱与 WireGuard 环境变量:
  SS_RUST_CFGDIR, SS_RUST_BINDIR, SS_RUST_UNITDIR,
  SS_RUST_SKIP_SYSTEMD=1, SS_RUST_SKIP_FIREWALL=1,
  SS_RUST_PUBLIC_IPV4, SS_RUST_PUBLIC_IPV6,
  SS_RUST_WG_BACKEND (auto|kernel|userspace), SS_RUST_WG_SYSCONFDIR,
  SS_RUST_OFFLINE_FALLBACK=1, SS_RUST_UPSTREAM_TIMEOUT, SS_RUST_LEGACY_ROOT,
  SS_RUST_AUTO_CLEAN_LEGACY (1|0)
EOF
}

require_root_or_sandbox() {
  if [[ $EUID -eq 0 ]]; then
    return 0
  fi
  if [[ $SKIP_SYSTEMD == "1" && $SKIP_FIREWALL == "1" \
     && $CFGDIR != "/etc/ss-rust" && $BINDIR != "/usr/local/bin" && $UNITDIR != "/etc/systemd/system" ]]; then
    return 0
  fi
  die '请以 root 运行.'
}

if [[ $# -gt 0 ]]; then
  case "$1" in
    -h|--help|help)
      show_help
      exit 0
      ;;
  esac
fi

require_root_or_sandbox

if [[ $# -gt 0 ]]; then
  cmd=$1
  shift
  case "$cmd" in
    ss)
      check_legacy_conflict_for_proto ss 0 "${1:-}"
      ss_port=$(choose_cli_port ss "${1:-}")
      ss_cipher=${2:-aes-256-gcm}
      ss_pass=${3:-}
      install_ss_core "$ss_port" "$ss_cipher" "$ss_pass" true
      view_ss
      ;;
    socks)
      check_legacy_conflict_for_proto socks 0 "${1:-}"
      sk_port=$(choose_cli_port socks "${1:-}")
      install_socks_core "$sk_port" "${2:-}" "${3:-}"
      view_socks
      ;;
    snell)
      check_legacy_conflict_for_proto snell 0 "${1:-}"
      sn_port=$(choose_cli_port snell "${1:-}")
      install_snell_core "$sn_port" "${2:-}" "${3:-6}"
      view_snell
      ;;
    anytls)
      check_legacy_conflict_for_proto anytls 0 "${1:-}"
      an_port=$(choose_cli_port anytls "${1:-}")
      install_anytls_core "$an_port" "${2:-}" "${3:-www.bing.com}"
      view_anytls
      ;;
    wg)
      check_legacy_conflict_for_proto wg 0 "${1:-}"
      wg_cli_port=$(choose_cli_port wg "${1:-}")
      wg_cli_peer=${2:-}
      wg_cli_mtu=${3:-$WG_DEFAULT_MTU}
      install_wg_core "$wg_cli_port" "${wg_cli_peer:-peer1}" "$wg_cli_mtu"
      if [[ -n $wg_cli_peer ]] && wg_peer_exists "$wg_cli_peer"; then
        view_wg "$wg_cli_peer"
      else
        view_wg
      fi
      ;;
    wg-add)
      wg_add_peer_core "${1:-}"
      view_wg_peer "$WG_LAST_ADDED_PEER"
      ;;
    wg-del)
      wg_del_peer_core "${1:-}"
      ;;
    wg-list)
      wg_list_peers
      ;;
    view)
      view_all "${1:-all}" "${2:-}"
      ;;
    status)
      view_status
      ;;
    detect)
      scan_legacy_protocols
      print_legacy_inventory
      ;;
    clean-legacy)
      cli_clean_legacy "$@"
      ;;
    check-update)
      check_updates
      ;;
    update)
      upd_target="all"
      upd_target_set=0
      upd_force=0
      for arg in "$@"; do
        case "$arg" in
          --force|-f) upd_force=1 ;;
          ss|socks|snell|anytls|wg|self|all)
            (( upd_target_set == 0 )) || die "只能指定一个更新目标 (当前已指定: ${upd_target})."
            upd_target=$arg
            upd_target_set=1
            ;;
          *) die "未知更新参数: ${arg} (用法: ./ss-rust.sh update [ss|socks|snell|anytls|wg|self|all] [--force])" ;;
        esac
      done
      do_update_target "$upd_target" "$upd_force"
      ;;
    uninstall)
      case "${1:-all}" in
        ss|socks|snell|anytls|wg) uninstall_proto "$1" ;;
        all) uninstall_all ;;
        *) die "未知卸载目标: ${1} (可选: ss|socks|snell|anytls|wg|all)" ;;
      esac
      ;;
    *)
      if [[ $cmd =~ ^[0-9]+$ ]]; then
        check_legacy_conflict_for_proto ss 0 "$cmd"
        ss_port=$(choose_cli_port ss "$cmd")
        ss_cipher=${1:-aes-256-gcm}
        ss_pass=${2:-}
        install_ss_core "$ss_port" "$ss_cipher" "$ss_pass" true
        view_ss
      else
        echo -e "${RED}未知命令或参数: ${cmd}${RESET}" >&2
        show_help >&2
        exit 1
      fi
      ;;
  esac
else
  start_menu
fi
