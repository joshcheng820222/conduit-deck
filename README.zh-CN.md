# ConduitDeck

[English](README.md) | **简体中文**

**ConduitDeck** 是一套基于 **Rust** 与 **React 19** 构建的高吞吐、零冗余个人 L4 TCP/UDP 专线与多跳管道控制面板及 Linux 零拷贝转发守护进程。

专为个人基础设施与专线运维打造：剔除一切多租户计费、套餐与兑换码累赘，原生打通**单跳直连、双跳出口、前置 + IX 内网双跳、前置 + IX + 独立出口三跳**全链路编排。

---

## 核心特性

- **原生 1 / 2 / 3 跳灵活编排**
  - **单跳直连**：`通用 / 入口 (:listen_port) ──▶ 最终目标`
  - **通用 + 出口双跳**：`通用 / 入口 (:listen_port) ──▶ 出口 (:egress_port) ──▶ 最终目标`
  - **前置 + IX 双跳**：`前置入口 (:listen_port) ──▶ IX 出口 (private_ip:ix_port) ──▶ 最终目标`
  - **前置 + IX + 出口三跳**：`前置入口 (:listen_port) ──▶ IX 出口 (private_ip:ix_port) ──▶ 出口 (:egress_port) ──▶ 最终目标`
- **内核级转发性能与真实源 IP 透传**
  - Linux `splice(2)` 内核态零拷贝双向 TCP 转发，搭配带空闲回收与源并发保护的会话级 UDP 路由。
  - 支持主备（`first`）、故障转移（`failover`）、轮询（`round_robin`）及连续 3 次失败自动熔断恢复（30 秒冷却）。
  - 跳间原生支持 **PROXY Protocol v1/v2** 自动封装与授信源 IP 校验，无需手动拆配两条规则即可将真实客户端 IP 透传至最终落地服务。
- **多网卡源 IP 级精细绑定与 Looking Glass 选路测试**
  - 节点实时自动上报宿主机多网卡 IPv4 地址，每条规则可独立指定入口、IX 出口与独立出口的出站源 IP（适配多线 BGP / IX 策略路由宿主机）。
  - **建规则前并发选路（Looking Glass）**：一键从多台在线节点及各网卡源 IP 并发发起 TCP 握手 RTT / UDP DF Path MTU 探测，按延迟排序并支持**以此建规则**一键带入节点与出站网卡 IP。
- **高效专线规则批量编排**
  - 支持按节点、规则状态（启用/暂停/异常）、拓扑模式、业务分组与关键字多维过滤，实时展示每条规则下发同步状态（`已生效` / `同步中` / `端口冲突` / `节点离线`）。
  - 支持勾选批量启停、批量换组/改负载策略、**批量节点容灾割接**、**目标地址批量查找替换/追加主备**、**批量多跳诊断**，以及兼容多行文本语法（支持 `:0` 自动避撞分配空闲端口）与 JSON 的批量导入/导出。
- **全链路可观测性与逐跳诊断**
  - **实时流量画布与节点探针卡片**：四列动态 SVG 流速拓扑 + 近 10 分钟 5 秒粒度吞吐趋势图；节点管理支持 `[运维列表 | 探针卡片]` 双视图切换，直观呈现每节点实时 `↓/↑ Mbps`、CPU/MEM 细进度条与安全健康度。
  - **一键逐跳诊断（`?`）**：按规则实际跳数并发探测 `Inbound`、`Outbound (hop=1)` 与 `Outbound (hop=2)` 连通性及毫秒级延迟。
  - **Linux `/proc` 出口安全健康度**：零外部依赖实时采样 `SYN_RECV` 半连接堆积、`SyncookiesSent`、网卡带宽突增、TCP/UDP 异常包与 SSH 暴力扫段日志，在节点管理与专线规则双端直观展示绿/橙/红健康灯。
- **免值守节点运维与安全隔离**
  - 按节点角色自动隔离 `systemd` 服务名（`conduit-deck-entry` / `conduit-deck-exit` / `conduit-deck-relay` / `conduit-deck-egress`），单机混跑多角色互不冲突。
  - 原生支持无公网内网机通过 `socks5h://` / `http://` 控制面代理连接面板（仅控制面走代理，数据面专线零损耗）。
  - 内置 **WebSocket 反向 PTY 网页终端** 与基于 `systemd-run` 独立作用域的**一键远程升级**，同时支持 `--disable-terminal`（`DISABLE_TERMINAL=true`）节点级命令执行硬隔离。
- **内置 MCP 服务与 Telegram 告警**
  - 内置 Streamable HTTP **MCP（Model Context Protocol）** 接口（默认 `/mcp`），支持 Bearer 鉴权、分组过滤与只读保护，方便 AI Agent 直接纳管运维。
  - 支持节点离线/恢复、监听端口冲突异常、定时流量日报与单日流量突增 Telegram 通知。

---

## 快速部署（Docker Compose）

### 1. 启动控制面板

```bash
git clone https://github.com/joshcheng820222/conduit-deck.git
cd conduit-deck
cp .env.example .env
# 编辑 .env 修改 ADMIN_PASSWORD 初始管理密码
docker compose up -d --build
```

多阶段 `Dockerfile` 会自动完成前端构建、`conduit-deck-panel` 编译以及 `conduit-deck-node`（`linux-amd64`）节点二进制打包，默认监听 `127.0.0.1:18900`。外层使用 Nginx / OpenResty / Caddy 配置 HTTPS 反代并开启 WebSocket `Upgrade` 即可。

### 2. 接入转发节点

1. 登录面板，进入 **节点管理** → **添加节点**。
2. 选择节点角色（**前置入口** / **IX 出口** / **通用节点** / **出口**）及协议栈（**纯 IPv4** / **纯 IPv6** / **双栈**）。
3. 复制生成的一键安装命令，在目标 `linux-amd64` 服务器上以 `root` 执行即可自动注册 `systemd` 服务并上线。

---

## 本地开发与验证

```bash
# 运行 Rust 全工作区单元测试
cargo test --workspace

# 前端类型检查与生产构建
cd frontend
npm ci
npm run build
```

---

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源发布。

---

<p align="center">
  <sub>Agentic Coding by Gemini 4 Orchestra | Designed by Josh Cheng</sub>
</p>
