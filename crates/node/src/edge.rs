use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::{Buf, Bytes};
use conduit_deck_shared::protocol::{
    EdgeSiteTrafficDelta, NodeEdgeCertBundle, NodeEdgeConfig, NodeEdgeRoute, NodeEdgeStatus,
};
use dashmap::DashMap;
use http::header::{
    AUTHORIZATION, CONNECTION, CONTENT_TYPE, HOST, LOCATION, PROXY_AUTHENTICATE,
    PROXY_AUTHORIZATION, RETRY_AFTER, SET_COOKIE, TE, TRAILER, TRANSFER_ENCODING, UPGRADE,
    WWW_AUTHENTICATE,
};
use http::{HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode, Uri};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::service::service_fn;
use hyper_rustls::{FixedServerNameResolver, HttpsConnector};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoServerBuilder;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, ServerConfig, SignatureScheme};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;

use crate::config::NodeConfig;
use crate::edge_waf::{CompiledSiteWaf, EdgeWafEngine, WafDecision};

type ProxyBody = BoxBody<Bytes, hyper::Error>;
type ProxyClient = Client<HttpsConnector<HttpConnector>, ProxyBody>;

const HEADER_X_FORWARDED_FOR: &str = "x-forwarded-for";
const HEADER_X_REAL_IP: &str = "x-real-ip";
const HEADER_X_FORWARDED_PROTO: &str = "x-forwarded-proto";
const MAX_SNI_CLIENTS: usize = 256;

#[derive(Default)]
struct CertStore {
    exact: HashMap<String, Arc<CertifiedKey>>,
    wildcards: HashMap<String, Arc<CertifiedKey>>,
    fallback: Option<Arc<CertifiedKey>>,
    bundle_count: usize,
}

#[derive(Default)]
pub struct DynamicSniResolver {
    store: RwLock<CertStore>,
}

impl std::fmt::Debug for DynamicSniResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.store.read().map(|s| s.bundle_count).unwrap_or(0);
        f.debug_struct("DynamicSniResolver")
            .field("bundle_count", &count)
            .finish()
    }
}

impl DynamicSniResolver {
    pub fn reload(&self, bundles: &[NodeEdgeCertBundle]) -> (u32, Option<String>) {
        let mut next = CertStore::default();
        let mut first_err: Option<String> = None;

        for bundle in bundles {
            let certs: Vec<CertificateDer<'static>> =
                CertificateDer::pem_slice_iter(bundle.cert_pem.as_bytes())
                    .filter_map(|res| res.ok())
                    .collect();
            if certs.is_empty() {
                if first_err.is_none() {
                    first_err = Some(format!(
                        "证书 {:?} 解析失败（无有效 CERTIFICATE PEM）",
                        bundle.domains
                    ));
                }
                continue;
            }
            let key_der = match PrivateKeyDer::from_pem_slice(bundle.key_pem.as_bytes()) {
                Ok(k) => k,
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(format!("私钥 {:?} 解析失败: {e}", bundle.domains));
                    }
                    continue;
                }
            };
            let signing_key = match rustls::crypto::ring::sign::any_supported_type(&key_der) {
                Ok(sk) => sk,
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(format!("不支持的私钥类型 {:?}: {e}", bundle.domains));
                    }
                    continue;
                }
            };
            let certified = Arc::new(CertifiedKey::new(certs, signing_key));
            if next.fallback.is_none() {
                next.fallback = Some(Arc::clone(&certified));
            }
            for raw in &bundle.domains {
                let norm = raw.trim().trim_end_matches('.').to_ascii_lowercase();
                if norm.is_empty() {
                    continue;
                }
                if let Some(base) = norm.strip_prefix("*.") {
                    next.wildcards
                        .insert(base.to_string(), Arc::clone(&certified));
                } else {
                    next.exact.insert(norm, Arc::clone(&certified));
                }
            }
            next.bundle_count += 1;
        }

        let loaded = next.bundle_count as u32;
        if let Ok(mut guard) = self.store.write() {
            *guard = next;
        }
        (loaded, first_err)
    }
}

impl ResolvesServerCert for DynamicSniResolver {
    fn resolve(&self, client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let store = self.store.read().ok()?;
        let sni = client_hello
            .server_name()
            .map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase());
        if let Some(host) = sni {
            if let Some(cert) = store.exact.get(&host) {
                return Some(Arc::clone(cert));
            }
            if let Some((_, parent)) = host.split_once('.') {
                if let Some(cert) = store.wildcards.get(parent) {
                    return Some(Arc::clone(cert));
                }
            }
        }
        store.fallback.as_ref().map(Arc::clone)
    }
}

#[derive(Default)]
struct EdgeRoutingTable {
    exact: HashMap<String, (Arc<NodeEdgeRoute>, Arc<CompiledSiteWaf>)>,
    wildcards: HashMap<String, (Arc<NodeEdgeRoute>, Arc<CompiledSiteWaf>)>,
    route_count: u32,
}

impl EdgeRoutingTable {
    fn from_routes(routes: &[NodeEdgeRoute]) -> Self {
        let mut table = Self::default();
        for route in routes {
            let shared = Arc::new(route.clone());
            let waf = Arc::new(CompiledSiteWaf::compile(
                route.site_id,
                &route.waf,
                &route.pow_secret,
            ));
            for raw in &route.domains {
                let norm = raw.trim().trim_end_matches('.').to_ascii_lowercase();
                if norm.is_empty() {
                    continue;
                }
                if let Some(base) = norm.strip_prefix("*.") {
                    table
                        .wildcards
                        .insert(base.to_string(), (Arc::clone(&shared), Arc::clone(&waf)));
                } else {
                    table
                        .exact
                        .insert(norm, (Arc::clone(&shared), Arc::clone(&waf)));
                }
            }
            table.route_count += 1;
        }
        table
    }

    fn lookup(&self, host: &str) -> Option<(Arc<NodeEdgeRoute>, Arc<CompiledSiteWaf>)> {
        let norm = normalize_host(host);
        if norm.is_empty() {
            return None;
        }
        if let Some(r) = self.exact.get(&norm) {
            return Some((Arc::clone(&r.0), Arc::clone(&r.1)));
        }
        if let Some((_, parent)) = norm.split_once('.') {
            if let Some(r) = self.wildcards.get(parent) {
                return Some((Arc::clone(&r.0), Arc::clone(&r.1)));
            }
        }
        None
    }
}

