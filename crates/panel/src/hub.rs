use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use conduit_deck_shared::models::{TcpTuningConfig, TcpTuningResult};
use conduit_deck_shared::protocol::{
    DiagTargetResult, DiagTargetSpec, LandingAction, LandingActionResult, WsNodeMessage,
    WsServerMessage,
};
use tokio::sync::{mpsc, oneshot, RwLock};

#[derive(Clone, Default)]
pub struct WsHub {
    inner: Arc<RwLock<HashMap<i64, Vec<(u64, mpsc::UnboundedSender<WsServerMessage>)>>>>,
    term_sessions: Arc<RwLock<HashMap<String, (i64, mpsc::UnboundedSender<WsNodeMessage>)>>>,
    diag_waiters: Arc<RwLock<HashMap<String, (i64, oneshot::Sender<Vec<DiagTargetResult>>)>>>,
    landing_waiters: Arc<RwLock<HashMap<String, (i64, oneshot::Sender<LandingActionResult>)>>>,
    tcp_tuning_waiters: Arc<RwLock<HashMap<String, (i64, oneshot::Sender<TcpTuningResult>)>>>,
    tcp_auto_apply_guard: Arc<RwLock<HashMap<i64, (TcpTuningConfig, Instant)>>>,
    next_conn_id: Arc<AtomicU64>,
}

