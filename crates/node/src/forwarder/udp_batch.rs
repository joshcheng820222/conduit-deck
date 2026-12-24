use std::net::SocketAddr;
use tokio::net::UdpSocket;

pub const UDP_MAX_DATAGRAM: usize = 65535;
pub const INBOUND_BATCH_SIZE: usize = 32;
pub const REPLY_BATCH_SIZE: usize = 16;

/// Reusable batch buffer for high-PPS inbound UDP listeners (`recvmmsg` on Linux,
/// `recv_from` + `try_recv_from` burst drain on portable platforms).
pub struct UdpInboundBatch {
    buffers: Vec<Box<[u8; UDP_MAX_DATAGRAM]>>,
    meta: Vec<(usize, SocketAddr)>,
}

impl UdpInboundBatch {
    pub fn new() -> Self {
        let mut buffers = Vec::with_capacity(INBOUND_BATCH_SIZE);
        for _ in 0..INBOUND_BATCH_SIZE {
            buffers.push(vec![0u8; UDP_MAX_DATAGRAM].into_boxed_slice().try_into().expect("64KiB box"));
        }
        Self {
            buffers,
            meta: Vec::with_capacity(INBOUND_BATCH_SIZE),
        }
    }

    pub async fn recv_batch(&mut self, sock: &UdpSocket) -> std::io::Result<usize> {
        self.meta.clear();
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            sock.async_io(tokio::io::Interest::READABLE, || {
                linux::recv_from_mmsg(sock.as_raw_fd(), &mut self.buffers, &mut self.meta)
            })
            .await
        }
        #[cfg(not(target_os = "linux"))]
        {
            let (n0, addr0) = sock.recv_from(&mut *self.buffers[0]).await?;
            self.meta.push((n0, addr0));
            for slot in self.buffers.iter_mut().skip(1) {
                match sock.try_recv_from(&mut **slot) {
                    Ok((n, addr)) => self.meta.push((n, addr)),
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
            Ok(self.meta.len())
        }
    }

    #[inline]
    pub fn packet(&self, index: usize) -> (&[u8], SocketAddr) {
        let (len, addr) = self.meta[index];
        (&self.buffers[index][..len], addr)
    }
}

/// Lazily-grown batch receiver for per-session connected outbound UDP sockets so idle
/// sessions do not pre-allocate multi-buffer slabs.
pub struct UdpConnectedBatch {
    buffers: Vec<Vec<u8>>,
    lengths: Vec<usize>,
}

impl UdpConnectedBatch {
    pub fn new() -> Self {
        Self {
            buffers: Vec::new(),
            lengths: Vec::with_capacity(REPLY_BATCH_SIZE),
        }
    }

    fn ensure_slots(&mut self, count: usize) {
        while self.buffers.len() < count {
            self.buffers.push(vec![0u8; UDP_MAX_DATAGRAM]);
        }
    }

