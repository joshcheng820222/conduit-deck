use std::collections::HashMap;
use std::sync::Arc;

use conduit_deck_shared::base64::{decode as base64_decode, encode as base64_encode};
use conduit_deck_shared::protocol::WsNodeMessage;
use tokio::sync::{mpsc, Mutex};

#[cfg(unix)]
mod unix_pty {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, RawFd};
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex as StdMutex};

    use super::*;

    pub struct UnixTerminalSession {
        pub child: Arc<StdMutex<Option<Child>>>,
        pub pgid: i32,
        pub writer: Arc<StdMutex<File>>,
        pub master_fd: RawFd,
    }

    pub fn spawn_session(
        session_id: String,
        cols: u16,
        rows: u16,
        tx: mpsc::UnboundedSender<WsNodeMessage>,
    ) -> Result<UnixTerminalSession, String> {
        let mut master: libc::c_int = -1;
        let mut slave: libc::c_int = -1;
        let mut ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };

        let rc = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut ws,
            )
        };
        if rc != 0 {
            return Err(format!("openpty failed: {}", std::io::Error::last_os_error()));
        }

        // SAFETY: `master` and `slave` were freshly returned by `openpty`.
        let master_read = unsafe { File::from_raw_fd(master) };
        let slave_file = unsafe { File::from_raw_fd(slave) };

        if unsafe { libc::fcntl(master_read.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
            return Err(format!(
                "fcntl FD_CLOEXEC failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let master_write = master_read
            .try_clone()
            .map_err(|e| format!("clone pty master: {e}"))?;
        let slave_in = slave_file
            .try_clone()
            .map_err(|e| format!("clone pty slave stdin: {e}"))?;
        let slave_out = slave_file
            .try_clone()
            .map_err(|e| format!("clone pty slave stdout: {e}"))?;

        let shell = if std::path::Path::new("/bin/bash").exists() {
            "/bin/bash"
        } else {
            "/bin/sh"
        };

        let mut cmd = Command::new(shell);
        if shell.ends_with("/bash") {
            cmd.arg("-l");
        } else {
            cmd.arg("-i");
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if std::env::var_os("HOME").is_none() {
            cmd.env("HOME", "/root");
        }
        cmd.stdin(Stdio::from(slave_in));
        cmd.stdout(Stdio::from(slave_out));
        cmd.stderr(Stdio::from(slave_file));

        // SAFETY: Only calls async-signal-safe `setsid` and `ioctl` before exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("spawn shell '{shell}': {e}"))?;
        // Ensure parent holds zero copies of the slave fd so EOF propagates on shell exit.
        drop(cmd);

        let pgid = child.id() as i32;
        let child_arc = Arc::new(StdMutex::new(Some(child)));
        let reader_child = Arc::clone(&child_arc);
        let master_fd = master_write.as_raw_fd();
        let writer_arc = Arc::new(StdMutex::new(master_write));

        std::thread::Builder::new()
            .name(format!("pty-read-{session_id}"))
            .spawn(move || {
                let mut reader = master_read;
                let mut buf = [0u8; 4096];
                let mut exit_reason = "终端会话已结束".to_string();

                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let data_b64 = base64_encode(&buf[..n]);
                            if tx
                                .send(WsNodeMessage::TermOutput {
                                    session_id: session_id.clone(),
                                    data_b64,
                                })
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(e) => {
                            // EIO (5) is normal on Linux PTY master once slave closes.
                            if e.raw_os_error() != Some(libc::EIO) {
                                exit_reason = format!("读取终端输出异常: {e}");
                            }
                            break;
                        }
                    }
                }

                if let Ok(mut guard) = reader_child.lock() {
                    if let Some(mut c) = guard.take() {
                        if let Ok(status) = c.wait() {
                            if let Some(code) = status.code() {
                                exit_reason = format!("进程已退出 (exit={code})");
                            }
                        }
                    }
                }

                let _ = tx.send(WsNodeMessage::TermClosed {
                    session_id,
                    reason: exit_reason,
                });
            })
            .map_err(|e| format!("spawn pty reader thread: {e}"))?;

        Ok(UnixTerminalSession {
            child: child_arc,
            pgid,
            writer: writer_arc,
            master_fd,
        })
    }

    pub fn resize_fd(master_fd: RawFd, cols: u16, rows: u16) {
        let ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        unsafe {
            let _ = libc::ioctl(master_fd, libc::TIOCSWINSZ, &ws);
        }
    }

    pub fn terminate_session(session: UnixTerminalSession) {
        if let Ok(guard) = session.child.lock() {
            if guard.is_some() {
                unsafe {
                    if session.pgid > 0 {
                        libc::kill(-session.pgid, libc::SIGHUP);
                        libc::kill(-session.pgid, libc::SIGKILL);
                    }
                }
            }
        }
        drop(session);
    }

    pub fn write_all_sync(writer: &Arc<StdMutex<File>>, bytes: &[u8]) {
        if let Ok(mut w) = writer.lock() {
            let _ = w.write_all(bytes);
            let _ = w.flush();
        }
    }
}

#[derive(Clone)]
pub struct TerminalManager {
    tx: mpsc::UnboundedSender<WsNodeMessage>,
    disabled: bool,
    #[cfg(unix)]
    sessions: Arc<Mutex<HashMap<String, unix_pty::UnixTerminalSession>>>,
    #[cfg(not(unix))]
    sessions: Arc<Mutex<HashMap<String, ()>>>,
}

impl TerminalManager {
    pub fn new(tx: mpsc::UnboundedSender<WsNodeMessage>, disabled: bool) -> Self {
        Self {
            tx,
            disabled,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn open(&self, session_id: String, cols: u16, rows: u16) {
        if self.disabled {
            let _ = (cols, rows);
            let _ = self.tx.send(WsNodeMessage::TermClosed {
                session_id,
                reason: "该节点端已启用 DISABLE_TERMINAL 安全隔离，拒绝启动远程 Shell".to_string(),
            });
            return;
        }
        #[cfg(unix)]
        {
            self.close(&session_id).await;
            let tx = self.tx.clone();
            let sid = session_id.clone();
            let res =
                tokio::task::spawn_blocking(move || unix_pty::spawn_session(sid, cols, rows, tx))
                    .await;
            match res {
                Ok(Ok(session)) => {
                    self.sessions.lock().await.insert(session_id, session);
                }
                Ok(Err(err)) => {
                    let _ = self.tx.send(WsNodeMessage::TermClosed {
                        session_id,
                        reason: err,
                    });
                }
                Err(e) => {
                    let _ = self.tx.send(WsNodeMessage::TermClosed {
                        session_id,
                        reason: format!("启动 PTY 失败: {e}"),
                    });
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (cols, rows);
            let _ = self.tx.send(WsNodeMessage::TermClosed {
                session_id,
                reason: "当前平台不支持 Unix PTY 终端".to_string(),
            });
        }
    }

    pub async fn write(&self, session_id: &str, data_b64: &str) {
        if self.disabled {
            return;
        }
        let Ok(bytes) = base64_decode(data_b64) else {
            return;
        };
        if bytes.is_empty() {
            return;
        }
        #[cfg(unix)]
        {
            let writer = {
                let guard = self.sessions.lock().await;
                guard.get(session_id).map(|s| Arc::clone(&s.writer))
            };
            if let Some(writer) = writer {
                let _ = tokio::task::spawn_blocking(move || {
                    unix_pty::write_all_sync(&writer, &bytes);
                })
                .await;
            }
        }
        #[cfg(not(unix))]
        let _ = (session_id, bytes);
    }

    pub async fn resize(&self, session_id: &str, cols: u16, rows: u16) {
        if self.disabled {
            return;
        }
        #[cfg(unix)]
        {
            let guard = self.sessions.lock().await;
            if let Some(s) = guard.get(session_id) {
                unix_pty::resize_fd(s.master_fd, cols, rows);
            }
        }
        #[cfg(not(unix))]
        let _ = (session_id, cols, rows);
    }

    pub async fn close(&self, session_id: &str) {
        #[cfg(unix)]
        {
            let removed = self.sessions.lock().await.remove(session_id);
            if let Some(s) = removed {
                let _ = tokio::task::spawn_blocking(move || unix_pty::terminate_session(s)).await;
            }
        }
        #[cfg(not(unix))]
        let _ = session_id;
    }

    pub async fn close_all(&self) {
        #[cfg(unix)]
        {
            let drained: Vec<_> = self.sessions.lock().await.drain().map(|(_, s)| s).collect();
            if !drained.is_empty() {
                let _ = tokio::task::spawn_blocking(move || {
                    for s in drained {
                        unix_pty::terminate_session(s);
                    }
                })
                .await;
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn pty_session_echoes_resizes_and_closes_cleanly() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mgr = TerminalManager::new(tx, false);

        mgr.open("test-pty".into(), 80, 24).await;
        mgr.resize("test-pty", 120, 40).await;
        mgr.write("test-pty", &base64_encode(b"echo CONDUITDECK_PTY_OK\nexit\n"))
            .await;

        let mut collected = String::new();
        let mut closed_reason = None;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                Ok(Some(WsNodeMessage::TermOutput { session_id, data_b64 })) => {
                    assert_eq!(session_id, "test-pty");
                    let bytes = base64_decode(&data_b64).unwrap();
                    collected.push_str(&String::from_utf8_lossy(&bytes));
                }
                Ok(Some(WsNodeMessage::TermClosed { session_id, reason })) => {
                    assert_eq!(session_id, "test-pty");
                    closed_reason = Some(reason);
                    break;
                }
                Ok(Some(WsNodeMessage::DiagResult { .. }))
                | Ok(Some(WsNodeMessage::LandingResult { .. }))
                | Ok(Some(WsNodeMessage::TcpTuningResult { .. })) => {}
                Ok(None) => break,
                Err(_) => continue,
            }
        }

        assert!(
            collected.contains("CONDUITDECK_PTY_OK"),
            "expected CONDUITDECK_PTY_OK in PTY output, got: {collected:?}"
        );
        assert!(closed_reason.is_some(), "expected TermClosed event");
        mgr.close_all().await;
    }

    #[tokio::test]
    async fn disabled_terminal_manager_immediately_rejects_session() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mgr = TerminalManager::new(tx, true);

        mgr.open("blocked-pty".into(), 80, 24).await;
        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("immediate response")
            .expect("message");
        match msg {
            WsNodeMessage::TermClosed { session_id, reason } => {
                assert_eq!(session_id, "blocked-pty");
                assert!(reason.contains("DISABLE_TERMINAL"));
            }
            other => panic!("unexpected message: {other:?}"),
        }
    }
}
