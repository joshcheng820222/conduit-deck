# ConduitDeck iOS / iPadOS App

基于 **SwiftUI**（iOS 17+，iPhone + iPad 通用）的 ConduitDeck 原生运维客户端，对接后端 `/api/v1/*` REST API，遵循主控制台的 **Precision Rack Console** 视觉体系（浅色拉丝银 / 深色黑曜石机柜 + 离子青信号强调色 + 等宽遥测数值）。

## 目录结构

```text
ios/
├── project.yml                  # XcodeGen 工程规格
├── ConduitDeck.xcodeproj        # 已生成的 Xcode 工程（可直接打开）
├── Packages/
│   └── ConduitDeckKit/          # 纯 Swift 核心层（模型、API Client、格式化、安装脚本生成 + XCTest）
└── ConduitDeckApp/              # SwiftUI 视图层（总览/实时流量、节点、规则、边缘/WAF、Looking Glass、Telegram、设置）
```

## 本地打开与签名运行

1. 确认已切换完整版 Xcode（本机当前已指向 `/Applications/Xcode.app/Contents/Developer`）：
   ```bash
   xcodebuild -version
   ```
2. 打开工程：
   ```bash
   open ios/ConduitDeck.xcodeproj
   ```
3. 在 Xcode 中选中 **ConduitDeck** Target → **Signing & Capabilities**：
   - 勾选 **Automatically manage signing**
   - 在 **Team** 中选择你的 Apple Developer 账号团队
   - 默认 Bundle ID 为 `com.joshcheng.conduitdeck`（如有冲突可改成你的专属 ID）
4. 选择任意 iPhone / iPad 模拟器或已连接的真机，点击 **Run (⌘R)** 即可运行。

## 重新生成工程与运行单测

修改 `project.yml` 或增删文件后，可在 `ios/` 目录执行：

```bash
xcodegen generate --spec project.yml
```

运行核心包单元测试：

```bash
swift test --package-path ios/Packages/ConduitDeckKit
```

## 功能范围

- **多面板登录 & Keychain + Face ID**：支持多个自建面板配置切换、连通性探测 (`/health`)、Keychain 持久化 JWT/可选密码、回到前台 Face ID / Touch ID 解锁。
- **总览与实时流量 (`Swift Charts`)**：实时 `↓/↑ Mbps` 遥测条、关键 KPI、滚动吞吐曲线、离线/安全告警、内核 Mesh 入站 ISP/跳间 RTT/拥塞链路/出口分类。
- **节点管理**：在线/离线置顶、角色筛选、CPU/MEM/流量配额条、网卡与监听异常详情、一键复制安装/卸载命令、远程升级、Token 轮换、TCP BBR/qdisc 调优、落地协议（SS / SOCKS5 / Snell / AnyTLS / WireGuard Peer）管理。
- **专线规则**：直连与 IX 专线规则增删改查、启停开关、多选批量操作、1/2/3 跳路径展示与一键链路诊断。
- **边缘反代与 WAF**：站点开关/增删改/DNS 同步、边缘节点配置、ACME 证书签发/上传 PEM/续期、WAF 事件查询与清空。
- **Looking Glass、IX 配对、Telegram 通知与设置**：并发路由探测并一键预填创建规则、Entry↔Exit 配对、Telegram 告警与日报配置、站点标题/ACME DNS 凭据/MCP Server Token/密码修改。

[![Powered by Alma](https://alma.now/badge.svg)](https://alma.now)