#[derive(Default)]
struct SiteCounters {
    requests: AtomicU64,
    bytes_in: Arc<AtomicU64>,
    bytes_out: Arc<AtomicU64>,
    status_2xx: AtomicU64,
    status_4xx: AtomicU64,
    status_5xx: AtomicU64,
    waf_blocked: AtomicU64,
    waf_challenged: AtomicU64,
    waf_observed: AtomicU64,
}

impl SiteCounters {
    fn new() -> Self {
        Self {
            requests: AtomicU64::new(0),
            bytes_in: Arc::new(AtomicU64::new(0)),
            bytes_out: Arc::new(AtomicU64::new(0)),
            status_2xx: AtomicU64::new(0),
            status_4xx: AtomicU64::new(0),
            status_5xx: AtomicU64::new(0),
            waf_blocked: AtomicU64::new(0),
            waf_challenged: AtomicU64::new(0),
            waf_observed: AtomicU64::new(0),
        }
    }
}

#[derive(Default)]
struct EdgeMetricsStore {
    sites: RwLock<HashMap<i64, Arc<SiteCounters>>>,
}

impl EdgeMetricsStore {
    fn counters_for(&self, site_id: i64) -> Arc<SiteCounters> {
        if let Ok(guard) = self.sites.read() {
            if let Some(c) = guard.get(&site_id) {
                return Arc::clone(c);
            }
        }
        if let Ok(mut guard) = self.sites.write() {
            return Arc::clone(
                guard
                    .entry(site_id)
                    .or_insert_with(|| Arc::new(SiteCounters::new())),
            );
        }
        Arc::new(SiteCounters::new())
    }

    fn drain_deltas(&self) -> Vec<EdgeSiteTrafficDelta> {
        let mut out = Vec::new();
        let snapshot: Vec<(i64, Arc<SiteCounters>)> = match self.sites.read() {
            Ok(guard) => guard.iter().map(|(&id, c)| (id, Arc::clone(c))).collect(),
            Err(_) => return out,
        };
        for (site_id, c) in snapshot {
            let requests = c.requests.swap(0, Ordering::Relaxed);
            let bytes_in = c.bytes_in.swap(0, Ordering::Relaxed);
            let bytes_out = c.bytes_out.swap(0, Ordering::Relaxed);
            let status_2xx = c.status_2xx.swap(0, Ordering::Relaxed);
            let status_4xx = c.status_4xx.swap(0, Ordering::Relaxed);
            let status_5xx = c.status_5xx.swap(0, Ordering::Relaxed);
            let waf_blocked = c.waf_blocked.swap(0, Ordering::Relaxed);
            let waf_challenged = c.waf_challenged.swap(0, Ordering::Relaxed);
            let waf_observed = c.waf_observed.swap(0, Ordering::Relaxed);
            if requests > 0
                || bytes_in > 0
                || bytes_out > 0
                || status_2xx > 0
                || status_4xx > 0
                || status_5xx > 0
                || waf_blocked > 0
                || waf_challenged > 0
                || waf_observed > 0
            {
                out.push(EdgeSiteTrafficDelta {
                    site_id,
                    requests,
                    bytes_in,
                    bytes_out,
                    status_2xx,
                    status_4xx,
                    status_5xx,
                    waf_blocked,
                    waf_challenged,
                    waf_observed,
                });
            }
        }
        out
    }
}

struct CountingBody<B> {
    inner: B,
    counter: Arc<AtomicU64>,
}

impl<B> Body for CountingBody<B>
where
    B: Body + Unpin,
    B::Data: Buf,
{
    type Data = B::Data;
    type Error = B::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let res = Pin::new(&mut self.inner).poll_frame(cx);
        if let Poll::Ready(Some(Ok(ref frame))) = res {
            if let Some(data) = frame.data_ref() {
                self.counter
                    .fetch_add(data.remaining() as u64, Ordering::Relaxed);
            }
        }
        res
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.inner.size_hint()
    }
}

#[derive(Debug)]
struct NoCertificateVerification(Arc<CryptoProvider>);

impl ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn resolve_origin_sni_override(
    upstream_uri: &Uri,
    origin_host_header: &str,
    preserve_host: bool,
    raw_host: &str,
) -> Option<String> {
    if upstream_uri.scheme_str() != Some("https") {
        return None;
    }
    let uri_host = normalize_host(upstream_uri.host().unwrap_or(""));
    let cand = if !origin_host_header.trim().is_empty() {
        normalize_host(origin_host_header)
    } else if preserve_host && !raw_host.is_empty() {
        normalize_host(raw_host)
    } else {
        return None;
    };
    if cand.is_empty() || cand == uri_host {
        return None;
    }
    match ServerName::try_from(cand.clone()) {
        Ok(ServerName::DnsName(_)) => Some(cand),
        _ => None,
    }
}

fn build_proxy_client(
    insecure_tls: bool,
    http2: bool,
    sni_override: Option<ServerName<'static>>,
) -> ProxyClient {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_cfg = if insecure_tls {
        ClientConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()
            .expect("ring protocol versions")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoCertificateVerification(provider)))
            .with_no_client_auth()
    } else {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("ring protocol versions")
            .with_root_certificates(roots)
            .with_no_client_auth()
    };

    let mut http = HttpConnector::new();
    http.enforce_http(false);
    http.set_nodelay(true);
    http.set_connect_timeout(Some(Duration::from_secs(10)));

    let mut builder = hyper_rustls::HttpsConnectorBuilder::new()
        .with_tls_config(tls_cfg)
        .https_or_http();
    if let Some(name) = sni_override {
        builder = builder.with_server_name_resolver(FixedServerNameResolver::new(name));
    }
    let builder = builder.enable_http1();
    let connector = if http2 {
        builder.enable_http2().wrap_connector(http)
    } else {
        builder.wrap_connector(http)
    };

    Client::builder(TokioExecutor::new())
        .pool_idle_timeout(Duration::from_secs(60))
        .build(connector)
}

struct SharedEdgeContext {
    routes: RwLock<EdgeRoutingTable>,
    sni: Arc<DynamicSniResolver>,
    metrics: EdgeMetricsStore,
    waf: EdgeWafEngine,
    https_port: AtomicU64,
    client_verified: ProxyClient,
    client_insecure: ProxyClient,
    ws_client_verified: ProxyClient,
    ws_client_insecure: ProxyClient,
    sni_clients: DashMap<(String, bool, bool), ProxyClient>,
    http_listening: AtomicBool,
    https_listening: AtomicBool,
    loaded_certs: AtomicU64,
    last_error: RwLock<Option<String>>,
}

