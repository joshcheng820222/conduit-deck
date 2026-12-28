import Foundation

public enum DeploySnippetBuilder {
    public static func shellSingleQuote(_ value: String) -> String {
        "'\(value.replacingOccurrences(of: "'", with: "'\\''"))'"
    }

    public static func buildProxyURL(
        protocol proto: ProxyProtocol,
        host: String,
        port: Int?,
        username: String,
        password: String
    ) -> String? {
        let cleanHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanHost.isEmpty, let port, (1...65535).contains(port) else {
            return nil
        }
        let scheme = proto == .http ? "http" : "socks5h"
        let formattedHost = cleanHost.contains(":") && !cleanHost.hasPrefix("[") ? "[\(cleanHost)]" : cleanHost
        let cleanUser = username.trimmingCharacters(in: .whitespacesAndNewlines)
        var auth = ""
        if !cleanUser.isEmpty && !password.isEmpty {
            let u = encodeAuthComponent(cleanUser)
            let p = encodeAuthComponent(password)
            auth = "\(u):\(p)@"
        } else if !cleanUser.isEmpty {
            auth = "\(encodeAuthComponent(cleanUser))@"
        } else if !password.isEmpty {
            auth = ":\(encodeAuthComponent(password))@"
        }
        return "\(scheme)://\(auth)\(formattedHost):\(port)"
    }

    public static func buildNodeDeploySnippet(
        token: String,
        role: NodeRole,
        ipStack: IpStack = .ipv4,
        isPoIntranet: Bool = false,
        proxyProtocol: ProxyProtocol = .socks5,
        proxyHost: String = "",
        proxyPort: Int? = nil,
        proxyUsername: String = "",
        proxyPassword: String = "",
        disableTerminal: Bool = false,
        origin: String
    ) -> String {
        let cleanOrigin = origin.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let serviceName = role.serviceName
        let listenArgs: String = switch ipStack {
        case .ipv6: " --listen \"\" --listen6 \"::\""
        case .dual: " --listen \"0.0.0.0\" --listen6 \"::\""
        case .ipv4: ""
        }
        let termArg = disableTerminal ? " --disable-terminal" : ""
        let proxyURL = isPoIntranet
            ? buildProxyURL(
                protocol: proxyProtocol,
                host: proxyHost,
                port: proxyPort,
                username: proxyUsername,
                password: proxyPassword
            )
            : nil

        if let proxyURL {
            return [
                "export CONTROL_PROXY=\(shellSingleQuote(proxyURL))",
                "curl -fsSL --proxy \"$CONTROL_PROXY\" \"\(cleanOrigin)/install.sh\" | bash -s -- -u \"\(cleanOrigin)\" -t \"\(token)\" -s \"\(serviceName)\" --proxy \"$CONTROL_PROXY\"\(listenArgs)\(termArg)",
            ].joined(separator: "\n")
        }
        return "curl -fsSL \"\(cleanOrigin)/install.sh\" | bash -s -- -u \"\(cleanOrigin)\" -t \"\(token)\" -s \"\(serviceName)\"\(listenArgs)\(termArg)"
    }

    public static func buildNodeViewDeploySnippet(node: NodeView, origin: String) -> String {
        buildNodeDeploySnippet(
            token: node.token,
            role: node.role,
            ipStack: node.ipStack,
            isPoIntranet: node.isPoIntranet,
            proxyProtocol: node.proxyProtocol == .none ? .socks5 : node.proxyProtocol,
            proxyHost: node.proxyHost,
            proxyPort: node.proxyPort,
            proxyUsername: node.proxyUsername,
            proxyPassword: node.proxyPassword,
            disableTerminal: node.disableTerminal,
            origin: origin
        )
    }

    public static func buildNodeUninstallSnippet(role: NodeRole) -> String {
        let serviceName = role.serviceName
        return "systemctl disable --now \(serviceName) 2>/dev/null || true; rm -f /etc/systemd/system/\(serviceName).service; rm -rf /opt/\(serviceName); systemctl daemon-reload"
    }

    private static func encodeAuthComponent(_ value: String) -> String {
        var allowed = CharacterSet.urlUserAllowed
        allowed.remove(charactersIn: ":@/?#[]")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
