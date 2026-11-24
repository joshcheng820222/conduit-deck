use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use conduit_deck_shared::models::ProxyProtocolVersion;
use tokio::io::{AsyncRead, AsyncReadExt};

const V2_SIG: [u8; 12] = *b"\r\n\r\n\0\r\nQUIT\n";
const V1_MAX: usize = 107;
const V2_MAX_PAYLOAD: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Received {
    pub src: Option<SocketAddr>,
    pub dst: Option<SocketAddr>,
    pub leftover: Vec<u8>,
}

pub fn encode(version: ProxyProtocolVersion, src: SocketAddr, dst: SocketAddr) -> Vec<u8> {
    let (src, dst) = same_family(src, dst);
    match version {
        ProxyProtocolVersion::Off => Vec::new(),
        ProxyProtocolVersion::V1 => {
            let fam = if src.is_ipv4() { "TCP4" } else { "TCP6" };
            format!(
                "PROXY {} {} {} {} {}\r\n",
                fam,
                src.ip(),
                dst.ip(),
                src.port(),
                dst.port()
            )
            .into_bytes()
        }
        ProxyProtocolVersion::V2 => {
            let mut out = Vec::with_capacity(16 + 36);
            out.extend_from_slice(&V2_SIG);
            out.push(0x21);
            match (src.ip(), dst.ip()) {
                (IpAddr::V4(s), IpAddr::V4(d)) => {
                    out.push(0x11);
                    out.extend_from_slice(&12u16.to_be_bytes());
                    out.extend_from_slice(&s.octets());
                    out.extend_from_slice(&d.octets());
                }
                (s, d) => {
                    out.push(0x21);
                    out.extend_from_slice(&36u16.to_be_bytes());
                    out.extend_from_slice(&to_v6(s).octets());
                    out.extend_from_slice(&to_v6(d).octets());
                }
            }
            out.extend_from_slice(&src.port().to_be_bytes());
            out.extend_from_slice(&dst.port().to_be_bytes());
            out
        }
    }
}

fn to_v6(ip: IpAddr) -> Ipv6Addr {
    match ip {
        IpAddr::V4(v4) => v4.to_ipv6_mapped(),
        IpAddr::V6(v6) => v6,
    }
}

fn same_family(src: SocketAddr, dst: SocketAddr) -> (SocketAddr, SocketAddr) {
    if src.is_ipv4() == dst.is_ipv4() {
        return (src, dst);
    }
    (
        SocketAddr::new(IpAddr::V6(to_v6(src.ip())), src.port()),
        SocketAddr::new(IpAddr::V6(to_v6(dst.ip())), dst.port()),
    )
}

pub async fn read_header<R: AsyncRead + Unpin>(stream: &mut R) -> io::Result<Received> {
    let mut buf: Vec<u8> = Vec::with_capacity(256);
    let mut chunk = [0u8; 512];
    loop {
        if let Some((len, src, dst)) = try_parse(&buf)? {
            return Ok(Received {
                src,
                dst,
                leftover: buf[len..].to_vec(),
            });
        }
        if buf.len() >= 16 + V2_MAX_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "PROXY header exceeds max length",
            ));
        }
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF before PROXY header",
            ));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

type ParsedHeader = (usize, Option<SocketAddr>, Option<SocketAddr>);

fn try_parse(buf: &[u8]) -> io::Result<Option<ParsedHeader>> {
    if buf.is_empty() {
        return Ok(None);
    }
    if buf.starts_with(b"PROXY ") || b"PROXY ".starts_with(buf) {
        if buf.len() < 6 {
            return Ok(None);
        }
        let search_len = buf.len().min(V1_MAX);
        if let Some(pos) = buf[..search_len].windows(2).position(|w| w == b"\r\n") {
            let line = std::str::from_utf8(&buf[..pos])
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid UTF-8 in v1"))?;
            let (src, dst) = parse_v1(line)?;
            return Ok(Some((pos + 2, src, dst)));
        }
        if buf.len() >= V1_MAX {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "v1 PROXY line missing CRLF",
            ));
        }
        return Ok(None);
    }

    if buf.len() < 12 {
        if V2_SIG.starts_with(buf) {
            return Ok(None);
        }
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing PROXY header signature",
        ));
    }

    if &buf[..12] != V2_SIG {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid PROXY v2 signature",
        ));
    }

    if buf.len() < 16 {
        return Ok(None);
    }

    let ver_cmd = buf[12];
    if (ver_cmd >> 4) != 2 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported PROXY v2 version",
        ));
    }
    let cmd = ver_cmd & 0x0f;
    let fam = buf[13];
    let payload_len = u16::from_be_bytes([buf[14], buf[15]]) as usize;
    if payload_len > V2_MAX_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "PROXY v2 payload too large",
        ));
    }
    let total = 16 + payload_len;
    if buf.len() < total {
        return Ok(None);
    }
    let payload = &buf[16..total];
    match cmd {
        0 => Ok(Some((total, None, None))), // LOCAL
        1 => {
            let (src, dst) = parse_v2_addrs(fam, payload)?;
            Ok(Some((total, src, dst)))
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported PROXY v2 command",
        )),
    }
}

