use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use socket2::{Domain, Protocol as S2Protocol, Socket, Type};
use tokio::net::{TcpListener, TcpSocket, TcpStream, UdpSocket};
use tokio::sync::Mutex as AsyncMutex;

#[derive(Debug)]
pub enum OutboundError {
    Bind(std::io::Error),
    Connect(std::io::Error),
}

impl std::fmt::Display for OutboundError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Bind(e) => write!(f, "bind failed: {e}"),
            Self::Connect(e) => write!(f, "connect failed: {e}"),
        }
    }
}

impl std::error::Error for OutboundError {}

const MIN_PER_ADDR_BUDGET: Duration = Duration::from_secs(1);
const DNS_CACHE_TTL: Duration = Duration::from_secs(30);
const UDP_SOCKET_BUFFER_BYTES: usize = 4 * 1024 * 1024;

struct CachedDns {
    addrs: Vec<SocketAddr>,
    at: Instant,
}

fn dns_cache() -> &'static AsyncMutex<HashMap<String, CachedDns>> {
    static CACHE: OnceLock<AsyncMutex<HashMap<String, CachedDns>>> = OnceLock::new();
    CACHE.get_or_init(|| AsyncMutex::new(HashMap::new()))
}

pub async fn resolve_cached(target: &str) -> std::io::Result<Vec<SocketAddr>> {
    {
        let cache = dns_cache().lock().await;
        if let Some(c) = cache.get(target) {
            if c.at.elapsed() < DNS_CACHE_TTL {
                return Ok(c.addrs.clone());
            }
        }
    }
    match tokio::net::lookup_host(target).await {
        Ok(it) => {
            let addrs: Vec<SocketAddr> = it.collect();
            if !addrs.is_empty() {
                let mut cache = dns_cache().lock().await;
                if cache.len() >= 4096 {
                    cache.retain(|_, c| c.at.elapsed() < DNS_CACHE_TTL * 10);
                    if cache.len() >= 4096 {
                        cache.clear();
                    }
                }
                cache.insert(
                    target.to_string(),
                    CachedDns {
                        addrs: addrs.clone(),
                        at: Instant::now(),
                    },
                );
            }
            Ok(addrs)
        }
        Err(e) => {
            if let Some(c) = dns_cache().lock().await.get(target) {
                return Ok(c.addrs.clone());
            }
            Err(e)
        }
    }
}

fn per_addr_budget(remaining: Duration, remaining_addrs: usize) -> Duration {
    let count = remaining_addrs.max(1) as u32;
    (remaining / count).max(MIN_PER_ADDR_BUDGET).min(remaining)
}

fn order_addrs_for_bound(addrs: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut ordered = Vec::with_capacity(addrs.len());
    ordered.extend(addrs.iter().copied().filter(SocketAddr::is_ipv4));
    ordered.extend(addrs.iter().copied().filter(SocketAddr::is_ipv6));
    ordered
}

pub async fn tcp_connect_with_budget(
    target: &str,
    source_ipv4: Option<Ipv4Addr>,
    target_budget: Duration,
) -> Result<TcpStream, OutboundError> {
    let deadline = tokio::time::Instant::now() + target_budget;
    let addrs = match tokio::time::timeout_at(deadline, resolve_cached(target)).await {
        Ok(res) => res.map_err(OutboundError::Connect)?,
        Err(_) => {
            return Err(OutboundError::Connect(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("DNS resolution timed out for {target}"),
            )));
        }
    };
    if addrs.is_empty() {
        return Err(OutboundError::Connect(std::io::Error::new(
            std::io::ErrorKind::AddrNotAvailable,
            "could not resolve target",
        )));
    }

    let stream = match source_ipv4 {
        None => connect_first(&addrs, deadline).await?,
        Some(src) => tcp_connect_bound(&addrs, src, deadline).await?,
    };
    let _ = stream.set_nodelay(true);
    apply_keepalive(&stream);
    Ok(stream)
}

pub fn apply_keepalive(stream: &TcpStream) {
    #[cfg(unix)]
    {
        let ka = socket2::TcpKeepalive::new()
            .with_time(Duration::from_secs(60))
            .with_interval(Duration::from_secs(15))
            .with_retries(4);
        let _ = socket2::SockRef::from(stream).set_tcp_keepalive(&ka);
    }
}

async fn connect_addrs_with_budget<T, F, Fut>(
    addrs: &[SocketAddr],
    deadline: tokio::time::Instant,
    mut dial: F,
) -> Result<T, OutboundError>
where
    F: FnMut(SocketAddr) -> Fut,
    Fut: std::future::Future<Output = Result<T, OutboundError>>,
{
    let mut last_err: Option<OutboundError> = None;
    for (i, &addr) in addrs.iter().enumerate() {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(last_err.unwrap_or_else(|| {
                OutboundError::Connect(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "dial budget exhausted",
                ))
            }));
        }
        let addr_timeout = per_addr_budget(remaining, addrs.len() - i);
        match tokio::time::timeout(addr_timeout, dial(addr)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(e)) => last_err = Some(e),
            Err(_) => {
                last_err = Some(OutboundError::Connect(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("timed out connecting to {addr} after {addr_timeout:?}"),
                )));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| {
        OutboundError::Connect(std::io::Error::new(
            std::io::ErrorKind::AddrNotAvailable,
            "no address",
        ))
    }))
}

