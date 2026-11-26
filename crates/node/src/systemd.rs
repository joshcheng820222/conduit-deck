//! Minimal zero-dependency `sd_notify(3)` and `WatchdogSec` client.

use std::time::Duration;

pub fn notify_ready(status: &str) -> std::io::Result<bool> {
    notify(&format!("READY=1\nSTATUS={status}\n"))
}

pub fn notify_watchdog(status: &str) -> std::io::Result<bool> {
    notify(&format!("WATCHDOG=1\nSTATUS={status}\n"))
}

pub fn notify_stopping() -> std::io::Result<bool> {
    notify("STOPPING=1\n")
}

pub fn notify(message: &str) -> std::io::Result<bool> {
    #[cfg(unix)]
    {
        let Some(path) = std::env::var_os("NOTIFY_SOCKET") else {
            return Ok(false);
        };
        if path.is_empty() {
            return Ok(false);
        }
        imp::notify_path(&path, message)?;
        Ok(true)
    }
    #[cfg(not(unix))]
    {
        let _ = message;
        Ok(false)
    }
}

/// Returns the recommended watchdog ping interval (`WATCHDOG_USEC / 3`) when
/// systemd watchdog supervision is active for the current process.
pub fn watchdog_ping_interval() -> Option<Duration> {
    parse_watchdog(
        std::env::var_os("WATCHDOG_USEC").as_deref(),
        std::env::var_os("WATCHDOG_PID").as_deref(),
        std::process::id(),
    )
    .map(|timeout| {
        timeout
            .checked_div(3)
            .filter(|d| !d.is_zero())
            .unwrap_or(Duration::from_millis(100))
            .max(Duration::from_millis(100))
    })
}

fn parse_watchdog(
    usec: Option<&std::ffi::OsStr>,
    pid: Option<&std::ffi::OsStr>,
    current_pid: u32,
) -> Option<Duration> {
    if let Some(pid_os) = pid {
        let parsed_pid = pid_os.to_str()?.trim().parse::<u32>().ok()?;
        if parsed_pid != current_pid {
            return None;
        }
    }
    let usec_val = usec?.to_str()?.trim().parse::<u64>().ok()?;
    if usec_val == 0 {
        return None;
    }
    Some(Duration::from_micros(usec_val))
}

#[cfg(unix)]
mod imp {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::net::UnixDatagram;

    pub(super) fn notify_path(path: &OsStr, message: &str) -> std::io::Result<()> {
        let socket = UnixDatagram::unbound()?;
        let bytes = path.as_bytes();
        if bytes.first() == Some(&b'@') {
            #[cfg(target_os = "linux")]
            {
                return send_abstract(&socket, &bytes[1..], message.as_bytes());
            }
            #[cfg(not(target_os = "linux"))]
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "abstract notify sockets are Linux-only",
                ));
            }
        }
        socket.send_to(message.as_bytes(), path)?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn send_abstract(socket: &UnixDatagram, name: &[u8], payload: &[u8]) -> std::io::Result<()> {
        use std::mem::{offset_of, size_of, zeroed};
        use std::os::fd::AsRawFd;

        // SAFETY: `sockaddr_un` is a plain C POD struct.
        let mut addr: libc::sockaddr_un = unsafe { zeroed() };
        if name.is_empty() || name.len() + 1 > addr.sun_path.len() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid abstract NOTIFY_SOCKET length",
            ));
        }
        addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
        for (dst, &src) in addr.sun_path[1..=name.len()].iter_mut().zip(name.iter()) {
            *dst = src as libc::c_char;
        }
        let addr_len =
            (offset_of!(libc::sockaddr_un, sun_path) + 1 + name.len()) as libc::socklen_t;
        debug_assert!((addr_len as usize) <= size_of::<libc::sockaddr_un>());

        // SAFETY: `addr` is initialized through `addr_len` bytes and outlives `sendto`.
        let rc = unsafe {
            libc::sendto(
                socket.as_raw_fd(),
                payload.as_ptr().cast::<libc::c_void>(),
                payload.len(),
                libc::MSG_NOSIGNAL,
                (&addr as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
                addr_len,
            )
        };
        if rc < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn parses_watchdog_usec_and_respects_pid_filter() {
        assert_eq!(
            parse_watchdog(Some(OsStr::new("30000000")), None, 1234),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            parse_watchdog(
                Some(OsStr::new("30000000")),
                Some(OsStr::new("1234")),
                1234
            ),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            parse_watchdog(
                Some(OsStr::new("30000000")),
                Some(OsStr::new("9999")),
                1234
            ),
            None
        );
        assert_eq!(parse_watchdog(Some(OsStr::new("0")), None, 1234), None);
    }

    #[cfg(unix)]
    #[test]
    fn delivers_sd_notify_payload_over_unix_datagram() {
        use std::os::unix::net::UnixDatagram;

        let sock_path = std::env::temp_dir().join(format!(
            "conduit-sd-notify-{}-{}.sock",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_file(&sock_path);
        let rx = UnixDatagram::bind(&sock_path).expect("bind notify socket");
        imp::notify_path(sock_path.as_os_str(), "READY=1\nWATCHDOG=1\n").expect("send notify");

        let mut buf = [0u8; 128];
        let n = rx.recv(&mut buf).expect("recv notify");
        let _ = std::fs::remove_file(&sock_path);
        assert_eq!(&buf[..n], b"READY=1\nWATCHDOG=1\n");
    }
}