fn parse_v1(line: &str) -> io::Result<(Option<SocketAddr>, Option<SocketAddr>)> {
    let parts: Vec<&str> = line.split(' ').collect();
    if parts.len() < 2 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "malformed v1"));
    }
    match parts[1] {
        "UNKNOWN" => Ok((None, None)),
        "TCP4" | "TCP6" => {
            if parts.len() != 6 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "malformed v1 address tuple",
                ));
            }
            let src_ip: IpAddr = parts[2]
                .parse()
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid v1 src ip"))?;
            let dst_ip: IpAddr = parts[3]
                .parse()
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid v1 dst ip"))?;
            let src_port: u16 = parts[4]
                .parse()
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid v1 src port"))?;
            let dst_port: u16 = parts[5]
                .parse()
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid v1 dst port"))?;
            Ok((
                Some(SocketAddr::new(src_ip, src_port)),
                Some(SocketAddr::new(dst_ip, dst_port)),
            ))
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported v1 protocol",
        )),
    }
}

fn parse_v2_addrs(fam: u8, payload: &[u8]) -> io::Result<(Option<SocketAddr>, Option<SocketAddr>)> {
    match fam {
        0x11 => {
            if payload.len() < 12 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated v2 IPv4 payload",
                ));
            }
            let src_ip = Ipv4Addr::new(payload[0], payload[1], payload[2], payload[3]);
            let dst_ip = Ipv4Addr::new(payload[4], payload[5], payload[6], payload[7]);
            let src_port = u16::from_be_bytes([payload[8], payload[9]]);
            let dst_port = u16::from_be_bytes([payload[10], payload[11]]);
            Ok((
                Some(SocketAddr::new(IpAddr::V4(src_ip), src_port)),
                Some(SocketAddr::new(IpAddr::V4(dst_ip), dst_port)),
            ))
        }
        0x21 => {
            if payload.len() < 36 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated v2 IPv6 payload",
                ));
            }
            let src_bytes: [u8; 16] = payload[0..16].try_into().unwrap();
            let dst_bytes: [u8; 16] = payload[16..32].try_into().unwrap();
            let src_ip = Ipv6Addr::from(src_bytes);
            let dst_ip = Ipv6Addr::from(dst_bytes);
            let src_port = u16::from_be_bytes([payload[32], payload[33]]);
            let dst_port = u16::from_be_bytes([payload[34], payload[35]]);
            Ok((
                Some(SocketAddr::new(IpAddr::V6(src_ip), src_port)),
                Some(SocketAddr::new(IpAddr::V6(dst_ip), dst_port)),
            ))
        }
        0x00 => Ok((None, None)),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported PROXY v2 family",
        )),
    }
}

pub fn peer_trusted(peer: IpAddr, trusted: &[String]) -> bool {
    if trusted.is_empty() {
        return true;
    }
    let normalized_peer = match peer {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6)),
        v4 => v4,
    };
    trusted.iter().any(|entry| match_ip_or_cidr(normalized_peer, entry))
}

fn match_ip_or_cidr(peer: IpAddr, entry: &str) -> bool {
    let s = entry.trim();
    if let Some((ip_str, prefix_str)) = s.split_once('/') {
        let Ok(net_ip) = ip_str.parse::<IpAddr>() else {
            return false;
        };
        let Ok(prefix) = prefix_str.parse::<u8>() else {
            return false;
        };
        match (peer, net_ip) {
            (IpAddr::V4(p), IpAddr::V4(n)) if prefix <= 32 => {
                let mask = if prefix == 0 {
                    0u32
                } else {
                    !0u32 << (32 - prefix)
                };
                (u32::from(p) & mask) == (u32::from(n) & mask)
            }
            (IpAddr::V6(p), IpAddr::V6(n)) if prefix <= 128 => {
                let mask = if prefix == 0 {
                    0u128
                } else {
                    !0u128 << (128 - prefix)
                };
                (u128::from(p) & mask) == (u128::from(n) & mask)
            }
            _ => false,
        }
    } else {
        s.parse::<IpAddr>().is_ok_and(|ip| ip == peer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[tokio::test]
    async fn v2_roundtrip_preserves_client_and_leftover() {
        let src: SocketAddr = "198.51.100.7:54321".parse().unwrap();
        let dst: SocketAddr = "10.0.0.2:443".parse().unwrap();
        let mut wire = encode(ProxyProtocolVersion::V2, src, dst);
        wire.extend_from_slice(b"HELLO");

        let mut cursor = Cursor::new(wire);
        let parsed = read_header(&mut cursor).await.unwrap();
        assert_eq!(parsed.src, Some(src));
        assert_eq!(parsed.dst, Some(dst));
        assert_eq!(parsed.leftover, b"HELLO");
    }

    #[tokio::test]
    async fn v1_roundtrip_works() {
        let src: SocketAddr = "203.0.113.9:12345".parse().unwrap();
        let dst: SocketAddr = "10.0.0.5:80".parse().unwrap();
        let wire = encode(ProxyProtocolVersion::V1, src, dst);
        let mut cursor = Cursor::new(wire);
        let parsed = read_header(&mut cursor).await.unwrap();
        assert_eq!(parsed.src, Some(src));
        assert_eq!(parsed.dst, Some(dst));
        assert!(parsed.leftover.is_empty());
    }

    #[test]
    fn trusted_cidr_and_exact_match() {
        let list = vec!["10.20.0.0/16".into(), "192.168.1.5".into()];
        assert!(peer_trusted("10.20.5.9".parse().unwrap(), &list));
        assert!(peer_trusted("192.168.1.5".parse().unwrap(), &list));
        assert!(!peer_trusted("10.21.0.1".parse().unwrap(), &list));
        assert!(peer_trusted("1.2.3.4".parse().unwrap(), &[]));
    }
}