async fn connect_first(
    addrs: &[SocketAddr],
    deadline: tokio::time::Instant,
) -> Result<TcpStream, OutboundError> {
    connect_addrs_with_budget(addrs, deadline, |addr| async move {
        TcpStream::connect(addr)
            .await
            .map_err(OutboundError::Connect)
    })
    .await
}

async fn tcp_connect_bound(
    addrs: &[SocketAddr],
    src: Ipv4Addr,
    deadline: tokio::time::Instant,
) -> Result<TcpStream, OutboundError> {
    let ordered = order_addrs_for_bound(addrs);
    connect_addrs_with_budget(&ordered, deadline, |addr| async move {
        match addr {
            SocketAddr::V4(v4) if !v4.ip().is_loopback() => {
                let sock = TcpSocket::new_v4().map_err(OutboundError::Bind)?;
                sock.bind(SocketAddrV4::new(src, 0).into())
                    .map_err(OutboundError::Bind)?;
                sock.connect(SocketAddr::from(v4))
                    .await
                    .map_err(OutboundError::Connect)
            }
            _ => TcpStream::connect(addr)
                .await
                .map_err(OutboundError::Connect),
        }
    })
    .await
}

pub async fn udp_outbound_socket(
    target: SocketAddr,
    source_ipv4: Option<Ipv4Addr>,
) -> Result<UdpSocket, OutboundError> {
    let effective_source = source_ipv4.filter(|_| !target.ip().is_loopback());
    let (domain, bind_addr): (Domain, SocketAddr) = match (target, effective_source) {
        (SocketAddr::V6(_), _) => (
            Domain::IPV6,
            SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
        ),
        (SocketAddr::V4(_), Some(src)) => {
            (Domain::IPV4, SocketAddr::V4(SocketAddrV4::new(src, 0)))
        }
        (SocketAddr::V4(_), None) => (
            Domain::IPV4,
            SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        ),
    };
    let sock =
        Socket::new(domain, Type::DGRAM, Some(S2Protocol::UDP)).map_err(OutboundError::Bind)?;
    sock.set_nonblocking(true).map_err(OutboundError::Bind)?;
    let _ = sock.set_recv_buffer_size(UDP_SOCKET_BUFFER_BYTES);
    let _ = sock.set_send_buffer_size(UDP_SOCKET_BUFFER_BYTES);
    sock.bind(&bind_addr.into()).map_err(OutboundError::Bind)?;
    let std_sock: std::net::UdpSocket = sock.into();
    UdpSocket::from_std(std_sock).map_err(OutboundError::Bind)
}

pub fn bind_tcp_listener(ip: IpAddr, port: u16) -> Result<TcpListener, OutboundError> {
    let addr = SocketAddr::new(ip, port);
    let domain = match ip {
        IpAddr::V4(_) => Domain::IPV4,
        IpAddr::V6(_) => Domain::IPV6,
    };
    let sock =
        Socket::new(domain, Type::STREAM, Some(S2Protocol::TCP)).map_err(OutboundError::Bind)?;
    if ip.is_ipv6() {
        sock.set_only_v6(true).map_err(OutboundError::Bind)?;
    }
    sock.set_reuse_address(true).map_err(OutboundError::Bind)?;
    sock.set_nonblocking(true).map_err(OutboundError::Bind)?;
    sock.bind(&addr.into()).map_err(OutboundError::Bind)?;
    sock.listen(1024).map_err(OutboundError::Bind)?;
    let std_listener: std::net::TcpListener = sock.into();
    TcpListener::from_std(std_listener).map_err(OutboundError::Bind)
}

pub fn bind_udp_socket(ip: IpAddr, port: u16) -> Result<UdpSocket, OutboundError> {
    let addr = SocketAddr::new(ip, port);
    let domain = match ip {
        IpAddr::V4(_) => Domain::IPV4,
        IpAddr::V6(_) => Domain::IPV6,
    };
    let sock =
        Socket::new(domain, Type::DGRAM, Some(S2Protocol::UDP)).map_err(OutboundError::Bind)?;
    if ip.is_ipv6() {
        sock.set_only_v6(true).map_err(OutboundError::Bind)?;
    }
    sock.set_reuse_address(true).map_err(OutboundError::Bind)?;
    sock.set_nonblocking(true).map_err(OutboundError::Bind)?;
    let _ = sock.set_recv_buffer_size(UDP_SOCKET_BUFFER_BYTES);
    let _ = sock.set_send_buffer_size(UDP_SOCKET_BUFFER_BYTES);
    sock.bind(&addr.into()).map_err(OutboundError::Bind)?;
    let std_sock: std::net::UdpSocket = sock.into();
    UdpSocket::from_std(std_sock).map_err(OutboundError::Bind)
}

pub fn parse_listen_ip(s: &str) -> Option<IpAddr> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    t.parse::<IpAddr>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn skips_outbound_bind_for_loopback_target() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let _accept = tokio::spawn(async move {
            while let Ok((_sock, _)) = listener.accept().await {}
        });

        let fake_public = Some(Ipv4Addr::new(193, 227, 109, 112));
        let stream = tcp_connect_with_budget(&addr.to_string(), fake_public, Duration::from_secs(2))
            .await
            .expect("loopback dial must ignore non-loopback bind IP");
        drop(stream);

        let udp = udp_outbound_socket(addr, fake_public)
            .await
            .expect("loopback udp socket must ignore non-loopback bind IP");
        assert!(udp.local_addr().is_ok());
    }
}