    pub async fn recv_batch(&mut self, sock: &UdpSocket) -> std::io::Result<usize> {
        self.lengths.clear();
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            sock.readable().await?;
            // Allocate 1 buffer initially; expand to REPLY_BATCH_SIZE only when active traffic arrives.
            if self.buffers.is_empty() {
                self.ensure_slots(4);
            }
            let res = sock.try_io(tokio::io::Interest::READABLE, || {
                linux::recv_connected_mmsg(sock.as_raw_fd(), &mut self.buffers, &mut self.lengths)
            });
            match res {
                Ok(n) => {
                    if n == self.buffers.len() && self.buffers.len() < REPLY_BATCH_SIZE {
                        let next_cap = (self.buffers.len() * 2).min(REPLY_BATCH_SIZE);
                        self.ensure_slots(next_cap);
                    }
                    Ok(n)
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(0),
                Err(e) => Err(e),
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            self.ensure_slots(1);
            let n0 = sock.recv(&mut self.buffers[0]).await?;
            self.lengths.push(n0);
            let mut idx = 1usize;
            while idx < REPLY_BATCH_SIZE {
                self.ensure_slots(idx + 1);
                match sock.try_recv(&mut self.buffers[idx]) {
                    Ok(n) => {
                        self.lengths.push(n);
                        idx += 1;
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
            Ok(self.lengths.len())
        }
    }

    #[inline]
    pub fn count(&self) -> usize {
        self.lengths.len()
    }

    #[inline]
    pub fn packet(&self, index: usize) -> &[u8] {
        &self.buffers[index][..self.lengths[index]]
    }
}

/// Send a contiguous range `range` of received packets from `batch` on a connected `UdpSocket`,
/// returning total bytes successfully sent. Uses a single `sendmmsg` syscall on Linux when
/// `range.len() > 1`, falling back to async `.send().await` on `WouldBlock`.
pub async fn send_connected_range(
    sock: &UdpSocket,
    batch: &UdpInboundBatch,
    range: std::ops::Range<usize>,
) -> u64 {
    if range.is_empty() {
        return 0;
    }

    #[cfg(target_os = "linux")]
    let (mut sent_bytes, start) = {
        let mut acc = 0u64;
        let mut next_idx = range.start;
        if range.len() > 1 {
            use std::os::fd::AsRawFd;
            if let Ok(sent_pkts) = sock.try_io(tokio::io::Interest::WRITABLE, || {
                linux::send_connected_mmsg(sock.as_raw_fd(), batch, range.clone())
            }) {
                for i in range.start..(range.start + sent_pkts) {
                    acc += batch.packet(i).0.len() as u64;
                }
                next_idx = range.start + sent_pkts;
            }
        }
        (acc, next_idx)
    };

    #[cfg(not(target_os = "linux"))]
    let (mut sent_bytes, start) = (0u64, range.start);

    for i in start..range.end {
        let (payload, _) = batch.packet(i);
        match sock.try_send(payload) {
            Ok(n) => sent_bytes += n as u64,
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if let Ok(n) = sock.send(payload).await {
                    sent_bytes += n as u64;
                }
            }
            Err(_) => {}
        }
    }
    sent_bytes
}

/// Send a burst of reply payloads to a single `target` on an unconnected inbound `UdpSocket`,
/// returning total bytes successfully sent.
pub async fn send_to_burst(
    sock: &UdpSocket,
    batch: &UdpConnectedBatch,
    target: SocketAddr,
) -> u64 {
    let total = batch.count();
    if total == 0 {
        return 0;
    }

    #[cfg(target_os = "linux")]
    let (mut sent_bytes, start) = {
        let mut acc = 0u64;
        let mut next_idx = 0usize;
        if total > 1 {
            use std::os::fd::AsRawFd;
            if let Ok(sent_pkts) = sock.try_io(tokio::io::Interest::WRITABLE, || {
                linux::send_to_mmsg(sock.as_raw_fd(), batch, target)
            }) {
                for i in 0..sent_pkts {
                    acc += batch.packet(i).len() as u64;
                }
                next_idx = sent_pkts;
            }
        }
        (acc, next_idx)
    };

    #[cfg(not(target_os = "linux"))]
    let (mut sent_bytes, start) = (0u64, 0usize);

    for i in start..total {
        let payload = batch.packet(i);
        match sock.try_send_to(payload, target) {
            Ok(n) => sent_bytes += n as u64,
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if let Ok(n) = sock.send_to(payload, target).await {
                    sent_bytes += n as u64;
                }
            }
            Err(_) => {}
        }
    }
    sent_bytes
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{
        UdpConnectedBatch, UdpInboundBatch, INBOUND_BATCH_SIZE, REPLY_BATCH_SIZE, UDP_MAX_DATAGRAM,
    };
    use std::mem::{size_of, zeroed};
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6};
    use std::os::fd::RawFd;

    pub(super) fn recv_from_mmsg(
        fd: RawFd,
        buffers: &mut [Box<[u8; UDP_MAX_DATAGRAM]>],
        out: &mut Vec<(usize, SocketAddr)>,
    ) -> std::io::Result<usize> {
        let count = buffers.len().min(INBOUND_BATCH_SIZE);
        // SAFETY: `iovec`, `sockaddr_storage`, and `mmsghdr` are plain C POD structs;
        // zero-initialization is valid on both glibc and musl targets.
        let mut iovecs: [libc::iovec; INBOUND_BATCH_SIZE] = unsafe { zeroed() };
        let mut addrs: [libc::sockaddr_storage; INBOUND_BATCH_SIZE] = unsafe { zeroed() };
        let mut hdrs: [libc::mmsghdr; INBOUND_BATCH_SIZE] = unsafe { zeroed() };

        for i in 0..count {
            iovecs[i].iov_base = buffers[i].as_mut_ptr().cast::<libc::c_void>();
            iovecs[i].iov_len = UDP_MAX_DATAGRAM;
            hdrs[i].msg_hdr.msg_name = (&mut addrs[i] as *mut libc::sockaddr_storage).cast();
            hdrs[i].msg_hdr.msg_namelen = size_of::<libc::sockaddr_storage>() as libc::socklen_t;
            hdrs[i].msg_hdr.msg_iov = &mut iovecs[i];
            hdrs[i].msg_hdr.msg_iovlen = 1 as _;
        }

        loop {
            // SAFETY: `hdrs` points to `count` initialized `mmsghdr` entries whose `iovec`
            // and `msg_name` buffers outlive the non-blocking `recvmmsg` syscall.
            let rc = unsafe {
                libc::recvmmsg(
                    fd,
                    hdrs.as_mut_ptr(),
                    count as libc::c_uint,
                    libc::MSG_DONTWAIT as _,
                    std::ptr::null_mut(),
                )
            };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            let n = rc as usize;
            for i in 0..n {
                if let Some(addr) = decode_sockaddr(&addrs[i], hdrs[i].msg_hdr.msg_namelen) {
                    let pkt_len = (hdrs[i].msg_len as usize).min(UDP_MAX_DATAGRAM);
                    out.push((pkt_len, addr));
                }
            }
            return Ok(out.len());
        }
    }

    pub(super) fn recv_connected_mmsg(
        fd: RawFd,
        buffers: &mut [Vec<u8>],
        lengths: &mut Vec<usize>,
    ) -> std::io::Result<usize> {
        let count = buffers.len().min(REPLY_BATCH_SIZE);
        // SAFETY: Plain C POD structs zero-initialized prior to populating pointers.
        let mut iovecs: [libc::iovec; REPLY_BATCH_SIZE] = unsafe { zeroed() };
        let mut hdrs: [libc::mmsghdr; REPLY_BATCH_SIZE] = unsafe { zeroed() };

        for i in 0..count {
            iovecs[i].iov_base = buffers[i].as_mut_ptr().cast::<libc::c_void>();
            iovecs[i].iov_len = buffers[i].len();
            hdrs[i].msg_hdr.msg_iov = &mut iovecs[i];
            hdrs[i].msg_hdr.msg_iovlen = 1 as _;
        }

        loop {
            // SAFETY: `hdrs` and `iovecs` remain valid and exclusively borrowed for `count` slots.
            let rc = unsafe {
                libc::recvmmsg(
                    fd,
                    hdrs.as_mut_ptr(),
                    count as libc::c_uint,
                    libc::MSG_DONTWAIT as _,
                    std::ptr::null_mut(),
                )
            };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            let n = rc as usize;
            for i in 0..n {
                let pkt_len = (hdrs[i].msg_len as usize).min(buffers[i].len());
                lengths.push(pkt_len);
            }
            return Ok(n);
        }
    }

    pub(super) fn send_connected_mmsg(
        fd: RawFd,
        batch: &UdpInboundBatch,
        range: std::ops::Range<usize>,
    ) -> std::io::Result<usize> {
        let count = range.len().min(INBOUND_BATCH_SIZE);
        // SAFETY: Plain C POD structs zero-initialized prior to populating read-only iovecs.
        let mut iovecs: [libc::iovec; INBOUND_BATCH_SIZE] = unsafe { zeroed() };
        let mut hdrs: [libc::mmsghdr; INBOUND_BATCH_SIZE] = unsafe { zeroed() };

        for i in 0..count {
            let (pkt, _) = batch.packet(range.start + i);
            iovecs[i].iov_base = pkt.as_ptr() as *mut libc::c_void;
            iovecs[i].iov_len = pkt.len();
            hdrs[i].msg_hdr.msg_iov = &mut iovecs[i];
            hdrs[i].msg_hdr.msg_iovlen = 1 as _;
        }

        loop {
            // SAFETY: `sendmmsg` reads at most `iov_len` bytes from each `payloads[i]` slice.
            let rc = unsafe {
                libc::sendmmsg(
                    fd,
                    hdrs.as_mut_ptr(),
                    count as libc::c_uint,
                    libc::MSG_DONTWAIT as _,
                )
            };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            return Ok(rc as usize);
        }
    }

    pub(super) fn send_to_mmsg(
        fd: RawFd,
        batch: &UdpConnectedBatch,
        target: SocketAddr,
    ) -> std::io::Result<usize> {
        let count = batch.count().min(REPLY_BATCH_SIZE);
        let (mut raw_addr, raw_len) = encode_sockaddr(target);
        // SAFETY: Plain C POD structs zero-initialized prior to populating pointers.
        let mut iovecs: [libc::iovec; REPLY_BATCH_SIZE] = unsafe { zeroed() };
        let mut hdrs: [libc::mmsghdr; REPLY_BATCH_SIZE] = unsafe { zeroed() };

        for i in 0..count {
            let pkt = batch.packet(i);
            iovecs[i].iov_base = pkt.as_ptr() as *mut libc::c_void;
            iovecs[i].iov_len = pkt.len();
            hdrs[i].msg_hdr.msg_name = (&mut raw_addr as *mut libc::sockaddr_storage).cast();
            hdrs[i].msg_hdr.msg_namelen = raw_len;
            hdrs[i].msg_hdr.msg_iov = &mut iovecs[i];
            hdrs[i].msg_hdr.msg_iovlen = 1 as _;
        }

        loop {
            // SAFETY: `hdrs`, `iovecs`, and `raw_addr` outlive the non-blocking `sendmmsg` call.
            let rc = unsafe {
                libc::sendmmsg(
                    fd,
                    hdrs.as_mut_ptr(),
                    count as libc::c_uint,
                    libc::MSG_DONTWAIT as _,
                )
            };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            return Ok(rc as usize);
        }
    }

    fn decode_sockaddr(
        storage: &libc::sockaddr_storage,
        len: libc::socklen_t,
    ) -> Option<SocketAddr> {
        match storage.ss_family as libc::c_int {
            libc::AF_INET if (len as usize) >= size_of::<libc::sockaddr_in>() => {
                // SAFETY: Verified `ss_family == AF_INET` and sufficient length.
                let sin = unsafe { &*(storage as *const _ as *const libc::sockaddr_in) };
                let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                let port = u16::from_be(sin.sin_port);
                Some(SocketAddr::V4(SocketAddrV4::new(ip, port)))
            }
            libc::AF_INET6 if (len as usize) >= size_of::<libc::sockaddr_in6>() => {
                // SAFETY: Verified `ss_family == AF_INET6` and sufficient length.
                let sin6 = unsafe { &*(storage as *const _ as *const libc::sockaddr_in6) };
                let ip = Ipv6Addr::from(sin6.sin6_addr.s6_addr);
                let port = u16::from_be(sin6.sin6_port);
                Some(SocketAddr::V6(SocketAddrV6::new(
                    ip,
                    port,
                    sin6.sin6_flowinfo,
                    sin6.sin6_scope_id,
                )))
            }
            _ => None,
        }
    }

    fn encode_sockaddr(addr: SocketAddr) -> (libc::sockaddr_storage, libc::socklen_t) {
        // SAFETY: `sockaddr_storage` is a plain C union-like storage struct.
        let mut storage: libc::sockaddr_storage = unsafe { zeroed() };
        match addr {
            SocketAddr::V4(v4) => {
                // SAFETY: `sockaddr_storage` is guaranteed large and aligned enough for `sockaddr_in`.
                let sin = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in) };
                sin.sin_family = libc::AF_INET as libc::sa_family_t;
                sin.sin_port = v4.port().to_be();
                sin.sin_addr = libc::in_addr {
                    s_addr: u32::from_ne_bytes(v4.ip().octets()),
                };
                (storage, size_of::<libc::sockaddr_in>() as libc::socklen_t)
            }
            SocketAddr::V6(v6) => {
                // SAFETY: `sockaddr_storage` is guaranteed large and aligned enough for `sockaddr_in6`.
                let sin6 = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in6) };
                sin6.sin6_family = libc::AF_INET6 as libc::sa_family_t;
                sin6.sin6_port = v6.port().to_be();
                sin6.sin6_flowinfo = v6.flowinfo();
                sin6.sin6_addr = libc::in6_addr {
                    s6_addr: v6.ip().octets(),
                };
                sin6.sin6_scope_id = v6.scope_id();
                (storage, size_of::<libc::sockaddr_in6>() as libc::socklen_t)
            }
        }
    }
}