impl SharedEdgeContext {
    fn new(sni: Arc<DynamicSniResolver>) -> Self {
        Self {
            routes: RwLock::new(EdgeRoutingTable::default()),
            sni,
            metrics: EdgeMetricsStore::default(),
            waf: EdgeWafEngine::new(),
            https_port: AtomicU64::new(443),
            client_verified: build_proxy_client(false, true, None),
            client_insecure: build_proxy_client(true, true, None),
            ws_client_verified: build_proxy_client(false, false, None),
            ws_client_insecure: build_proxy_client(true, false, None),
            sni_clients: DashMap::new(),
            http_listening: AtomicBool::new(false),
            https_listening: AtomicBool::new(false),
            loaded_certs: AtomicU64::new(0),
            last_error: RwLock::new(None),
        }
    }

    fn client_for(
        &self,
        sni_override: Option<String>,
        insecure_tls: bool,
        http2: bool,
    ) -> ProxyClient {
        if let Some(host) = sni_override {
            let key = (host.clone(), insecure_tls, http2);
            if let Some(existing) = self.sni_clients.get(&key) {
                return existing.clone();
            }
            if let Ok(server_name) = ServerName::try_from(host) {
                let built = build_proxy_client(insecure_tls, http2, Some(server_name));
                if self.sni_clients.len() >= MAX_SNI_CLIENTS {
                    self.sni_clients.clear();
                }
                self.sni_clients.insert(key, built.clone());
                return built;
            }
        }
        match (http2, insecure_tls) {
            (true, false) => self.client_verified.clone(),
            (true, true) => self.client_insecure.clone(),
            (false, false) => self.ws_client_verified.clone(),
            (false, true) => self.ws_client_insecure.clone(),
        }
    }

    fn set_error(&self, err: Option<String>) {
        if let Ok(mut guard) = self.last_error.write() {
            *guard = err;
        }
    }
}

pub struct EdgeManager {
    bind_ip: IpAddr,
    ctx: Arc<SharedEdgeContext>,
    tls_acceptor: TlsAcceptor,
    enabled: bool,
    bound_http_port: Option<u16>,
    bound_https_port: Option<u16>,
    http_task: Option<JoinHandle<()>>,
    https_task: Option<JoinHandle<()>>,
}

impl EdgeManager {
    pub fn new(cfg: &NodeConfig) -> Self {
        let bind_ip = cfg
            .listen_ipv4
            .trim()
            .parse::<IpAddr>()
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        Self::new_with_bind_ip(bind_ip)
    }

    pub fn new_with_bind_ip(bind_ip: IpAddr) -> Self {
        let sni = Arc::new(DynamicSniResolver::default());
        let mut tls_cfg = ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("ring server protocol versions")
        .with_no_client_auth()
        .with_cert_resolver(Arc::clone(&sni) as Arc<dyn ResolvesServerCert>);
        tls_cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        let tls_acceptor = TlsAcceptor::from(Arc::new(tls_cfg));

        Self {
            bind_ip,
            ctx: Arc::new(SharedEdgeContext::new(sni)),
            tls_acceptor,
            enabled: false,
            bound_http_port: None,
            bound_https_port: None,
            http_task: None,
            https_task: None,
        }
    }

    pub async fn apply_config(&mut self, cfg: Option<&NodeEdgeConfig>) {
        let Some(edge_cfg) = cfg else {
            self.stop_listeners();
            self.enabled = false;
            if let Ok(mut guard) = self.ctx.routes.write() {
                *guard = EdgeRoutingTable::default();
            }
            self.ctx.sni.reload(&[]);
            self.ctx.loaded_certs.store(0, Ordering::Relaxed);
            self.ctx.set_error(None);
            return;
        };

        self.enabled = true;
        let http_port = if edge_cfg.http_port == 0 {
            80
        } else {
            edge_cfg.http_port
        };
        let https_port = if edge_cfg.https_port == 0 {
            443
        } else {
            edge_cfg.https_port
        };

        let next_table = EdgeRoutingTable::from_routes(&edge_cfg.routes);
        if let Ok(mut guard) = self.ctx.routes.write() {
            *guard = next_table;
        }
        let (loaded_certs, cert_err) = self.ctx.sni.reload(&edge_cfg.certs);
        self.ctx.loaded_certs.store(loaded_certs as u64, Ordering::Relaxed);
        self.ctx.https_port.store(https_port as u64, Ordering::Relaxed);

        let mut errors = Vec::new();
        if let Some(e) = cert_err {
            errors.push(e);
        }

        if self.bound_http_port != Some(http_port) || self.http_task.is_none() {
            if let Some(h) = self.http_task.take() {
                h.abort();
            }
            self.ctx.http_listening.store(false, Ordering::Relaxed);
            let addr = SocketAddr::new(self.bind_ip, http_port);
            match TcpListener::bind(addr).await {
                Ok(listener) => {
                    let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(http_port);
                    self.bound_http_port = Some(http_port);
                    self.ctx.http_listening.store(true, Ordering::Relaxed);
                    tracing::info!("edge HTTP listener bound on {}", addr);
                    let ctx = Arc::clone(&self.ctx);
                    let _ = actual_port;
                    self.http_task = Some(tokio::spawn(run_http_listener(listener, ctx)));
                }
                Err(e) => {
                    self.bound_http_port = None;
                    let msg = format!("HTTP 端口 {addr} 绑定失败: {e}");
                    tracing::warn!("edge {}", msg);
                    errors.push(msg);
                }
            }
        }

        if self.bound_https_port != Some(https_port) || self.https_task.is_none() {
            if let Some(h) = self.https_task.take() {
                h.abort();
            }
            self.ctx.https_listening.store(false, Ordering::Relaxed);
            let addr = SocketAddr::new(self.bind_ip, https_port);
            match TcpListener::bind(addr).await {
                Ok(listener) => {
                    self.bound_https_port = Some(https_port);
                    self.ctx.https_listening.store(true, Ordering::Relaxed);
                    tracing::info!("edge HTTPS listener bound on {}", addr);
                    let ctx = Arc::clone(&self.ctx);
                    let acceptor = self.tls_acceptor.clone();
                    self.https_task = Some(tokio::spawn(run_https_listener(listener, acceptor, ctx)));
                }
                Err(e) => {
                    self.bound_https_port = None;
                    let msg = format!("HTTPS 端口 {addr} 绑定失败: {e}");
                    tracing::warn!("edge {}", msg);
                    errors.push(msg);
                }
            }
        }

        if errors.is_empty() {
            self.ctx.set_error(None);
        } else {
            self.ctx.set_error(Some(errors.join("; ")));
        }
    }