impl WsHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn register(&self, node_id: i64) -> (u64, mpsc::UnboundedReceiver<WsServerMessage>) {
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::unbounded_channel();
        let mut guard = self.inner.write().await;
        guard.entry(node_id).or_default().push((conn_id, tx));
        (conn_id, rx)
    }

    pub async fn unregister(&self, node_id: i64, conn_id: u64) {
        let node_empty = {
            let mut guard = self.inner.write().await;
            if let Some(list) = guard.get_mut(&node_id) {
                list.retain(|(id, _)| *id != conn_id);
                if list.is_empty() {
                    guard.remove(&node_id);
                    true
                } else {
                    false
                }
            } else {
                true
            }
        };

        if node_empty {
            let orphaned: Vec<(String, mpsc::UnboundedSender<WsNodeMessage>)> = {
                let mut sessions = self.term_sessions.write().await;
                let keys: Vec<String> = sessions
                    .iter()
                    .filter_map(|(sid, (nid, _))| (*nid == node_id).then_some(sid.clone()))
                    .collect();
                keys.into_iter()
                    .filter_map(|k| sessions.remove(&k).map(|(_, tx)| (k, tx)))
                    .collect()
            };
            for (sid, tx) in orphaned {
                let _ = tx.send(WsNodeMessage::TermClosed {
                    session_id: sid,
                    reason: "节点已断开连接".to_string(),
                });
            }

            let mut waiters = self.diag_waiters.write().await;
            let keys: Vec<String> = waiters
                .iter()
                .filter_map(|(rid, (nid, _))| (*nid == node_id).then_some(rid.clone()))
                .collect();
            for k in keys {
                waiters.remove(&k);
            }

            let mut l_waiters = self.landing_waiters.write().await;
            let l_keys: Vec<String> = l_waiters
                .iter()
                .filter_map(|(rid, (nid, _))| (*nid == node_id).then_some(rid.clone()))
                .collect();
            for k in l_keys {
                l_waiters.remove(&k);
            }

            let mut t_waiters = self.tcp_tuning_waiters.write().await;
            let t_keys: Vec<String> = t_waiters
                .iter()
                .filter_map(|(rid, (nid, _))| (*nid == node_id).then_some(rid.clone()))
                .collect();
            for k in t_keys {
                t_waiters.remove(&k);
            }
        }
    }

    pub async fn notify_nodes(&self, node_ids: &[i64]) {
        let guard = self.inner.read().await;
        for node_id in node_ids {
            if let Some(list) = guard.get(node_id) {
                for (_, tx) in list {
                    let _ = tx.send(WsServerMessage::ConfigChanged);
                }
            }
        }
    }

    pub async fn notify_config_changed(&self, node_id: i64) {
        self.notify_nodes(&[node_id]).await;
    }

    pub async fn is_node_connected(&self, node_id: i64) -> bool {
        self.inner
            .read()
            .await
            .get(&node_id)
            .is_some_and(|list| !list.is_empty())
    }

    pub async fn connected_node_ids(&self) -> HashSet<i64> {
        self.inner
            .read()
            .await
            .iter()
            .filter_map(|(&node_id, list)| (!list.is_empty()).then_some(node_id))
            .collect()
    }

    pub async fn send_to_node(&self, node_id: i64, msg: WsServerMessage) -> bool {
        let guard = self.inner.read().await;
        if let Some(list) = guard.get(&node_id) {
            if let Some((_, tx)) = list.last() {
                return tx.send(msg).is_ok();
            }
        }
        false
    }

    pub async fn register_terminal(
        &self,
        node_id: i64,
        session_id: String,
    ) -> mpsc::UnboundedReceiver<WsNodeMessage> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.term_sessions
            .write()
            .await
            .insert(session_id, (node_id, tx));
        rx
    }

    pub async fn unregister_terminal(&self, session_id: &str) {
        self.term_sessions.write().await.remove(session_id);
    }

    pub async fn dispatch_node_message(&self, msg: WsNodeMessage) {
        match msg {
            WsNodeMessage::DiagResult {
                request_id,
                results,
            } => {
                if let Some((_, tx)) = self.diag_waiters.write().await.remove(&request_id) {
                    let _ = tx.send(results);
                }
            }
            WsNodeMessage::LandingResult { request_id, result } => {
                if let Some((_, tx)) = self.landing_waiters.write().await.remove(&request_id) {
                    let _ = tx.send(result);
                }
            }
            WsNodeMessage::TcpTuningResult { request_id, result } => {
                if let Some((_, tx)) = self.tcp_tuning_waiters.write().await.remove(&request_id) {
                    let _ = tx.send(result);
                }
            }
            WsNodeMessage::TermOutput { ref session_id, .. }
            | WsNodeMessage::TermClosed { ref session_id, .. } => {
                let tx = {
                    let guard = self.term_sessions.read().await;
                    guard.get(session_id).map(|(_, tx)| tx.clone())
                };
                if let Some(tx) = tx {
                    let _ = tx.send(msg);
                }
            }
        }
    }

    pub async fn request_diag(
        &self,
        node_id: i64,
        targets: Vec<DiagTargetSpec>,
        timeout: Duration,
    ) -> Result<Vec<DiagTargetResult>, String> {
        if !self.is_node_connected(node_id).await {
            return Err("节点未在线或控制通道未连接".to_string());
        }
        let request_id = format!("diag-{}-{}", node_id, uuid::Uuid::new_v4().simple());
        let (tx, rx) = oneshot::channel();
        self.diag_waiters
            .write()
            .await
            .insert(request_id.clone(), (node_id, tx));

        let sent = self
            .send_to_node(
                node_id,
                WsServerMessage::DiagProbe {
                    request_id: request_id.clone(),
                    targets,
                },
            )
            .await;
        if !sent {
            self.diag_waiters.write().await.remove(&request_id);
            return Err("控制通道发送诊断指令失败".to_string());
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(results)) => Ok(results),
            Ok(Err(_)) => Err("节点诊断过程中断开了连接".to_string()),
            Err(_) => {
                self.diag_waiters.write().await.remove(&request_id);
                Err("诊断探测超时（若节点尚未升级，请先到节点管理点击「一键远程升级」）".to_string())
            }
        }
    }

    pub async fn request_landing_action(
        &self,
        node_id: i64,
        action: LandingAction,
        timeout: Duration,
    ) -> Result<LandingActionResult, String> {
        if !self.is_node_connected(node_id).await {
            return Err("节点未在线或控制通道未连接".to_string());
        }
        let request_id = format!("land-{}-{}", node_id, uuid::Uuid::new_v4().simple());
        let (tx, rx) = oneshot::channel();
        self.landing_waiters
            .write()
            .await
            .insert(request_id.clone(), (node_id, tx));

        let sent = self
            .send_to_node(
                node_id,
                WsServerMessage::LandingRequest {
                    request_id: request_id.clone(),
                    action,
                },
            )
            .await;
        if !sent {
            self.landing_waiters.write().await.remove(&request_id);
            return Err("控制通道发送落地协议指令失败".to_string());
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(_)) => Err("节点执行落地操作过程中断开了连接".to_string()),
            Err(_) => {
                self.landing_waiters.write().await.remove(&request_id);
                Err("节点响应落地操作超时（若节点版本低于 v1.5.0，请先到节点管理点击「一键远程升级」）".to_string())
            }
        }
    }

    pub async fn should_auto_apply_tcp_tuning(
        &self,
        node_id: i64,
        cfg: &TcpTuningConfig,
    ) -> bool {
        let mut guard = self.tcp_auto_apply_guard.write().await;
        let now = Instant::now();
        if let Some((prev_cfg, last_try)) = guard.get(&node_id) {
            if prev_cfg == cfg && now.duration_since(*last_try) < Duration::from_secs(300) {
                return false;
            }
        }
        guard.insert(node_id, (cfg.clone(), now));
        true
    }

    pub async fn request_tcp_tuning(
        &self,
        node_id: i64,
        tuning: TcpTuningConfig,
        timeout: Duration,
    ) -> Result<TcpTuningResult, String> {
        if !self.is_node_connected(node_id).await {
            return Err("节点未在线或控制通道未连接".to_string());
        }
        let request_id = format!("tcp-{}-{}", node_id, uuid::Uuid::new_v4().simple());
        let (tx, rx) = oneshot::channel();
        self.tcp_tuning_waiters
            .write()
            .await
            .insert(request_id.clone(), (node_id, tx));

        let sent = self
            .send_to_node(
                node_id,
                WsServerMessage::ApplyTcpTuning {
                    request_id: request_id.clone(),
                    tuning,
                },
            )
            .await;
        if !sent {
            self.tcp_tuning_waiters.write().await.remove(&request_id);
            return Err("控制通道发送 TCP 调优指令失败".to_string());
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(_)) => Err("节点执行 TCP 调优过程中断开了连接".to_string()),
            Err(_) => {
                self.tcp_tuning_waiters.write().await.remove(&request_id);
                Err("节点响应 TCP 调优超时（若节点版本低于 v1.7.0，请先到节点管理点击「一键远程升级」）".to_string())
            }
        }
    }
}
