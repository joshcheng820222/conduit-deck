use std::io;
#[cfg(not(target_os = "linux"))]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Bidirectional TCP copy: uses Linux `splice(2)` zero-copy when compiled for Linux,
/// and a buffered userspace pump on other OSes (e.g. macOS local dev), calling
/// `on_up` / `on_down` as bytes flow.
pub async fn bidirectional_copy(
    a: TcpStream,
    b: TcpStream,
    on_up: impl Fn(u64) + Send + Sync,
    on_down: impl Fn(u64) + Send + Sync,
) -> io::Result<(u64, u64)> {
    #[cfg(target_os = "linux")]
    {
        linux_splice::zero_copy_bidirectional(a, b, on_up, on_down).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        userspace_bidirectional(a, b, on_up, on_down).await
    }
}

#[cfg(not(target_os = "linux"))]
async fn userspace_bidirectional(
    a: TcpStream,
    b: TcpStream,
    on_up: impl Fn(u64) + Send + Sync,
    on_down: impl Fn(u64) + Send + Sync,
) -> io::Result<(u64, u64)> {
    let (mut ar, mut aw) = a.into_split();
    let (mut br, mut bw) = b.into_split();

    let ab = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut total = 0u64;
        loop {
            let n = ar.read(&mut buf).await?;
            if n == 0 {
                let _ = bw.shutdown().await;
                break;
            }
            bw.write_all(&buf[..n]).await?;
            total += n as u64;
            on_up(n as u64);
        }
        Ok::<u64, io::Error>(total)
    };

    let ba = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut total = 0u64;
        loop {
            let n = br.read(&mut buf).await?;
            if n == 0 {
                let _ = aw.shutdown().await;
                break;
            }
            aw.write_all(&buf[..n]).await?;
            total += n as u64;
            on_down(n as u64);
        }
        Ok::<u64, io::Error>(total)
    };

    let (r_ab, r_ba) = tokio::join!(ab, ba);
    Ok((r_ab?, r_ba?))
}

#[cfg(target_os = "linux")]
mod linux_splice {
    use std::io;
    use std::os::unix::io::{AsRawFd, RawFd};
    use std::sync::Arc;
    use tokio::io::Interest;
    use tokio::net::TcpStream;

    const PIPE_SIZE: libc::c_int = 16 * 4096;

    struct Pipe {
        r: RawFd,
        w: RawFd,
    }

    impl Pipe {
        fn new() -> io::Result<Pipe> {
            let mut fds = [0 as libc::c_int; 2];
            let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK) };
            if rc != 0 {
                return Err(io::Error::last_os_error());
            }
            unsafe { libc::fcntl(fds[1], libc::F_SETPIPE_SZ, PIPE_SIZE) };
            Ok(Pipe {
                r: fds[0],
                w: fds[1],
            })
        }
    }

    impl Drop for Pipe {
        fn drop(&mut self) {
            unsafe {
                libc::close(self.r);
                libc::close(self.w);
            }
        }
    }

    fn splice_raw(from: RawFd, to: RawFd, len: usize) -> io::Result<usize> {
        let n = unsafe {
            libc::splice(
                from,
                std::ptr::null_mut(),
                to,
                std::ptr::null_mut(),
                len,
                (libc::SPLICE_F_MOVE | libc::SPLICE_F_NONBLOCK) as libc::c_uint,
            )
        };
        if n < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(n as usize)
        }
    }

    fn shutdown_write(fd: RawFd) {
        unsafe {
            libc::shutdown(fd, libc::SHUT_WR);
        }
    }

    async fn pump(src: &TcpStream, dst: &TcpStream, on_bytes: impl Fn(u64)) -> io::Result<u64> {
        let pipe = Pipe::new()?;
        let src_fd = src.as_raw_fd();
        let dst_fd = dst.as_raw_fd();
        let mut total: u64 = 0;

        let result = async {
            loop {
                let n = loop {
                    src.readable().await?;
                    match src.try_io(Interest::READABLE, || {
                        splice_raw(src_fd, pipe.w, PIPE_SIZE as usize)
                    }) {
                        Ok(n) => break n,
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                        Err(e) => return Err(e),
                    }
                };
                if n == 0 {
                    break;
                }

                let mut left = n;
                while left > 0 {
                    dst.writable().await?;
                    match dst.try_io(Interest::WRITABLE, || splice_raw(pipe.r, dst_fd, left)) {
                        Ok(0) => return Ok(()),
                        Ok(m) => {
                            left -= m;
                            total += m as u64;
                            on_bytes(m as u64);
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                        Err(e) => return Err(e),
                    }
                }
            }
            Ok(())
        }
        .await;

        shutdown_write(dst_fd);
        result.map(|()| total)
    }

    pub async fn zero_copy_bidirectional(
        a: TcpStream,
        b: TcpStream,
        on_up: impl Fn(u64),
        on_down: impl Fn(u64),
    ) -> io::Result<(u64, u64)> {
        let a = Arc::new(a);
        let b = Arc::new(b);
        let ab = pump(&a, &b, on_up);
        let ba = pump(&b, &a, on_down);
        let (r_ab, r_ba) = tokio::join!(ab, ba);
        Ok((r_ab?, r_ba?))
    }
}