    pub fn snapshot_status(&self) -> Option<NodeEdgeStatus> {
        if !self.enabled {
            return None;
        }
        let http_listening = self.ctx.http_listening.load(Ordering::Relaxed);
        let https_listening = self.ctx.https_listening.load(Ordering::Relaxed);
        let active_routes = self.ctx.routes.read().map(|r| r.route_count).unwrap_or(0);
        let loaded_certs = self.ctx.loaded_certs.load(Ordering::Relaxed) as u32;
        let last_error = self.ctx.last_error.read().ok().and_then(|g| g.clone());
        let site_deltas = self.ctx.metrics.drain_deltas();
        let waf_events = self.ctx.waf.drain_events();

        Some(NodeEdgeStatus {
            running: http_listening || https_listening,
            http_listening,
            https_listening,
            active_routes,
            loaded_certs,
            last_error,
            site_deltas,
            waf_events,
        })
    }

    fn stop_listeners(&mut self) {
        if let Some(h) = self.http_task.take() {
            h.abort();
        }
        if let Some(h) = self.https_task.take() {
            h.abort();
        }
        self.bound_http_port = None;
        self.bound_https_port = None;
        self.ctx.http_listening.store(false, Ordering::Relaxed);
        self.ctx.https_listening.store(false, Ordering::Relaxed);
    }

    pub async fn shutdown(&mut self) {
        self.stop_listeners();
        self.enabled = false;
    }
}

async fn run_http_listener(listener: TcpListener, ctx: Arc<SharedEdgeContext>) {
    loop {
        let (stream, peer_addr) = match listener.accept().await {
            Ok(pair) => pair,
            Err(e) => {
                tracing::debug!("edge HTTP accept error: {}", e);
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let ctx_conn = Arc::clone(&ctx);
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let svc = service_fn(move |req| {
                handle_request(req, Arc::clone(&ctx_conn), peer_addr.ip(), false)
            });
            let _ = AutoServerBuilder::new(TokioExecutor::new())
                .serve_connection_with_upgrades(io, svc)
                .await;
        });
    }
}

