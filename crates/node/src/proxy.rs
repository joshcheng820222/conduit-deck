use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use conduit_deck_shared::base64::encode as base64_encode;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const PROXY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyScheme {
    Socks5,
    Http,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyConfig {
    pub scheme: ProxyScheme,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
}

impl ProxyConfig {
    pub fn redacted_display(&self) -> String {
        let scheme = match self.scheme {
            ProxyScheme::Socks5 => "socks5h",
            ProxyScheme::Http => "http",
        };
        let host = format_host_port(&self.host, self.port);
        match (&self.username, &self.password) {
            (Some(u), Some(_)) if !u.is_empty() => format!("{scheme}://{u}:***@{host}"),
            (Some(u), _) if !u.is_empty() => format!("{scheme}://{u}@{host}"),
            _ => format!("{scheme}://{host}"),
        }
    }

    pub fn reqwest_url(&self) -> String {
        let scheme = match self.scheme {
            ProxyScheme::Socks5 => "socks5h",
            ProxyScheme::Http => "http",
        };
        let host = format_host_port(&self.host, self.port);
        match (&self.username, &self.password) {
            (Some(u), Some(p)) => {
                format!(
                    "{scheme}://{}:{}@{host}",
                    percent_encode(u),
                    percent_encode(p)
                )
            }
            (Some(u), None) => format!("{scheme}://{}@{host}", percent_encode(u)),
            _ => format!("{scheme}://{host}"),
        }
    }
}

pub fn parse_proxy_url(raw: &str) -> Result<ProxyConfig, String> {
    let trimmed = raw.trim();
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("socks5h://") {
        (ProxyScheme::Socks5, r)
    } else if let Some(r) = trimmed.strip_prefix("socks5://") {
        (ProxyScheme::Socks5, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (ProxyScheme::Http, r)
    } else {
        return Err(
            "unsupported proxy scheme (expected socks5://, socks5h://, or http://)".to_string(),
        );
    };

    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err("missing proxy host".to_string());
    }

    let (creds_part, host_port_part) = match authority.rsplit_once('@') {
        Some((creds, hp)) => (Some(creds), hp),
        None => (None, authority),
    };

    let (username, password) = match creds_part {
        Some(creds) if !creds.is_empty() => match creds.split_once(':') {
            Some((u, p)) => (
                Some(percent_decode(u)?),
                Some(percent_decode(p)?),
            ),
            None => (Some(percent_decode(creds)?), None),
        },
        _ => (None, None),
    };

    let (host, port) = parse_host_port(host_port_part, default_port(scheme))?;
    if host.is_empty() || host.chars().any(char::is_whitespace) {
        return Err("invalid proxy host".to_string());
    }

    Ok(ProxyConfig {
        scheme,
        host,
        port,
        username,
        password,
    })
}

fn default_port(scheme: ProxyScheme) -> u16 {
    match scheme {
        ProxyScheme::Socks5 => 1080,
        ProxyScheme::Http => 8080,
    }
}

fn parse_host_port(input: &str, fallback_port: u16) -> Result<(String, u16), String> {
    if let Some(after_open) = input.strip_prefix('[') {
        let Some((ipv6, remainder)) = after_open.split_once(']') else {
            return Err("invalid IPv6 proxy host".to_string());
        };
        if remainder.is_empty() {
            return Ok((ipv6.to_string(), fallback_port));
        }
        let port_str = remainder
            .strip_prefix(':')
            .ok_or_else(|| "invalid proxy port syntax".to_string())?;
        let port = parse_valid_port(port_str)?;
        return Ok((ipv6.to_string(), port));
    }

    match input.rsplit_once(':') {
        Some((h, port_str)) if !h.contains(':') => {
            let port = parse_valid_port(port_str)?;
            Ok((h.to_string(), port))
        }
        _ => Ok((input.to_string(), fallback_port)),
    }
}

fn parse_valid_port(s: &str) -> Result<u16, String> {
    let port: u16 = s
        .parse()
        .map_err(|_| format!("invalid proxy port: '{s}'"))?;
    if port == 0 {
        return Err("proxy port must be >= 1".to_string());
    }
    Ok(port)
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

pub async fn connect_tcp_via_proxy(
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, String> {
    tokio::time::timeout(PROXY_HANDSHAKE_TIMEOUT, async move {
        let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port))
            .await
            .map_err(|e| format!("connect proxy {}: {e}", proxy.redacted_display()))?;
        let _ = stream.set_nodelay(true);

        match proxy.scheme {
            ProxyScheme::Socks5 => {
                handshake_socks5(&mut stream, proxy, target_host, target_port).await?;
            }
            ProxyScheme::Http => {
                handshake_http_connect(&mut stream, proxy, target_host, target_port).await?;
            }
        }
        Ok(stream)
    })
    .await
    .map_err(|_| format!("proxy handshake to {} timed out", proxy.redacted_display()))?
}

async fn handshake_socks5(
    stream: &mut TcpStream,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<(), String> {
    let has_auth = proxy
        .username
        .as_deref()
        .is_some_and(|u| !u.is_empty())
        || proxy
            .password
            .as_deref()
            .is_some_and(|p| !p.is_empty());

    let greeting: &[u8] = if has_auth {
        &[0x05, 0x02, 0x00, 0x02]
    } else {
        &[0x05, 0x01, 0x00]
    };
    stream
        .write_all(greeting)
        .await
        .map_err(|e| format!("socks5 greeting write: {e}"))?;

    let mut method_resp = [0u8; 2];
    stream
        .read_exact(&mut method_resp)
        .await
        .map_err(|e| format!("socks5 greeting read: {e}"))?;
    if method_resp[0] != 0x05 {
        return Err(format!("socks5 invalid version: {}", method_resp[0]));
    }

    match method_resp[1] {
        0x00 => {}
        0x02 => {
            if !has_auth {
                return Err("socks5 proxy requires username/password".to_string());
            }
            let u = proxy.username.as_deref().unwrap_or("");
            let p = proxy.password.as_deref().unwrap_or("");
            if u.len() > 255 || p.len() > 255 {
                return Err("socks5 credentials exceed 255 bytes".to_string());
            }
            let mut auth_req = Vec::with_capacity(3 + u.len() + p.len());
            auth_req.push(0x01);
            auth_req.push(u.len() as u8);
            auth_req.extend_from_slice(u.as_bytes());
            auth_req.push(p.len() as u8);
            auth_req.extend_from_slice(p.as_bytes());
            stream
                .write_all(&auth_req)
                .await
                .map_err(|e| format!("socks5 auth write: {e}"))?;

            let mut auth_resp = [0u8; 2];
            stream
                .read_exact(&mut auth_resp)
                .await
                .map_err(|e| format!("socks5 auth read: {e}"))?;
            if auth_resp[0] != 0x01 || auth_resp[1] != 0x00 {
                return Err("socks5 username/password authentication rejected".to_string());
            }
        }
        other => {
            return Err(format!("socks5 unsupported/rejected auth method: 0x{other:02x}"));
        }
    }

    let clean_host = target_host.trim_matches(|c| c == '[' || c == ']');
    let mut req = Vec::with_capacity(64);
    req.extend_from_slice(&[0x05, 0x01, 0x00]);
    if let Ok(v4) = clean_host.parse::<Ipv4Addr>() {
        req.push(0x01);
        req.extend_from_slice(&v4.octets());
    } else if let Ok(v6) = clean_host.parse::<Ipv6Addr>() {
        req.push(0x04);
        req.extend_from_slice(&v6.octets());
    } else {
        let host_bytes = clean_host.as_bytes();
        if host_bytes.is_empty() || host_bytes.len() > 255 {
            return Err("socks5 invalid target domain length".to_string());
        }
        req.push(0x03);
        req.push(host_bytes.len() as u8);
        req.extend_from_slice(host_bytes);
    }
    req.extend_from_slice(&target_port.to_be_bytes());
    stream
        .write_all(&req)
        .await
        .map_err(|e| format!("socks5 connect write: {e}"))?;

    let mut reply = [0u8; 4];
    stream
        .read_exact(&mut reply)
        .await
        .map_err(|e| format!("socks5 connect read: {e}"))?;
    if reply[0] != 0x05 {
        return Err(format!("socks5 invalid reply version: {}", reply[0]));
    }
    if reply[1] != 0x00 {
        return Err(format!("socks5 connect rejected (code=0x{:02x})", reply[1]));
    }

    // Drain BND.ADDR + BND.PORT cleanly without touching subsequent tunnel bytes
    match reply[3] {
        0x01 => {
            let mut rest = [0u8; 6];
            stream
                .read_exact(&mut rest)
                .await
                .map_err(|e| format!("socks5 ipv4 bind read: {e}"))?;
        }
        0x04 => {
            let mut rest = [0u8; 18];
            stream
                .read_exact(&mut rest)
                .await
                .map_err(|e| format!("socks5 ipv6 bind read: {e}"))?;
        }
        0x03 => {
            let mut len_buf = [0u8; 1];
            stream
                .read_exact(&mut len_buf)
                .await
                .map_err(|e| format!("socks5 domain len read: {e}"))?;
            let mut rest = vec![0u8; len_buf[0] as usize + 2];
            stream
                .read_exact(&mut rest)
                .await
                .map_err(|e| format!("socks5 domain bind read: {e}"))?;
        }
        other => {
            return Err(format!("socks5 invalid reply address type: 0x{other:02x}"));
        }
    }

    Ok(())
}

async fn handshake_http_connect(
    stream: &mut TcpStream,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<(), String> {
    let authority = format_host_port(target_host, target_port);
    let mut req = format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Connection: Keep-Alive\r\n"
    );
    if proxy.username.is_some() || proxy.password.is_some() {
        let user = proxy.username.as_deref().unwrap_or("");
        let pass = proxy.password.as_deref().unwrap_or("");
        let token = base64_encode(format!("{user}:{pass}").as_bytes());
        req.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("http CONNECT write: {e}"))?;

    // Read single bytes up to \r\n\r\n so we never over-read TLS ClientHello/ServerHello
    let mut buf = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    loop {
        stream
            .read_exact(&mut byte)
            .await
            .map_err(|e| format!("http CONNECT read: {e}"))?;
        buf.push(byte[0]);
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
        if buf.len() >= 8192 {
            return Err("http CONNECT response headers too large".to_string());
        }
    }

    let header_str = String::from_utf8_lossy(&buf);
    let status_line = header_str.lines().next().unwrap_or("");
    let code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    if !(200..300).contains(&code) {
        return Err(format!("http CONNECT rejected: '{status_line}'"));
    }
    Ok(())
}

fn percent_decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("incomplete percent escape in proxy credential".to_string());
            }
            let hex_str = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| "invalid percent escape".to_string())?;
            let val = u8::from_str_radix(hex_str, 16)
                .map_err(|_| "invalid hex escape in proxy credential".to_string())?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "non-UTF8 proxy credential".to_string())
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn parses_redacts_and_normalizes_proxy_urls() {
        let p = parse_proxy_url("socks5://qiaoshu:Kj8mW2x%409v@43.135.88.125:1080").unwrap();
        assert_eq!(p.scheme, ProxyScheme::Socks5);
        assert_eq!(p.host, "43.135.88.125");
        assert_eq!(p.port, 1080);
        assert_eq!(p.username.as_deref(), Some("qiaoshu"));
        assert_eq!(p.password.as_deref(), Some("Kj8mW2x@9v"));
        assert_eq!(
            p.redacted_display(),
            "socks5h://qiaoshu:***@43.135.88.125:1080"
        );
        assert!(!p.redacted_display().contains("Kj8mW2x"));
        assert_eq!(
            p.reqwest_url(),
            "socks5h://qiaoshu:Kj8mW2x%409v@43.135.88.125:1080"
        );

        let no_auth = parse_proxy_url("http://127.0.0.1:8080").unwrap();
        assert_eq!(no_auth.scheme, ProxyScheme::Http);
        assert_eq!(no_auth.redacted_display(), "http://127.0.0.1:8080");

        assert!(parse_proxy_url("ss://aes-256-gcm@1.2.3.4:8388").is_err());
        assert!(parse_proxy_url("socks5://").is_err());
    }

    #[tokio::test]
    async fn socks5_user_pass_handshake_tunnels_bytes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut g = [0u8; 4];
            sock.read_exact(&mut g).await.unwrap();
            assert_eq!(g, [0x05, 0x02, 0x00, 0x02]);
            sock.write_all(&[0x05, 0x02]).await.unwrap();

            let mut hdr = [0u8; 2];
            sock.read_exact(&mut hdr).await.unwrap();
            let mut user = vec![0u8; hdr[1] as usize];
            sock.read_exact(&mut user).await.unwrap();
            let mut plen = [0u8; 1];
            sock.read_exact(&mut plen).await.unwrap();
            let mut pass = vec![0u8; plen[0] as usize];
            sock.read_exact(&mut pass).await.unwrap();
            assert_eq!(user, b"alice");
            assert_eq!(pass, b"secret");
            sock.write_all(&[0x01, 0x00]).await.unwrap();

            let mut conn_hdr = [0u8; 4];
            sock.read_exact(&mut conn_hdr).await.unwrap();
            assert_eq!(&conn_hdr[..3], &[0x05, 0x01, 0x00]);
            assert_eq!(conn_hdr[3], 0x03);
            let mut dlen = [0u8; 1];
            sock.read_exact(&mut dlen).await.unwrap();
            let mut dname = vec![0u8; dlen[0] as usize + 2];
            sock.read_exact(&mut dname).await.unwrap();
            assert!(dname.starts_with(b"conduit.example.com"));

            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();

            let mut ping = [0u8; 4];
            sock.read_exact(&mut ping).await.unwrap();
            assert_eq!(&ping, b"PING");
            sock.write_all(b"PONG").await.unwrap();
        });

        let cfg = parse_proxy_url(&format!("socks5://alice:secret@{proxy_addr}")).unwrap();
        let mut tunnel = connect_tcp_via_proxy(&cfg, "conduit.example.com", 443)
            .await
            .unwrap();
        tunnel.write_all(b"PING").await.unwrap();
        let mut pong = [0u8; 4];
        tunnel.read_exact(&mut pong).await.unwrap();
        assert_eq!(&pong, b"PONG");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn http_connect_handshake_sends_basic_auth_and_tunnels_bytes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            loop {
                sock.read_exact(&mut b).await.unwrap();
                buf.push(b[0]);
                if buf.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            let text = String::from_utf8(buf).unwrap();
            assert!(text.starts_with("CONNECT conduit.example.com:443 HTTP/1.1\r\n"));
            assert!(text.contains("Proxy-Authorization: Basic YWxpY2U6c2VjcmV0\r\n"));
            sock.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .unwrap();

            let mut msg = [0u8; 5];
            sock.read_exact(&mut msg).await.unwrap();
            assert_eq!(&msg, b"HELLO");
            sock.write_all(b"WORLD").await.unwrap();
        });

        let cfg = parse_proxy_url(&format!("http://alice:secret@{proxy_addr}")).unwrap();
        let mut tunnel = connect_tcp_via_proxy(&cfg, "conduit.example.com", 443)
            .await
            .unwrap();
        tunnel.write_all(b"HELLO").await.unwrap();
        let mut reply = [0u8; 5];
        tunnel.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"WORLD");
        server.await.unwrap();
    }
}