async fn run_https_listener(
    listener: TcpListener,
    acceptor: TlsAcceptor,
    ctx: Arc<SharedEdgeContext>,
) {
    loop {
        let (stream, peer_addr) = match listener.accept().await {
            Ok(pair) => pair,
            Err(e) => {
                tracing::debug!("edge HTTPS accept error: {}", e);
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let acceptor_conn = acceptor.clone();
        let ctx_conn = Arc::clone(&ctx);
        tokio::spawn(async move {
            let tls_stream = match tokio::time::timeout(
                Duration::from_secs(10),
                acceptor_conn.accept(stream),
            )
            .await
            {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => {
                    tracing::debug!("edge TLS handshake error from {}: {}", peer_addr, e);
                    return;
                }
                Err(_) => return,
            };
            let io = TokioIo::new(tls_stream);
            let svc = service_fn(move |req| {
                handle_request(req, Arc::clone(&ctx_conn), peer_addr.ip(), true)
            });
            let _ = AutoServerBuilder::new(TokioExecutor::new())
                .serve_connection_with_upgrades(io, svc)
                .await;
        });
    }
}

fn normalize_host(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(bracketed) = trimmed.strip_prefix('[') {
        if let Some((ip, _)) = bracketed.split_once(']') {
            return ip.to_ascii_lowercase();
        }
    }
    let without_port = trimmed.split(':').next().unwrap_or(trimmed);
    without_port.trim_end_matches('.').to_ascii_lowercase()
}

fn extract_request_host(req: &Request<Incoming>) -> String {
    if let Some(val) = req.headers().get(HOST).and_then(|v| v.to_str().ok()) {
        if !val.trim().is_empty() {
            return val.trim().to_string();
        }
    }
    if let Some(auth) = req.uri().authority() {
        return auth.as_str().to_string();
    }
    String::new()
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    let has_upgrade = headers
        .get(UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let has_conn_upgrade = headers
        .get(CONNECTION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
        });
    has_upgrade && has_conn_upgrade
}

fn strip_hop_by_hop_headers(headers: &mut HeaderMap, preserve_ws: bool) {
    let extra_conn_headers: Vec<HeaderName> = if preserve_ws {
        Vec::new()
    } else {
        headers
            .get(CONNECTION)
            .and_then(|v| v.to_str().ok())
            .map(|v| {
                v.split(',')
                    .filter_map(|t| HeaderName::from_bytes(t.trim().as_bytes()).ok())
                    .collect()
            })
            .unwrap_or_default()
    };

    for h in extra_conn_headers {
        headers.remove(h);
    }

    let hop_headers: &[HeaderName] = if preserve_ws {
        &[
            PROXY_AUTHENTICATE,
            PROXY_AUTHORIZATION,
            TE,
            TRAILER,
            TRANSFER_ENCODING,
        ]
    } else {
        &[
            CONNECTION,
            PROXY_AUTHENTICATE,
            PROXY_AUTHORIZATION,
            TE,
            TRAILER,
            TRANSFER_ENCODING,
            UPGRADE,
        ]
    };
    for h in hop_headers {
        headers.remove(h);
    }
    headers.remove("keep-alive");
}

fn build_upstream_uri(origin_url: &str, req_uri: &Uri) -> Result<(Uri, String), String> {
    let origin: Uri = origin_url
        .trim()
        .parse()
        .map_err(|e| format!("无效源站地址 '{origin_url}': {e}"))?;
    let scheme = origin.scheme_str().unwrap_or("http");
    let authority = origin
        .authority()
        .ok_or_else(|| format!("源站地址缺少主机: '{origin_url}'"))?
        .to_string();

    let base_path = origin.path().trim_end_matches('/');
    let req_pq = req_uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let combined_path = if base_path.is_empty() || base_path == "/" {
        req_pq.to_string()
    } else if req_pq.starts_with('/') {
        format!("{base_path}{req_pq}")
    } else {
        format!("{base_path}/{req_pq}")
    };

    let full = format!("{scheme}://{authority}{combined_path}");
    let uri: Uri = full
        .parse()
        .map_err(|e| format!("构造上游 URI 失败 '{full}': {e}"))?;
    Ok((uri, authority))
}

fn simple_response(status: StatusCode, body: &'static str) -> Response<ProxyBody> {
    let mut resp = Response::new(
        Full::new(Bytes::from_static(body.as_bytes()))
            .map_err(|never| match never {})
            .boxed(),
    );
    *resp.status_mut() = status;
    resp
}

fn record_status(counters: &SiteCounters, status: StatusCode) {
    let code = status.as_u16();
    if (200..300).contains(&code) {
        counters.status_2xx.fetch_add(1, Ordering::Relaxed);
    } else if (400..500).contains(&code) {
        counters.status_4xx.fetch_add(1, Ordering::Relaxed);
    } else if code >= 500 {
        counters.status_5xx.fetch_add(1, Ordering::Relaxed);
    }
}

async fn handle_request(
    mut req: Request<Incoming>,
    ctx: Arc<SharedEdgeContext>,
    peer_ip: IpAddr,
    is_https: bool,
) -> Result<Response<ProxyBody>, hyper::Error> {
    let raw_host = extract_request_host(&req);
    let (route, compiled_waf) = match ctx.routes.read().ok().and_then(|t| t.lookup(&raw_host)) {
        Some(pair) => pair,
        None => return Ok(simple_response(StatusCode::NOT_FOUND, "Edge site not found\n")),
    };

    let counters = ctx.metrics.counters_for(route.site_id);
    counters.requests.fetch_add(1, Ordering::Relaxed);

    if !is_https && route.enable_https && route.force_https {
        let host_only = normalize_host(&raw_host);
        let https_port = ctx.https_port.load(Ordering::Relaxed);
        let authority = if https_port == 443 {
            host_only
        } else {
            format!("{host_only}:{https_port}")
        };
        let pq = req
            .uri()
            .path_and_query()
            .map(|p| p.as_str())
            .unwrap_or("/");
        let loc = format!("https://{authority}{pq}");
        let mut resp = Response::new(
            Full::new(Bytes::new())
                .map_err(|never| match never {})
                .boxed(),
        );
        *resp.status_mut() = StatusCode::MOVED_PERMANENTLY;
        if let Ok(val) = HeaderValue::from_str(&loc) {
            resp.headers_mut().insert(LOCATION, val);
        }
        return Ok(resp);
    }

    // Opt-in L7 WAF evaluation (no-op when disabled)
    let req_method = req.method().as_str().to_string();
    let req_pq = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str())
        .unwrap_or("/")
        .to_string();
    match ctx.waf.evaluate_request(
        &compiled_waf,
        peer_ip,
        &raw_host,
        &req_method,
        &req_pq,
        req.headers(),
    ) {
        WafDecision::Allow => {}
        WafDecision::Observe { .. } => {
            counters.waf_observed.fetch_add(1, Ordering::Relaxed);
        }
        WafDecision::Block {
            status,
            body,
            retry_after,
            ..
        } => {
            counters.waf_blocked.fetch_add(1, Ordering::Relaxed);
            record_status(&counters, status);
            let mut resp = simple_response(status, body);
            if let Some(secs) = retry_after {
                if let Ok(val) = HeaderValue::from_str(&secs.to_string()) {
                    resp.headers_mut().insert(RETRY_AFTER, val);
                }
            }
            return Ok(resp);
        }
        WafDecision::PowChallenge { html } => {
            counters.waf_challenged.fetch_add(1, Ordering::Relaxed);
            record_status(&counters, StatusCode::SERVICE_UNAVAILABLE);
            let mut resp = Response::new(
                Full::new(Bytes::from(html))
                    .map_err(|never| match never {})
                    .boxed(),
            );
            *resp.status_mut() = StatusCode::SERVICE_UNAVAILABLE;
            resp.headers_mut().insert(
                CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            return Ok(resp);
        }
        WafDecision::PowVerifyEndpoint => {
            let mut buf = Vec::new();
            let mut body_stream = req.into_body();
            while let Some(frame_res) = body_stream.frame().await {
                let Ok(frame) = frame_res else {
                    record_status(&counters, StatusCode::BAD_REQUEST);
                    return Ok(simple_response(StatusCode::BAD_REQUEST, "Bad body\n"));
                };
                if let Some(data) = frame.data_ref() {
                    if buf.len().saturating_add(data.len()) > 4096 {
                        record_status(&counters, StatusCode::PAYLOAD_TOO_LARGE);
                        return Ok(simple_response(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "PoW body too large\n",
                        ));
                    }
                    buf.extend_from_slice(data);
                }
            }
            match ctx
                .waf
                .verify_pow_submission(&compiled_waf, peer_ip, is_https, &buf)
            {
                Ok(set_cookie) => {
                    record_status(&counters, StatusCode::OK);
                    let mut resp = Response::new(
                        Full::new(Bytes::from_static(br#"{"ok":true}"#))
                            .map_err(|never| match never {})
                            .boxed(),
                    );
                    *resp.status_mut() = StatusCode::OK;
                    resp.headers_mut().insert(
                        CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    );
                    if let Ok(val) = HeaderValue::from_str(&set_cookie) {
                        resp.headers_mut().insert(SET_COOKIE, val);
                    }
                    return Ok(resp);
                }
                Err(_) => {
                    counters.waf_blocked.fetch_add(1, Ordering::Relaxed);
                    record_status(&counters, StatusCode::FORBIDDEN);
                    return Ok(simple_response(
                        StatusCode::FORBIDDEN,
                        "PoW verification failed\n",
                    ));
                }
            }
        }
    }

    if let Some(ref expected) = route.basic_auth_header {
        let supplied = req
            .headers()
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if supplied != expected {
            record_status(&counters, StatusCode::UNAUTHORIZED);
            let mut resp = simple_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
            resp.headers_mut().insert(
                WWW_AUTHENTICATE,
                HeaderValue::from_static("Basic realm=\"ConduitDeck Edge\""),
            );
            return Ok(resp);
        }
    }

    let (upstream_uri, upstream_authority) = match build_upstream_uri(&route.origin_url, req.uri())
    {
        Ok(pair) => pair,
        Err(e) => {
            tracing::warn!("edge route #{} bad origin: {}", route.site_id, e);
            record_status(&counters, StatusCode::BAD_GATEWAY);
            return Ok(simple_response(StatusCode::BAD_GATEWAY, "Bad origin URL\n"));
        }
    };

    let want_ws = route.enable_websocket && is_websocket_upgrade(req.headers());
    let client_upgrade = if want_ws {
        Some(hyper::upgrade::on(&mut req))
    } else {
        None
    };

    let sni_override = resolve_origin_sni_override(
        &upstream_uri,
        &route.origin_host_header,
        route.preserve_host,
        &raw_host,
    );

    let client_version = req.version();
    let (mut parts, body) = req.into_parts();
    parts.version = http::Version::HTTP_11;
    parts.uri = upstream_uri;
    strip_hop_by_hop_headers(&mut parts.headers, want_ws);

    let host_hdr = if !route.origin_host_header.trim().is_empty() {
        route.origin_host_header.trim().to_string()
    } else if route.preserve_host && !raw_host.is_empty() {
        raw_host
    } else {
        upstream_authority
    };
    if let Ok(val) = HeaderValue::from_str(&host_hdr) {
        parts.headers.insert(HOST, val);
    }

    let peer_str = peer_ip.to_string();
    let xff_val = match parts
        .headers
        .get(HEADER_X_FORWARDED_FOR)
        .and_then(|v| v.to_str().ok())
    {
        Some(prev) if !prev.trim().is_empty() => format!("{prev}, {peer_str}"),
        _ => peer_str.clone(),
    };
    if let Ok(val) = HeaderValue::from_str(&xff_val) {
        parts.headers.insert(HEADER_X_FORWARDED_FOR, val);
    }
    if let Ok(val) = HeaderValue::from_str(&peer_str) {
        parts.headers.insert(HEADER_X_REAL_IP, val);
    }
    parts.headers.insert(
        HEADER_X_FORWARDED_PROTO,
        HeaderValue::from_static(if is_https { "https" } else { "http" }),
    );

    let counting_req_body = CountingBody {
        inner: body,
        counter: Arc::clone(&counters.bytes_in),
    }
    .boxed();
    let upstream_req = Request::from_parts(parts, counting_req_body);

    let use_h2 = !want_ws && sni_override.is_none();
    let client = ctx.client_for(sni_override, route.origin_insecure_tls, use_h2);

    let upstream_resp = match client.request(upstream_req).await {
        Ok(r) => r,
        Err(e) => {
            tracing::debug!("edge upstream error for site #{}: {}", route.site_id, e);
            record_status(&counters, StatusCode::BAD_GATEWAY);
            return Ok(simple_response(
                StatusCode::BAD_GATEWAY,
                "Bad Gateway\n",
            ));
        }
    };

    let status = upstream_resp.status();
    record_status(&counters, status);

    if want_ws && status == StatusCode::SWITCHING_PROTOCOLS {
        let mut upstream_resp = upstream_resp;
        let upstream_upgrade = hyper::upgrade::on(&mut upstream_resp);
        let (mut resp_parts, _) = upstream_resp.into_parts();
        strip_hop_by_hop_headers(&mut resp_parts.headers, true);
        if let Some(client_up) = client_upgrade {
            let bytes_in = Arc::clone(&counters.bytes_in);
            let bytes_out = Arc::clone(&counters.bytes_out);
            tokio::spawn(async move {
                if let (Ok(c_io), Ok(u_io)) = (client_up.await, upstream_upgrade.await) {
                    let mut c = TokioIo::new(c_io);
                    let mut u = TokioIo::new(u_io);
                    if let Ok((up, down)) = tokio::io::copy_bidirectional(&mut c, &mut u).await {
                        bytes_in.fetch_add(up, Ordering::Relaxed);
                        bytes_out.fetch_add(down, Ordering::Relaxed);
                    }
                }
            });
        }
        return Ok(Response::from_parts(
            resp_parts,
            Full::new(Bytes::new())
                .map_err(|never| match never {})
                .boxed(),
        ));
    }

    let (mut resp_parts, resp_body) = upstream_resp.into_parts();
    resp_parts.version = client_version;
    strip_hop_by_hop_headers(&mut resp_parts.headers, false);
    let counting_resp_body = CountingBody {
        inner: resp_body,
        counter: Arc::clone(&counters.bytes_out),
    }
    .boxed();
    Ok(Response::from_parts(resp_parts, counting_resp_body))
}

#[allow(dead_code)]
fn _assert_tcp_stream_send(_: TcpStream) {}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn pick_free_port() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    }

    async fn spawn_mock_backend() -> (u16, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let svc = service_fn(|req: Request<Incoming>| async move {
                        let host = req
                            .headers()
                            .get(HOST)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let xff = req
                            .headers()
                            .get(HEADER_X_FORWARDED_FOR)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let body = format!("host={host};xff={xff};path={}", req.uri().path());
                        Ok::<_, hyper::Error>(Response::new(
                            Full::new(Bytes::from(body)).map_err(|n| match n {}).boxed(),
                        ))
                    });
                    let _ = AutoServerBuilder::new(TokioExecutor::new())
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });
        (port, task)
    }

    async fn send_raw_http(port: u16, req_text: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(req_text.as_bytes()).await.unwrap();
        let mut out = String::new();
        tokio::time::timeout(Duration::from_secs(5), s.read_to_string(&mut out))
            .await
            .expect("HTTP response timed out")
            .unwrap();
        out
    }

    #[tokio::test]
    async fn edge_proxy_routes_auth_redirects_hot_reloads_and_tracks_metrics() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let (backend_port, backend_task) = spawn_mock_backend().await;
        let http_port = pick_free_port().await;
        let https_port = pick_free_port().await;

        let mut mgr = EdgeManager::new_with_bind_ip(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let cfg = NodeEdgeConfig {
            http_port,
            https_port,
            certs: vec![],
            routes: vec![
                NodeEdgeRoute {
                    site_id: 1,
                    domains: vec!["app.example.test".into()],
                    origin_url: format!("http://127.0.0.1:{backend_port}"),
                    origin_host_header: "origin.internal".into(),
                    preserve_host: false,
                    origin_insecure_tls: false,
                    enable_https: false,
                    force_https: false,
                    enable_websocket: true,
                    basic_auth_header: None,
                    waf: conduit_deck_shared::models::EdgeWafConfig::default(),
                    pow_secret: String::new(),
                },
                NodeEdgeRoute {
                    site_id: 2,
                    domains: vec!["auth.example.test".into()],
                    origin_url: format!("http://127.0.0.1:{backend_port}"),
                    origin_host_header: String::new(),
                    preserve_host: true,
                    origin_insecure_tls: false,
                    enable_https: false,
                    force_https: false,
                    enable_websocket: false,
                    basic_auth_header: Some("Basic b3BzOnB3".into()),
                    waf: conduit_deck_shared::models::EdgeWafConfig::default(),
                    pow_secret: String::new(),
                },
                NodeEdgeRoute {
                    site_id: 3,
                    domains: vec!["redir.example.test".into()],
                    origin_url: format!("http://127.0.0.1:{backend_port}"),
                    origin_host_header: String::new(),
                    preserve_host: false,
                    origin_insecure_tls: false,
                    enable_https: true,
                    force_https: true,
                    enable_websocket: false,
                    basic_auth_header: None,
                    waf: conduit_deck_shared::models::EdgeWafConfig::default(),
                    pow_secret: String::new(),
                },
            ],
        };
        mgr.apply_config(Some(&cfg)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        // 1) Normal HTTP proxy + Host override + X-Forwarded-For
        let r1 = send_raw_http(
            http_port,
            "GET /hello HTTP/1.1\r\nHost: app.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r1.starts_with("HTTP/1.1 200 OK"), "unexpected r1: {r1}");
        assert!(r1.contains("host=origin.internal;xff=127.0.0.1;path=/hello"));

        // 2) Basic Auth 401 -> 200
        let r2_unauth = send_raw_http(
            http_port,
            "GET /secret HTTP/1.1\r\nHost: auth.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r2_unauth.starts_with("HTTP/1.1 401 Unauthorized"));
        let r2_ok = send_raw_http(
            http_port,
            "GET /secret HTTP/1.1\r\nHost: auth.example.test\r\nAuthorization: Basic b3BzOnB3\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r2_ok.starts_with("HTTP/1.1 200 OK"));
        assert!(r2_ok.contains("host=auth.example.test"));

        // 3) HTTP -> HTTPS 301 redirect
        let r3 = send_raw_http(
            http_port,
            "GET /go?x=1 HTTP/1.1\r\nHost: redir.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r3.starts_with("HTTP/1.1 301 Moved Permanently"));
        assert!(r3
            .to_ascii_lowercase()
            .contains(&format!("location: https://redir.example.test:{https_port}/go?x=1")));

        // 4) Metrics drain matches
        let st = mgr.snapshot_status().unwrap();
        assert!(st.http_listening);
        assert_eq!(st.active_routes, 3);
        let d1 = st.site_deltas.iter().find(|d| d.site_id == 1).unwrap();
        assert_eq!(d1.requests, 1);
        assert_eq!(d1.status_2xx, 1);
        assert!(d1.bytes_out > 0);
        let d2 = st.site_deltas.iter().find(|d| d.site_id == 2).unwrap();
        assert_eq!(d2.requests, 2);
        assert_eq!(d2.status_4xx, 1);
        assert_eq!(d2.status_2xx, 1);

        // 5) Hot reload route swap without listener restart
        let mut updated = cfg.clone();
        updated.routes.retain(|r| r.site_id == 1);
        updated.routes[0].domains = vec!["swapped.example.test".into()];
        mgr.apply_config(Some(&updated)).await;
        let r_old = send_raw_http(
            http_port,
            "GET / HTTP/1.1\r\nHost: app.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r_old.starts_with("HTTP/1.1 404 Not Found"));
        let r_new = send_raw_http(
            http_port,
            "GET /ok HTTP/1.1\r\nHost: swapped.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r_new.starts_with("HTTP/1.1 200 OK"));

        mgr.shutdown().await;
        backend_task.abort();
    }

    #[tokio::test]
    async fn edge_proxy_enforces_waf_block_and_observe_modes() {
        use conduit_deck_shared::models::{EdgeWafConfig, EdgeWafMode};

        let _ = rustls::crypto::ring::default_provider().install_default();
        let (backend_port, backend_task) = spawn_mock_backend().await;
        let http_port = pick_free_port().await;
        let https_port = pick_free_port().await;

        let mut mgr = EdgeManager::new_with_bind_ip(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let cfg = NodeEdgeConfig {
            http_port,
            https_port,
            certs: vec![],
            routes: vec![
                NodeEdgeRoute {
                    site_id: 10,
                    domains: vec!["waf.example.test".into()],
                    origin_url: format!("http://127.0.0.1:{backend_port}"),
                    origin_host_header: String::new(),
                    preserve_host: false,
                    origin_insecure_tls: false,
                    enable_https: false,
                    force_https: false,
                    enable_websocket: false,
                    basic_auth_header: None,
                    waf: EdgeWafConfig {
                        enabled: true,
                        mode: EdgeWafMode::Block,
                        block_sensitive_paths: true,
                        ..EdgeWafConfig::default()
                    },
                    pow_secret: String::new(),
                },
                NodeEdgeRoute {
                    site_id: 11,
                    domains: vec!["obs.example.test".into()],
                    origin_url: format!("http://127.0.0.1:{backend_port}"),
                    origin_host_header: String::new(),
                    preserve_host: false,
                    origin_insecure_tls: false,
                    enable_https: false,
                    force_https: false,
                    enable_websocket: false,
                    basic_auth_header: None,
                    waf: EdgeWafConfig {
                        enabled: true,
                        mode: EdgeWafMode::Observe,
                        block_sensitive_paths: true,
                        ..EdgeWafConfig::default()
                    },
                    pow_secret: String::new(),
                },
            ],
        };
        mgr.apply_config(Some(&cfg)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        let r_block = send_raw_http(
            http_port,
            "GET /.env HTTP/1.1\r\nHost: waf.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r_block.starts_with("HTTP/1.1 403 Forbidden"));

        let r_obs = send_raw_http(
            http_port,
            "GET /.env HTTP/1.1\r\nHost: obs.example.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(r_obs.starts_with("HTTP/1.1 200 OK"));

        let st = mgr.snapshot_status().unwrap();
        let d_block = st.site_deltas.iter().find(|d| d.site_id == 10).unwrap();
        assert_eq!(d_block.waf_blocked, 1);
        let d_obs = st.site_deltas.iter().find(|d| d.site_id == 11).unwrap();
        assert_eq!(d_obs.waf_observed, 1);
        assert_eq!(st.waf_events.len(), 2);
        assert_eq!(st.waf_events[0].rule, "sensitive_path");
        assert_eq!(st.waf_events[0].action, "block");
        assert_eq!(st.waf_events[1].action, "observe");

        mgr.shutdown().await;
        backend_task.abort();
    }

    #[test]
    fn resolve_origin_sni_override_handles_ip_and_domain_origins() {
        let http_uri: Uri = "http://193.227.109.112:8099/web/".parse().unwrap();
        assert_eq!(
            resolve_origin_sni_override(&http_uri, "emby.test", true, "emby.test"),
            None
        );

        let https_ip: Uri = "https://193.227.109.112:443/".parse().unwrap();
        assert_eq!(
            resolve_origin_sni_override(&https_ip, "", true, "EmbyDesign.com:443"),
            Some("embydesign.com".to_string())
        );
        assert_eq!(
            resolve_origin_sni_override(&https_ip, "origin.custom.test", true, "visitor.test"),
            Some("origin.custom.test".to_string())
        );
        assert_eq!(
            resolve_origin_sni_override(&https_ip, "", false, "visitor.test"),
            None
        );
        assert_eq!(
            resolve_origin_sni_override(&https_ip, "193.227.109.112", true, "visitor.test"),
            None
        );

        let https_dom: Uri = "https://emby.test:443/".parse().unwrap();
        assert_eq!(
            resolve_origin_sni_override(&https_dom, "emby.test", true, "emby.test"),
            None
        );
        assert_eq!(
            resolve_origin_sni_override(&https_dom, "vhost.test", true, "emby.test"),
            Some("vhost.test".to_string())
        );
    }

    #[derive(Debug)]
    struct StrictSniResolver {
        expected_sni: String,
        cert: Arc<CertifiedKey>,
    }

    impl ResolvesServerCert for StrictSniResolver {
        fn resolve(&self, client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
            let sni = client_hello
                .server_name()
                .map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase());
            if sni.as_deref() == Some(self.expected_sni.as_str()) {
                Some(Arc::clone(&self.cert))
            } else {
                None
            }
        }
    }

    #[tokio::test]
    async fn edge_proxy_sends_sni_override_to_https_ip_origin() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let tmp = std::env::temp_dir();
        let tag = format!("cd_edge_sni_{}", std::process::id());
        let cert_path = tmp.join(format!("{tag}.crt"));
        let key_path = tmp.join(format!("{tag}.key"));
        let status = std::process::Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-keyout",
                key_path.to_str().unwrap(),
                "-out",
                cert_path.to_str().unwrap(),
                "-days",
                "1",
                "-subj",
                "/CN=emby.test",
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .expect("openssl required for TLS SNI test");
        assert!(status.success(), "openssl cert generation failed");

        let cert_pem = std::fs::read(&cert_path).unwrap();
        let key_pem = std::fs::read(&key_path).unwrap();
        let _ = std::fs::remove_file(&cert_path);
        let _ = std::fs::remove_file(&key_path);

        let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(&cert_pem)
            .map(|r| r.unwrap())
            .collect();
        let key_der = PrivateKeyDer::from_pem_slice(&key_pem).unwrap();
        let signing_key = rustls::crypto::ring::sign::any_supported_type(&key_der).unwrap();
        let certified = Arc::new(CertifiedKey::new(certs, signing_key));

        let mut server_cfg = ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(StrictSniResolver {
            expected_sni: "emby.test".into(),
            cert: certified,
        }));
        server_cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        let acceptor = TlsAcceptor::from(Arc::new(server_cfg));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_port = listener.local_addr().unwrap().port();
        let backend_task = tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else {
                    break;
                };
                let acc = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(tls) = acc.accept(tcp).await else {
                        return;
                    };
                    let sni_seen = tls
                        .get_ref()
                        .1
                        .server_name()
                        .unwrap_or("")
                        .to_string();
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let sni_seen = sni_seen.clone();
                        async move {
                            let host = req
                                .headers()
                                .get(HOST)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            let body = format!("sni={sni_seen};host={host};path={}", req.uri().path());
                            Ok::<_, hyper::Error>(Response::new(
                                Full::new(Bytes::from(body)).map_err(|n| match n {}).boxed(),
                            ))
                        }
                    });
                    let _ = AutoServerBuilder::new(TokioExecutor::new())
                        .serve_connection(TokioIo::new(tls), svc)
                        .await;
                });
            }
        });

        let http_port = pick_free_port().await;
        let https_port = pick_free_port().await;
        let mut mgr = EdgeManager::new_with_bind_ip(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let cfg = NodeEdgeConfig {
            http_port,
            https_port,
            certs: vec![],
            routes: vec![NodeEdgeRoute {
                site_id: 99,
                domains: vec!["emby.test".into()],
                origin_url: format!("https://127.0.0.1:{backend_port}"),
                origin_host_header: String::new(),
                preserve_host: true,
                origin_insecure_tls: true,
                enable_https: false,
                force_https: false,
                enable_websocket: false,
                basic_auth_header: None,
                waf: conduit_deck_shared::models::EdgeWafConfig::default(),
                pow_secret: String::new(),
            }],
        };
        mgr.apply_config(Some(&cfg)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        let resp = send_raw_http(
            http_port,
            "GET /ping HTTP/1.1\r\nHost: emby.test\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "unexpected resp: {resp}");
        assert!(
            resp.contains("sni=emby.test;host=emby.test;path=/ping"),
            "unexpected body: {resp}"
        );

        mgr.shutdown().await;
        backend_task.abort();
    }

    #[tokio::test]
    async fn edge_proxy_downgrades_http2_client_to_http1_origin() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let (backend_port, backend_task) = spawn_mock_backend().await;
        let http_port = pick_free_port().await;
        let https_port = pick_free_port().await;

        let mut mgr = EdgeManager::new_with_bind_ip(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let cfg = NodeEdgeConfig {
            http_port,
            https_port,
            certs: vec![],
            routes: vec![NodeEdgeRoute {
                site_id: 100,
                domains: vec!["h2.example.test".into()],
                origin_url: format!("http://127.0.0.1:{backend_port}"),
                origin_host_header: String::new(),
                preserve_host: true,
                origin_insecure_tls: false,
                enable_https: false,
                force_https: false,
                enable_websocket: false,
                basic_auth_header: None,
                waf: conduit_deck_shared::models::EdgeWafConfig::default(),
                pow_secret: String::new(),
            }],
        };
        mgr.apply_config(Some(&cfg)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        let h2_client: Client<HttpConnector, Full<Bytes>> =
            Client::builder(TokioExecutor::new())
                .http2_only(true)
                .build(HttpConnector::new());
        let req = Request::builder()
            .version(http::Version::HTTP_2)
            .uri(format!("http://127.0.0.1:{http_port}/h2check"))
            .header(HOST, "h2.example.test")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = h2_client.request(req).await.expect("h2 request succeeded");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("host=h2.example.test;xff=127.0.0.1;path=/h2check"),
            "unexpected body: {text}"
        );

        mgr.shutdown().await;
        backend_task.abort();
    }
}
