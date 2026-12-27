//! Axum 0.8 HTTP REST API、WebSocket 实时通道与内嵌 PWA 静态资源服务。
//!
//! 严格实现 `docs/PROTOCOL.md` 第 2、3 节全部路由与安全语义。

use std::collections::{HashSet, VecDeque};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequestParts, Multipart, Path, Query, Request, State,
};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufWriter, ReadBuf, Take};
use tokio_util::io::ReaderStream;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{Any, CorsLayer};

use crate::engine::{QDropEngine, ThumbFlight, ThumbResult, THUMB_WIDTH_BUCKETS, WsConnectionAuth};
use crate::sanitize::{
    allocate_unique_timestamped_path, build_content_disposition, constant_time_eq,
    generate_short_id, generate_token, is_active_dangerous_type, is_inline_previewable,
    is_thumbnailable_image, now_millis, parse_cookie_value, sanitize_file_name,
};
use crate::streaming_zip::{stream_zip_to_writer, ZipSourceEntry};
use crate::types::{
    AccessMode, AddTextRequest, AddWatcherRequest, ApiErrorBody, CollabUpdateRequest,
    DevInstallRequest, DevicePlatform, HealthResponse, HistoryQuery, HistoryRecord, ItemKind,
    PinAuthRequest, PinAuthResponse, PingPongPayload, SendToPeerRequest, SessionInfo, ToastLevel,
    ToggleWatcherRequest, TransferDirection, TransferProgressEvent, TransferStatus, WsClientEvent,
    WsServerEvent,
};
use crate::{WebAssets, CORE_VERSION};

const COOKIE_TOKEN_NAME: &str = "qdrop_token";
const COOKIE_PIN_SESSION_NAME: &str = "qdrop_pin_session";
const UPLOAD_CHUNK_NOTIFY_INTERVAL_MS: i64 = 80;
const STREAM_BUF_SIZE: usize = 256 * 1024;
const MAX_THUMB_DIMENSION: u32 = 24_000;
const THUMB_CACHE_CONTROL: &str = "private, max-age=31536000, immutable";
const STATIC_IMMUTABLE_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";

fn etag_matches(if_none_match: Option<&str>, etag: &str) -> bool {
    let Some(header_val) = if_none_match else {
        return false;
    };
    let trimmed_etag = etag.trim();
    let target = trimmed_etag.strip_prefix("W/").unwrap_or(trimmed_etag).trim();
    for part in header_val.split(',') {
        let candidate = part.trim();
        if candidate == "*" {
            return true;
        }
        let norm = candidate.strip_prefix("W/").unwrap_or(candidate).trim();
        if norm == target {
            return true;
        }
    }
    false
}

fn metadata_mtime_ms(meta: &std::fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 构建完整 Axum 路由（含 CORS、无限流式上传体大小、WebSocket 与 PWA 回落）。
pub fn build_router(engine: QDropEngine) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    // 仅对 JSON API 与内嵌静态资源启用 pure-Rust gzip 压缩；
    // 绝不包裹 /files/、/thumbs/、/api/bundle.zip、/ws，避免二次压缩与破坏 Range/Content-Length。
    let compressed_routes = Router::new()
        // 公开与鉴权
        .route("/api/health", get(api_health))
        .route("/api/session", get(api_session))
        .route("/api/auth/pin", post(api_auth_pin))
        // 房间条目
        .route(
            "/api/items",
            get(api_list_items).delete(api_clear_items),
        )
        .route("/api/items/{id}", delete(api_delete_item))
        .route("/api/items/text", post(api_add_text))
        .route(
            "/api/upload",
            post(api_upload).layer(DefaultBodyLimit::disable()),
        )
        // 协作文档
        .route("/api/collab", get(api_get_collab).put(api_put_collab))
        // 历史记录
        .route(
            "/api/history",
            get(api_get_history).delete(api_clear_history),
        )
        .route("/api/history/{id}", delete(api_delete_history_item))
        // 局域网节点
        .route("/api/peers", get(api_list_peers))
        .route("/api/peers/send", post(api_send_to_peer))
        .route(
            "/api/peer/drop",
            post(api_peer_drop).layer(DefaultBodyLimit::disable()),
        )
        // DevDrop
        .route("/api/dev/devices", get(api_dev_devices))
        .route("/api/dev/install", post(api_dev_install))
        .route(
            "/api/dev/watchers",
            get(api_dev_list_watchers).post(api_dev_add_watcher),
        )
        .route(
            "/api/dev/watchers/{id}",
            delete(api_dev_remove_watcher).patch(api_dev_toggle_watcher),
        )
        // 静态 PWA 资源回落
        .fallback(static_fallback)
        .layer(CompressionLayer::new());

    Router::new()
        // 文件下载 / 预览 / 缩略图 / 流式打包 / WebSocket（跳过 gzip）
        .route("/files/{id}", get(api_get_file))
        .route("/thumbs/{id}", get(api_get_thumb))
        .route("/api/bundle.zip", get(api_bundle_zip))
        .route("/ws", get(api_ws))
        .merge(compressed_routes)
        .layer(middleware::from_fn(add_security_headers))
        .layer(cors)
        .with_state(engine)
}

async fn add_security_headers(req: Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    resp.headers_mut()
        .entry(header::REFERRER_POLICY)
        .or_insert_with(|| HeaderValue::from_static("no-referrer"));
    resp
}

/// 可选客户端地址提取器：真实服务走 `into_make_service_with_connect_info`，
/// 同时兼容未注入 `ConnectInfo` 的单元测试 router。
struct MaybeConnectInfo(Option<SocketAddr>);

impl<S: Send + Sync> FromRequestParts<S> for MaybeConnectInfo {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let addr = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0);
        Ok(Self(addr))
    }
}

/// 判断来源 IP 是否为回环或局域网私有地址（兼容 IPv4-mapped IPv6）。
pub fn is_lan_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                // CGNAT / Tailscale 局域网段 100.64.0.0/10
                || (o[0] == 100 && (64..=127).contains(&o[1]))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_lan_or_loopback_ip(IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                // fc00::/7 (ULA)
                || (seg0 & 0xfe00) == 0xfc00
                // fe80::/10 (link-local)
                || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

// ============================================================================
// 通用错误响应与鉴权辅助
// ============================================================================

fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(ApiErrorBody {
            code: code.to_string(),
            message: message.into(),
        }),
    )
        .into_response()
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenQuery {
    #[serde(alias = "t")]
    t: Option<String>,
    #[serde(alias = "pin_session", alias = "pinSession")]
    pin_session: Option<String>,
}

struct AuthOutcome {
    pin_verified: bool,
    is_host_session: bool,
    presented_token: Option<String>,
    presented_pin_session: Option<String>,
    set_token_cookie: Option<String>,
}

fn extract_bearer_or_header(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = auth.trim();
        if let Some(rest) = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
        {
            let tok = rest.trim();
            if !tok.is_empty() {
                return Some(tok.to_string());
            }
        }
    }
    headers
        .get("x-qdrop-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_pin_session_token(headers: &HeaderMap, query_pin_session: Option<&str>) -> Option<String> {
    if let Some(q) = query_pin_session.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(q.to_string());
    }
    if let Some(h) = headers
        .get("x-qdrop-pin-session")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(h.to_string());
    }
    if let Some(cookie) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        if let Some(v) = parse_cookie_value(cookie, COOKIE_PIN_SESSION_NAME) {
            return Some(v);
        }
    }
    None
}

fn extract_token_cookie(headers: &HeaderMap) -> Option<String> {
    let cookie = headers.get(header::COOKIE).and_then(|v| v.to_str().ok())?;
    parse_cookie_value(cookie, COOKIE_TOKEN_NAME)
}

/// 校验 Token（优先级：Query `?t=` → Header → Cookie）与 PIN 会话状态。
fn check_auth(
    engine: &QDropEngine,
    headers: &HeaderMap,
    query_token: Option<&str>,
    query_pin_session: Option<&str>,
    require_pin_if_enabled: bool,
    require_write: bool,
) -> Result<AuthOutcome, Response> {
    let sec = engine.security_config();

    let header_tok = extract_bearer_or_header(headers);
    let cookie_tok = extract_token_cookie(headers);
    let query_tok = query_token.map(str::trim).filter(|s| !s.is_empty());
    let pin_sess_tok = extract_pin_session_token(headers, query_pin_session);

    // 桌面宿主机专属免 PIN 会话（Cookie / Header / Query / Bearer 任一命中即放行）
    let is_host_session = pin_sess_tok
        .as_deref()
        .map(|t| engine.is_host_pin_session(t))
        .unwrap_or(false)
        || header_tok
            .as_deref()
            .map(|t| engine.is_host_pin_session(t))
            .unwrap_or(false);

    // 如果 Bearer / Header 里传的是已签发的 pin sessionToken，也视为已通过 Token + PIN
    let bearer_is_pin_session = is_host_session
        || header_tok
            .as_deref()
            .map(|t| engine.is_valid_pin_session(t))
            .unwrap_or(false);

    let mut set_token_cookie: Option<String> = None;
    let mut matched_token: Option<String> = None;

    if sec.token_enabled && !sec.token.is_empty() {
        let mut token_ok = bearer_is_pin_session;

        if !token_ok {
            if let Some(qt) = query_tok {
                if constant_time_eq(qt, &sec.token) {
                    token_ok = true;
                    matched_token = Some(qt.to_string());
                    set_token_cookie = Some(qt.to_string());
                }
            }
        }
        if !token_ok {
            if let Some(ht) = header_tok.as_deref() {
                if constant_time_eq(ht, &sec.token) {
                    token_ok = true;
                    matched_token = Some(ht.to_string());
                }
            }
        }
        if !token_ok {
            if let Some(ct) = cookie_tok.as_deref() {
                if constant_time_eq(ct, &sec.token) {
                    token_ok = true;
                    matched_token = Some(ct.to_string());
                }
            }
        }

        if !token_ok {
            return Err(api_error(
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                "需要有效的访问令牌",
            ));
        }
    } else if let Some(qt) = query_tok {
        set_token_cookie = Some(qt.to_string());
        matched_token = Some(qt.to_string());
    }

    let pin_verified = if !sec.require_pin || is_host_session {
        true
    } else {
        bearer_is_pin_session
            || pin_sess_tok
                .as_deref()
                .map(|t| engine.is_valid_pin_session(t))
                .unwrap_or(false)
    };

    if require_pin_if_enabled && sec.require_pin && !pin_verified {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "PIN_REQUIRED",
            "需要输入 PIN 码解锁房间",
        ));
    }

    if require_write && sec.access_mode == AccessMode::ReadOnly {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_READ_ONLY",
            "当前房间为只读模式",
        ));
    }

    let presented_pin_session = if bearer_is_pin_session {
        pin_sess_tok.or(header_tok)
    } else {
        pin_sess_tok
    };

    Ok(AuthOutcome {
        pin_verified,
        is_host_session,
        presented_token: matched_token,
        presented_pin_session,
        set_token_cookie,
    })
}

fn attach_token_cookie(mut resp: Response, token_opt: Option<String>) -> Response {
    if let Some(tok) = token_opt {
        let cookie_val = format!(
            "{}={}; Path=/; SameSite=Lax; HttpOnly",
            COOKIE_TOKEN_NAME, tok
        );
        if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
    }
    resp
}

// ============================================================================
// HTTP REST Handlers
// ============================================================================

async fn api_health(State(engine): State<QDropEngine>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        name: "QDrop".to_string(),
        version: CORE_VERSION.to_string(),
        uptime_secs: engine.uptime_secs(),
    })
}

async fn api_session(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        false,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let sec = engine.security_config();
    let settings = engine.settings();
    let items = if auth.pin_verified {
        engine.list_items()
    } else {
        Vec::new()
    };

    let session = SessionInfo {
        room_id: engine.room_id().to_string(),
        host_name: settings.device_name,
        version: CORE_VERSION.to_string(),
        access_mode: sec.access_mode,
        token_enabled: sec.token_enabled,
        require_pin: sec.require_pin,
        pin_verified: auth.pin_verified,
        dev_mode: settings.dev_mode,
        client_count: engine.list_clients().len(),
        item_count: if auth.pin_verified { items.len() } else { 0 },
        server_time: now_millis(),
        room_items: items,
    };

    attach_token_cookie(Json(session).into_response(), auth.set_token_cookie)
}

async fn api_auth_pin(
    State(engine): State<QDropEngine>,
    MaybeConnectInfo(addr): MaybeConnectInfo,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<PinAuthRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        false,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let client_ip = addr
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string());

    let sec = engine.security_config();
    if sec.require_pin {
        if let Some(retry_after) = engine.check_pin_locked(&client_ip) {
            let mut resp = api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "TOO_MANY_ATTEMPTS",
                format!("PIN 尝试次数过多，请 {} 秒后再试", retry_after),
            );
            if let Ok(hv) = HeaderValue::from_str(&retry_after.to_string()) {
                resp.headers_mut().insert(header::RETRY_AFTER, hv);
            }
            return resp;
        }

        let expected = sec.pin.as_deref().unwrap_or("");
        if expected.is_empty() || !constant_time_eq(req.pin.trim(), expected) {
            if let Some(lock_secs) = engine.record_pin_failure(&client_ip) {
                let mut resp = api_error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "TOO_MANY_ATTEMPTS",
                    format!("PIN 连续错误次数过多，已锁定 {} 秒", lock_secs),
                );
                if let Ok(hv) = HeaderValue::from_str(&lock_secs.to_string()) {
                    resp.headers_mut().insert(header::RETRY_AFTER, hv);
                }
                return resp;
            }
            return api_error(StatusCode::FORBIDDEN, "PIN_INVALID", "PIN 码不正确");
        }
        engine.clear_pin_failures(&client_ip);
    }

    let session_token = format!("sec_{}", generate_token(16));
    engine.register_pin_session(&session_token);

    let body = PinAuthResponse {
        verified: true,
        session_token: session_token.clone(),
        access_mode: sec.access_mode,
    };
    let mut resp = Json(body).into_response();
    let cookie = format!(
        "{}={}; Path=/; SameSite=Lax; HttpOnly",
        COOKIE_PIN_SESSION_NAME, session_token
    );
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(header::SET_COOKIE, hv);
    }
    attach_token_cookie(resp, auth.set_token_cookie)
}

async fn api_list_items(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    attach_token_cookie(Json(engine.list_items()).into_response(), auth.set_token_cookie)
}

async fn api_delete_item(
    State(engine): State<QDropEngine>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.remove_item(&id, "deleted") {
        Ok(true) => attach_token_cookie(
            Json(serde_json::json!({ "ok": true })).into_response(),
            auth.set_token_cookie,
        ),
        Ok(false) => api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "条目不存在"),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClearItemsQuery {
    #[serde(alias = "t")]
    t: Option<String>,
    #[serde(alias = "pin_session")]
    pin_session: Option<String>,
    #[serde(alias = "keepCollab")]
    keep_collab: Option<String>,
}

async fn api_clear_items(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<ClearItemsQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let keep_collab = match q.keep_collab.as_deref() {
        Some("0") | Some("false") | Some("no") => false,
        _ => true,
    };
    engine.clear_room(keep_collab);
    attach_token_cookie(
        Json(serde_json::json!({ "ok": true })).into_response(),
        auth.set_token_cookie,
    )
}

async fn api_add_text(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<AddTextRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.add_text_item(req, false, generate_short_id()) {
        Ok(item) => attach_token_cookie(
            (StatusCode::CREATED, Json(item)).into_response(),
            auth.set_token_cookie,
        ),
        Err(crate::QDropError::BadRequest(msg)) => {
            api_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", msg)
        }
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

/// RAII 临时 `.part` 文件守卫：异常断连、写入失败或提前 return 时自动删除。
struct TempPartGuard {
    path: PathBuf,
    committed: bool,
}

impl TempPartGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            committed: false,
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for TempPartGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

struct StagedUploadFile {
    storage_path: PathBuf,
    original_name: String,
    mime_hint: Option<String>,
    size_bytes: u64,
    sha256: String,
    duration_ms: u64,
    transfer_id: String,
}

/// RAII 已提交暂存文件集合守卫：多文件上传中途出错或连接断开时自动清理未入房文件。
struct StagedUploadsGuard {
    files: VecDeque<StagedUploadFile>,
    committed: bool,
}

impl StagedUploadsGuard {
    fn new() -> Self {
        Self {
            files: VecDeque::new(),
            committed: false,
        }
    }

    fn push(&mut self, file: StagedUploadFile) {
        self.files.push_back(file);
    }

    fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    fn into_commit_guard(mut self, engine: QDropEngine) -> CommitGuard {
        self.committed = true;
        CommitGuard {
            engine,
            remaining: std::mem::take(&mut self.files),
            in_flight_path: None,
            dirty: false,
        }
    }
}

impl Drop for StagedUploadsGuard {
    fn drop(&mut self) {
        if !self.committed {
            for f in &self.files {
                let _ = std::fs::remove_file(&f.storage_path);
            }
        }
    }
}

/// 逐个注册阶段 RAII 守卫：无论正常完成还是在 `await` 期间被客户端取消，
/// 只要至少 1 个条目成功入房就触发一次 `emit_batch_changed()`，同时自动删除尚未入房的剩余文件。
struct CommitGuard {
    engine: QDropEngine,
    remaining: VecDeque<StagedUploadFile>,
    in_flight_path: Option<PathBuf>,
    dirty: bool,
}

impl CommitGuard {
    fn pop_next(&mut self) -> Option<StagedUploadFile> {
        let sf = self.remaining.pop_front()?;
        self.in_flight_path = Some(sf.storage_path.clone());
        Some(sf)
    }

    fn mark_registered(&mut self) {
        self.in_flight_path = None;
        self.dirty = true;
    }

    fn finish(mut self) {
        if self.dirty {
            self.dirty = false;
            self.engine.emit_batch_changed();
        }
    }
}

impl Drop for CommitGuard {
    fn drop(&mut self) {
        if let Some(path) = self.in_flight_path.take() {
            let _ = std::fs::remove_file(&path);
        }
        for f in self.remaining.drain(..) {
            let _ = std::fs::remove_file(&f.storage_path);
        }
        if self.dirty {
            self.engine.emit_batch_changed();
        }
    }
}

/// 共享真流式 multipart 上传落盘逻辑（供 `/api/upload` 与 `/api/peer/drop` 共用）。
async fn ingest_multipart_upload(
    engine: &QDropEngine,
    headers: &HeaderMap,
    mut multipart: Multipart,
    direction: TransferDirection,
    default_sender_device: &str,
) -> Result<Vec<crate::types::RoomItem>, Response> {
    let content_length_hint = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let mut client_id: Option<String> = None;
    let mut device_name: Option<String> = None;
    let mut ttl_secs: Option<u64> = None;
    let mut single_use: Option<bool> = None;
    let mut staged = StagedUploadsGuard::new();

    while let Some(mut field) = match multipart.next_field().await {
        Ok(f) => f,
        Err(err) => {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "BAD_REQUEST",
                format!("解析上传流失败: {}", err),
            ));
        }
    } {
        let field_name = field.name().unwrap_or("").to_string();
        let raw_file_name = field.file_name().map(str::to_string);

        // 非文件字段：元信息
        if raw_file_name.is_none() && field_name != "file" {
            let text_val = field.text().await.unwrap_or_default();
            match field_name.as_str() {
                "clientId" | "client_id" => {
                    if !text_val.trim().is_empty() {
                        client_id = Some(text_val.trim().to_string());
                    }
                }
                "deviceName" | "device_name" => {
                    if !text_val.trim().is_empty() {
                        device_name = Some(text_val.trim().to_string());
                    }
                }
                "ttlSecs" | "ttl_secs" => {
                    ttl_secs = text_val.trim().parse::<u64>().ok();
                }
                "singleUse" | "single_use" => {
                    let v = text_val.trim().to_ascii_lowercase();
                    single_use = Some(v == "true" || v == "1" || v == "yes");
                }
                _ => {}
            }
            continue;
        }

        // 文件流字段：真流式落盘到目标下载目录内的 .part 临时文件（确保同盘原子重命名，无跨盘 EXDEV）
        let safe_name = sanitize_file_name(raw_file_name.as_deref().unwrap_or("upload.bin"));
        let mime_hint = field.content_type().map(str::to_string);
        let target_dir = engine.resolve_download_dir();
        let (final_name, mut final_path) =
            allocate_unique_timestamped_path(&target_dir, &safe_name);
        let part_path = target_dir.join(format!(".{}_{}.part", generate_short_id(), final_name));

        let mut part_guard = TempPartGuard::new(part_path.clone());
        let raw_file = match tokio::fs::File::create(&part_path).await {
            Ok(f) => f,
            Err(err) => {
                return Err(api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "INTERNAL_ERROR",
                    format!("创建临时上传文件失败: {}", err),
                ));
            }
        };
        let mut file = BufWriter::with_capacity(STREAM_BUF_SIZE, raw_file);

        let transfer_id = format!("up_{}", generate_short_id());
        let started_instant = Instant::now();
        let mut last_notify_ms = now_millis();
        let mut hasher = Sha256::new();
        let mut written: u64 = 0;

        engine.broadcast_progress(TransferProgressEvent {
            transfer_id: transfer_id.clone(),
            item_id: None,
            file_name: safe_name.clone(),
            direction,
            status: TransferStatus::Active,
            bytes_transferred: 0,
            total_bytes: content_length_hint,
            speed_bytes_per_sec: 0,
            progress_percent: 0.0,
            eta_secs: None,
            client_id: client_id.clone(),
            device_name: device_name.clone(),
            error: None,
            updated_at: last_notify_ms,
        });

        let mut write_err: Option<String> = None;
        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    hasher.update(&chunk);
                    if let Err(err) = file.write_all(&chunk).await {
                        write_err = Some(format!("写入磁盘失败: {}", err));
                        break;
                    }
                    written += chunk.len() as u64;

                    let now = now_millis();
                    if now - last_notify_ms >= UPLOAD_CHUNK_NOTIFY_INTERVAL_MS {
                        last_notify_ms = now;
                        let elapsed_secs = started_instant.elapsed().as_secs_f64().max(0.001);
                        let speed = (written as f64 / elapsed_secs) as u64;
                        let total = content_length_hint.max(written);
                        let pct = if total > 0 {
                            ((written as f64 / total as f64) * 100.0).min(99.5)
                        } else {
                            0.0
                        };
                        engine.broadcast_progress(TransferProgressEvent {
                            transfer_id: transfer_id.clone(),
                            item_id: None,
                            file_name: safe_name.clone(),
                            direction,
                            status: TransferStatus::Active,
                            bytes_transferred: written,
                            total_bytes: total,
                            speed_bytes_per_sec: speed,
                            progress_percent: pct,
                            eta_secs: if speed > 0 && total > written {
                                Some((total - written) / speed)
                            } else {
                                None
                            },
                            client_id: client_id.clone(),
                            device_name: device_name.clone(),
                            error: None,
                            updated_at: now,
                        });
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    write_err = Some(format!("接收文件流失败: {}", err));
                    break;
                }
            }
        }

        if let Some(err_msg) = write_err {
            drop(file);
            engine.broadcast_progress(TransferProgressEvent {
                transfer_id,
                item_id: None,
                file_name: safe_name,
                direction,
                status: TransferStatus::Failed,
                bytes_transferred: written,
                total_bytes: content_length_hint,
                speed_bytes_per_sec: 0,
                progress_percent: 0.0,
                eta_secs: None,
                client_id,
                device_name,
                error: Some(err_msg.clone()),
                updated_at: now_millis(),
            });
            return Err(api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", err_msg));
        }

        if let Err(err) = file.flush().await {
            drop(file);
            return Err(api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                format!("刷新文件失败: {}", err),
            ));
        }
        if let Err(err) = file.shutdown().await {
            drop(file);
            return Err(api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                format!("关闭上传文件句柄失败: {}", err),
            ));
        }
        drop(file);

        // 原子重命名为最终时间戳文件名（若并发同毫秒冲突则重新分配不覆盖路径）
        if final_path.exists() {
            let (_, retry_path) = allocate_unique_timestamped_path(&target_dir, &safe_name);
            final_path = retry_path;
        }
        if let Err(err) = tokio::fs::rename(&part_path, &final_path).await {
            return Err(api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                format!("提交上传文件失败: {}", err),
            ));
        }
        part_guard.commit();

        let sha256_hex = hex::encode(hasher.finalize());
        let duration_ms = started_instant.elapsed().as_millis() as u64;

        staged.push(StagedUploadFile {
            storage_path: final_path,
            original_name: safe_name,
            mime_hint,
            size_bytes: written,
            sha256: sha256_hex,
            duration_ms,
            transfer_id,
        });
    }

    if staged.is_empty() {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "BAD_REQUEST",
            "未收到任何文件",
        ));
    }

    let sender_device = device_name.unwrap_or_else(|| default_sender_device.to_string());
    let sender_cid = client_id.clone().unwrap_or_else(generate_short_id);
    let mut created_items = Vec::with_capacity(staged.files.len());
    let mut commit_guard = staged.into_commit_guard(engine.clone());

    while let Some(sf) = commit_guard.pop_next() {
        let item = engine
            .register_uploaded_file_async(
                sf.storage_path,
                sf.original_name.clone(),
                sf.mime_hint,
                sf.size_bytes,
                sf.sha256,
                sf.duration_ms,
                sender_cid.clone(),
                sender_device.clone(),
                direction,
                single_use,
                ttl_secs,
                false,
            )
            .await;
        commit_guard.mark_registered();

        let speed = if sf.duration_ms > 0 {
            (sf.size_bytes as f64 / (sf.duration_ms as f64 / 1000.0)) as u64
        } else {
            sf.size_bytes
        };
        engine.broadcast_progress(TransferProgressEvent {
            transfer_id: sf.transfer_id,
            item_id: Some(item.id.clone()),
            file_name: sf.original_name,
            direction,
            status: TransferStatus::Completed,
            bytes_transferred: sf.size_bytes,
            total_bytes: sf.size_bytes,
            speed_bytes_per_sec: speed,
            progress_percent: 100.0,
            eta_secs: Some(0),
            client_id: client_id.clone(),
            device_name: Some(sender_device.clone()),
            error: None,
            updated_at: now_millis(),
        });

        created_items.push(item);
    }

    commit_guard.finish();

    Ok(created_items)
}

/// 真流式 `POST /api/upload`：边收边写 `.part` 临时文件 + 计算 SHA-256 + 节流进度广播 + 原子 rename。
async fn api_upload(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    multipart: Multipart,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match ingest_multipart_upload(&engine, &headers, multipart, TransferDirection::Upload, "网页端设备").await {
        Ok(created_items) => attach_token_cookie(
            (StatusCode::CREATED, Json(created_items)).into_response(),
            auth.set_token_cookie,
        ),
        Err(resp) => resp,
    }
}

// ============================================================================
// 文件下载 / 预览 / Range (RFC 9110) / iOS Safari ?download=1
// ============================================================================

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileQuery {
    #[serde(alias = "t")]
    t: Option<String>,
    #[serde(alias = "pin_session")]
    pin_session: Option<String>,
    download: Option<String>,
    view: Option<String>,
}

/// RFC 9110 单区间 Byte Range 解析结果。
#[derive(Debug, PartialEq, Eq)]
pub enum ParsedRange {
    Satisfiable { start: u64, end: u64 },
    Unsatisfiable,
}

/// 解析 HTTP `Range: bytes=...` 请求头（支持 `start-end`、`start-`、suffix `-N` 与越界 clamp）。
pub fn parse_byte_range(header_val: &str, total_len: u64) -> Option<ParsedRange> {
    let trimmed = header_val.trim();
    let spec = trimmed
        .strip_prefix("bytes=")
        .or_else(|| trimmed.strip_prefix("BYTES="))?;
    // 仅取首个区间
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;

    if total_len == 0 {
        return Some(ParsedRange::Unsatisfiable);
    }

    if start_s.is_empty() {
        // Suffix range: bytes=-N
        let suffix_len: u64 = end_s.trim().parse().ok()?;
        if suffix_len == 0 {
            return Some(ParsedRange::Unsatisfiable);
        }
        let start = total_len.saturating_sub(suffix_len);
        return Some(ParsedRange::Satisfiable {
            start,
            end: total_len - 1,
        });
    }

    let start: u64 = start_s.trim().parse().ok()?;
    if start >= total_len {
        return Some(ParsedRange::Unsatisfiable);
    }

    let end = if end_s.trim().is_empty() {
        total_len - 1
    } else {
        let parsed_end: u64 = end_s.trim().parse().ok()?;
        if parsed_end < start {
            return Some(ParsedRange::Unsatisfiable);
        }
        // RFC 9110: 超过文件末尾的 end 必须 clamp 到 total_len - 1
        parsed_end.min(total_len - 1)
    };

    Some(ParsedRange::Satisfiable { start, end })
}

struct TrackedFileFinish {
    engine: QDropEngine,
    item_id: String,
    should_count: bool,
    should_self_destruct: bool,
}

/// `AsyncRead` 文件流包装器：仅在读到 EOF 后，先释放 OS 文件句柄，
/// 再异步更新下载计数并安全删除 `singleUse` 条目与磁盘文件。
struct TrackedFileReader {
    inner: Option<Take<tokio::fs::File>>,
    remaining: u64,
    eof_reached: bool,
    finish: Option<TrackedFileFinish>,
}

impl AsyncRead for TrackedFileReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let Some(ref mut inner) = self.inner else {
            return Poll::Ready(Ok(()));
        };
        let before = buf.filled().len();
        let res = Pin::new(inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &res {
            let read_len = (buf.filled().len() - before) as u64;
            if read_len == 0 {
                self.eof_reached = true;
            } else {
                self.remaining = self.remaining.saturating_sub(read_len);
                if self.remaining == 0 {
                    self.eof_reached = true;
                }
            }
        }
        res
    }
}

impl Drop for TrackedFileReader {
    fn drop(&mut self) {
        // 先显式关闭/释放文件句柄，确保 Windows 下删除文件无占用冲突
        drop(self.inner.take());
        if self.eof_reached {
            if let Some(ctx) = self.finish.take() {
                if ctx.should_count || ctx.should_self_destruct {
                    tokio::spawn(async move {
                        if ctx.should_count {
                            ctx.engine.increment_download_count(&ctx.item_id);
                        }
                        if ctx.should_self_destruct {
                            let _ = ctx.engine.remove_item(&ctx.item_id, "singleUse");
                        }
                    });
                }
            }
        }
    }
}

async fn api_get_file(
    State(engine): State<QDropEngine>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let Some(item) = engine.get_item(&id) else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "文件不存在或已过期");
    };
    let Some(file_meta) = item.file_meta.clone() else {
        return api_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", "该条目不是文件");
    };
    let Some(file_path) = engine.get_item_file_path(&id) else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "文件存储源已丢失");
    };

    let mut file = match tokio::fs::File::open(&file_path).await {
        Ok(f) => f,
        Err(_) => {
            return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "无法读取文件");
        }
    };

    let fs_meta = match file.metadata().await {
        Ok(m) => m,
        Err(_) => {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", "读取文件元数据失败");
        }
    };
    let total_len = fs_meta.len();
    let mtime_ms = metadata_mtime_ms(&fs_meta);

    let force_download = matches!(q.download.as_deref(), Some("1") | Some("true"));
    let want_view = matches!(q.view.as_deref(), Some("1") | Some("true"));
    let dangerous = is_active_dangerous_type(&file_meta.file_name, &file_meta.mime_type);

    // 决定 Content-Disposition 与安全 MIME（HTML/SVG 无 ?download=1 时强制安全处置防 XSS）
    let (disposition, add_sandbox_csp) = if force_download {
        ("attachment", false)
    } else if dangerous {
        ("attachment", true)
    } else if want_view || is_inline_previewable(&file_meta.file_name, &file_meta.mime_type) {
        ("inline", false)
    } else {
        ("attachment", false)
    };

    let content_disp = build_content_disposition(disposition, &file_meta.file_name);
    let etag = match &file_meta.sha256 {
        Some(h) if !h.is_empty() => format!("\"{}\"", &h[..h.len().min(32)]),
        _ => format!("\"{}-{}-{}\"", item.id, total_len, mtime_ms),
    };

    // 检查 HTTP Range 请求头与非阅后即焚全量请求的 If-None-Match (304)
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    if !item.single_use
        && range_header.is_none()
        && etag_matches(
            headers
                .get(header::IF_NONE_MATCH)
                .and_then(|v| v.to_str().ok()),
            &etag,
        )
    {
        let mut resp = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
            .unwrap();
        let rh = resp.headers_mut();
        rh.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        rh.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        if let Ok(hv) = HeaderValue::from_str(&etag) {
            rh.insert(header::ETAG, hv);
        }
        return attach_token_cookie(resp, auth.set_token_cookie);
    }

    let (status, start, end, is_complete_delivery) = if let Some(rh) = range_header {
        match parse_byte_range(rh, total_len) {
            Some(ParsedRange::Satisfiable { start, end }) => {
                let complete = end == total_len.saturating_sub(1);
                (StatusCode::PARTIAL_CONTENT, start, end, complete)
            }
            Some(ParsedRange::Unsatisfiable) => {
                let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{}", total_len)) {
                    resp.headers_mut().insert(header::CONTENT_RANGE, hv);
                }
                resp.headers_mut()
                    .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                return attach_token_cookie(resp, auth.set_token_cookie);
            }
            None => (StatusCode::OK, 0, total_len.saturating_sub(1), true),
        }
    } else {
        (StatusCode::OK, 0, total_len.saturating_sub(1), true)
    };

    let serve_len = if total_len == 0 {
        0
    } else {
        end - start + 1
    };

    if start > 0 {
        if let Err(_) = file.seek(std::io::SeekFrom::Start(start)).await {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                "文件定位失败",
            );
        }
    }

    // 仅在完整下载（非 ?view=1 预览、非局部 Range 探测）且读到 EOF 时计数 / 触发 singleUse 自毁
    let should_count = is_complete_delivery && !want_view && (force_download || status == StatusCode::OK);
    let should_self_destruct = should_count && item.single_use;

    let body = if serve_len == 0 {
        if should_count {
            engine.increment_download_count(&id);
        }
        if should_self_destruct {
            let _ = engine.remove_item(&id, "singleUse");
        }
        Body::empty()
    } else {
        let limited = file.take(serve_len);
        let tracked = TrackedFileReader {
            inner: Some(limited),
            remaining: serve_len,
            eof_reached: false,
            finish: Some(TrackedFileFinish {
                engine: engine.clone(),
                item_id: id.clone(),
                should_count,
                should_self_destruct,
            }),
        };
        Body::from_stream(ReaderStream::with_capacity(tracked, STREAM_BUF_SIZE))
    };

    let mut resp = Response::builder().status(status).body(body).unwrap();
    let rh = resp.headers_mut();

    if let Ok(hv) = HeaderValue::from_str(&file_meta.mime_type) {
        rh.insert(header::CONTENT_TYPE, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&serve_len.to_string()) {
        rh.insert(header::CONTENT_LENGTH, hv);
    }
    rh.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    rh.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(hv) = HeaderValue::from_str(&etag) {
        rh.insert(header::ETAG, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&content_disp) {
        rh.insert(header::CONTENT_DISPOSITION, hv);
    }
    if add_sandbox_csp {
        rh.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox; default-src 'none'"),
        );
    }
    if status == StatusCode::PARTIAL_CONTENT {
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes {}-{}/{}", start, end, total_len)) {
            rh.insert(header::CONTENT_RANGE, hv);
        }
    }

    attach_token_cookie(resp, auth.set_token_cookie)
}

// ============================================================================
// 纯 Rust 缩略图生成与缓存 GET /thumbs/{id}?w=320
// ============================================================================

/// 缩略图宽度量化分档（与 `engine::THUMB_WIDTH_BUCKETS` 单一数据源对齐），避免磁盘缓存爆炸。
pub fn quantize_thumb_width(raw: u32) -> u32 {
    for &b in THUMB_WIDTH_BUCKETS {
        if raw <= b {
            return b;
        }
    }
    *THUMB_WIDTH_BUCKETS.last().unwrap_or(&1024)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThumbQuery {
    #[serde(alias = "t")]
    t: Option<String>,
    #[serde(alias = "pin_session")]
    pin_session: Option<String>,
    w: Option<u32>,
}

async fn api_get_thumb(
    State(engine): State<QDropEngine>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<ThumbQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let Some(item) = engine.get_item(&id) else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "条目不存在");
    };
    let Some(file_meta) = item.file_meta else {
        return api_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", "该条目没有缩略图");
    };
    if !is_thumbnailable_image(&file_meta.file_name, &file_meta.mime_type) {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "暂不支持该格式的缩略图");
    }
    let Some(src_path) = engine.get_item_file_path(&id) else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "源文件不存在");
    };

    let width = quantize_thumb_width(q.w.unwrap_or(360));
    let Ok(src_meta) = tokio::fs::metadata(&src_path).await else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "源文件不存在");
    };
    let src_len = src_meta.len();
    let src_mtime_ms = metadata_mtime_ms(&src_meta);
    let etag = format!("\"th-{}-{}-{}-{}\"", id, width, src_len, src_mtime_ms);

    if etag_matches(
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let resp = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
            .header(header::ETAG, etag.as_str())
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::empty())
            .unwrap();
        return attach_token_cookie(resp, auth.set_token_cookie);
    }

    let cache_path = engine
        .storage()
        .thumbs_dir()
        .join(format!("{}_{}_{}_{}.jpg", id, width, src_len, src_mtime_ms));

    let bytes_res: ThumbResult = if let Ok(cached) = tokio::fs::read(&cache_path).await {
        Ok(cached)
    } else {
        match engine.acquire_thumb_flight(&id, width, src_len, src_mtime_ms) {
            ThumbFlight::Leader(flight_guard, slot) => {
                // 解耦后台解码任务与 Leader 请求生命周期：即使 Leader 断连取消，
                // 后台任务仍完成写盘与填入共享结果槽，杜绝双倍解码与 400/422 放大为 500。
                let engine_bg = engine.clone();
                let slot_bg = Arc::clone(&slot);
                let src_clone = src_path.clone();
                let cache_clone = cache_path.clone();
                let id_bg = id.clone();
                tokio::spawn(async move {
                    let _flight_guard = flight_guard;
                    if let Ok(cached) = tokio::fs::read(&cache_clone).await {
                        slot_bg.complete(Ok(cached));
                        return;
                    }
                    let permit = match engine_bg.thumb_semaphore().acquire_owned().await {
                        Ok(p) => p,
                        Err(_) => {
                            slot_bg.complete(Err((
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "INTERNAL_ERROR",
                                "缩略图限流器已关闭".to_string(),
                            )));
                            return;
                        }
                    };
                    let tmp_path = engine_bg.storage().thumbs_dir().join(format!(
                        "{}_{}_{}_{}.{}.tmp",
                        id_bg,
                        width,
                        src_len,
                        src_mtime_ms,
                        uuid::Uuid::new_v4().simple()
                    ));
                    let gen_res = tokio::task::spawn_blocking(move || -> ThumbResult {
                        let _permit = permit;
                        let dim_reader = image::ImageReader::open(&src_clone)
                            .map_err(|e| {
                                (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    "INTERNAL_ERROR",
                                    format!("打开图片失败: {}", e),
                                )
                            })?
                            .with_guessed_format()
                            .map_err(|e| {
                                (
                                    StatusCode::BAD_REQUEST,
                                    "BAD_REQUEST",
                                    format!("识别图片格式失败: {}", e),
                                )
                            })?;
                        let (orig_w, orig_h) = dim_reader.into_dimensions().map_err(|e| {
                            (
                                StatusCode::BAD_REQUEST,
                                "BAD_REQUEST",
                                format!("读取图片尺寸失败: {}", e),
                            )
                        })?;
                        if orig_w == 0
                            || orig_h == 0
                            || orig_w > MAX_THUMB_DIMENSION
                            || orig_h > MAX_THUMB_DIMENSION
                        {
                            return Err((
                                StatusCode::UNPROCESSABLE_ENTITY,
                                "IMAGE_TOO_LARGE",
                                format!("图片尺寸超出缩略图限制 ({}x{})", orig_w, orig_h),
                            ));
                        }

                        let reader = image::ImageReader::open(&src_clone)
                            .map_err(|e| {
                                (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    "INTERNAL_ERROR",
                                    format!("打开图片失败: {}", e),
                                )
                            })?
                            .with_guessed_format()
                            .map_err(|e| {
                                (
                                    StatusCode::BAD_REQUEST,
                                    "BAD_REQUEST",
                                    format!("识别图片格式失败: {}", e),
                                )
                            })?;
                        let img = reader.decode().map_err(|e| {
                            (
                                StatusCode::BAD_REQUEST,
                                "BAD_REQUEST",
                                format!("解码图片失败: {}", e),
                            )
                        })?;
                        let thumb = img.thumbnail(width, width);
                        let mut out = std::io::Cursor::new(Vec::new());
                        thumb
                            .write_to(&mut out, image::ImageFormat::Jpeg)
                            .map_err(|e| {
                                (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    "INTERNAL_ERROR",
                                    format!("编码缩略图失败: {}", e),
                                )
                            })?;
                        let data = out.into_inner();
                        if let Err(err) = std::fs::write(&tmp_path, &data) {
                            tracing::warn!("写入缩略图临时文件 {:?} 失败: {}", tmp_path, err);
                            let _ = std::fs::remove_file(&tmp_path);
                        } else if let Err(err) = std::fs::rename(&tmp_path, &cache_clone) {
                            tracing::warn!("重命名缩略图缓存 {:?} 失败: {}", cache_clone, err);
                            let _ = std::fs::remove_file(&tmp_path);
                        }
                        Ok(data)
                    })
                    .await
                    .map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "INTERNAL_ERROR",
                            format!("缩略图线程异常: {}", e),
                        )
                    })
                    .and_then(|r| r);
                    slot_bg.complete(gen_res);
                });
                slot.wait_result().await
            }
            ThumbFlight::Follower(slot) => slot.wait_result().await,
        }
    };

    match bytes_res {
        Ok(data) => {
            let resp = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/jpeg")
                .header(header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
                .header(header::ETAG, etag.as_str())
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from(data))
                .unwrap();
            attach_token_cookie(resp, auth.set_token_cookie)
        }
        Err((status, code, msg)) => api_error(status, code, msg),
    }
}

// ============================================================================
// 流式打包 ZIP GET /api/bundle.zip?ids=a,b,c（零临时整包文件）
// ============================================================================

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleQuery {
    #[serde(alias = "t")]
    t: Option<String>,
    #[serde(alias = "pin_session")]
    pin_session: Option<String>,
    ids: Option<String>,
}

async fn api_bundle_zip(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<BundleQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let filter_ids: Option<HashSet<String>> = q.ids.as_deref().and_then(|raw| {
        let set: HashSet<String> = raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if set.is_empty() {
            None
        } else {
            Some(set)
        }
    });

    let mut used_names: HashSet<String> = HashSet::new();
    let mut entries: Vec<ZipSourceEntry> = Vec::new();
    for item in engine.list_items() {
        if let Some(ref set) = filter_ids {
            if !set.contains(&item.id) {
                continue;
            }
        }
        // 阅后即焚条目不允许通过打包接口绕过自毁
        if item.single_use {
            continue;
        }
        let Some(meta) = item.file_meta else {
            continue;
        };
        let Some(local_path) = engine.get_item_file_path(&item.id) else {
            continue;
        };
        let entry_name = crate::sanitize::dedupe_name(&meta.file_name, &mut used_names);
        entries.push(ZipSourceEntry {
            entry_name,
            local_path,
        });
    }

    if entries.is_empty() {
        return api_error(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "没有可供打包的文件条目",
        );
    }

    let (writer, reader) = tokio::io::duplex(STREAM_BUF_SIZE);
    tokio::spawn(async move {
        if let Err(err) = stream_zip_to_writer(writer, entries).await {
            tracing::warn!("流式 ZIP 打包中断: {}", err);
        }
    });

    let zip_name = format!("qdrop-bundle-{}.zip", now_millis());
    let disp = build_content_disposition("attachment", &zip_name);

    let resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_DISPOSITION, disp)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from_stream(ReaderStream::with_capacity(
            reader,
            STREAM_BUF_SIZE,
        )))
        .unwrap();
    attach_token_cookie(resp, auth.set_token_cookie)
}

// ============================================================================
// 协作文档（乐观并发 409）
// ============================================================================

async fn api_get_collab(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    attach_token_cookie(Json(engine.get_collab()).into_response(), auth.set_token_cookie)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CollabConflictBody {
    code: String,
    message: String,
    #[serde(flatten)]
    latest: crate::types::CollabDocState,
}

async fn api_put_collab(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CollabUpdateRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.update_collab(req) {
        Ok(updated) => attach_token_cookie(Json(updated).into_response(), auth.set_token_cookie),
        Err(latest) => attach_token_cookie(
            (
                StatusCode::CONFLICT,
                Json(CollabConflictBody {
                    code: "CONFLICT".to_string(),
                    message: "协作文档已被其他设备更新，请基于最新版本合并".to_string(),
                    latest,
                }),
            )
                .into_response(),
            auth.set_token_cookie,
        ),
    }
}

// ============================================================================
// 传输历史
// ============================================================================

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryQueryWithAuth {
    #[serde(alias = "t")]
    t: Option<String>,
    #[serde(alias = "pin_session")]
    pin_session: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
    q: Option<String>,
}

async fn api_get_history(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<HistoryQueryWithAuth>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let hq = HistoryQuery {
        limit: q.limit,
        offset: q.offset,
        q: q.q,
    };
    match engine.get_history(hq) {
        Ok(list) => attach_token_cookie(Json(list).into_response(), auth.set_token_cookie),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

async fn api_clear_history(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.clear_history() {
        Ok(()) => attach_token_cookie(
            Json(serde_json::json!({ "ok": true })).into_response(),
            auth.set_token_cookie,
        ),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

async fn api_delete_history_item(
    State(engine): State<QDropEngine>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.delete_history_item(&id) {
        Ok(true) => attach_token_cookie(
            Json(serde_json::json!({ "ok": true })).into_response(),
            auth.set_token_cookie,
        ),
        Ok(false) => api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "历史记录不存在"),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

// ============================================================================
// 局域网节点发现与直传
// ============================================================================

async fn api_list_peers(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    attach_token_cookie(Json(engine.list_peers()).into_response(), auth.set_token_cookie)
}

async fn api_send_to_peer(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<SendToPeerRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.send_to_peer(&req.peer_id, req.item_ids).await {
        Ok(events) => attach_token_cookie(Json(events).into_response(), auth.set_token_cookie),
        Err(crate::QDropError::NotFound(m)) => api_error(StatusCode::NOT_FOUND, "NOT_FOUND", m),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

/// 受控局域网对等节点直传端点 `POST /api/peer/drop`：
/// - 校验来源为回环或局域网私有 IP
/// - 校验当前房间非只读模式
/// - 校验 `X-QDrop-Peer-Id` 请求头非空
/// - 支持 `multipart/form-data` 文件流与 `application/json` 文本直传
async fn api_peer_drop(
    State(engine): State<QDropEngine>,
    MaybeConnectInfo(addr): MaybeConnectInfo,
    headers: HeaderMap,
    request: Request,
) -> Response {
    let Some(sock_addr) = addr else {
        return api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_PEER_IP",
            "无法确认对端来源地址",
        );
    };
    if !is_lan_or_loopback_ip(sock_addr.ip()) {
        return api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_PEER_IP",
            "仅允许局域网或本机节点直传",
        );
    }

    let sec = engine.security_config();
    if sec.access_mode == AccessMode::ReadOnly {
        return api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_READ_ONLY",
            "当前房间为只读模式",
        );
    }

    let peer_id = match headers
        .get("x-qdrop-peer-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(pid) => pid.to_string(),
        None => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "PEER_ID_REQUIRED",
                "缺少 X-QDrop-Peer-Id 请求头",
            );
        }
    };

    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.starts_with("multipart/form-data") {
        let multipart: Multipart =
            match <Multipart as axum::extract::FromRequest<QDropEngine>>::from_request(
                request, &engine,
            )
            .await
            {
            Ok(mp) => mp,
            Err(err) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "BAD_REQUEST",
                    format!("解析直传表单失败: {}", err),
                );
            }
        };
        match ingest_multipart_upload(
            &engine,
            &headers,
            multipart,
            TransferDirection::PeerReceive,
            &format!("局域网节点 ({})", sock_addr.ip()),
        )
        .await
        {
            Ok(items) => {
                let first_title = items.first().map(|i| i.title.clone()).unwrap_or_default();
                let desc = if items.len() > 1 {
                    format!("收到 {} 个文件，含 {}", items.len(), first_title)
                } else {
                    first_title
                };
                engine.emit_toast(ToastLevel::Info, "收到局域网直传文件", Some(desc));
                (StatusCode::CREATED, Json(items)).into_response()
            }
            Err(resp) => resp,
        }
    } else if content_type.starts_with("application/json") {
        let body_bytes = match axum::body::to_bytes(request.into_body(), 2 * 1024 * 1024).await {
            Ok(b) => b,
            Err(err) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "BAD_REQUEST",
                    format!("读取直传文本请求失败: {}", err),
                );
            }
        };
        let text_req: AddTextRequest = match serde_json::from_slice(&body_bytes) {
            Ok(r) => r,
            Err(err) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "BAD_REQUEST",
                    format!("解析直传文本 JSON 失败: {}", err),
                );
            }
        };
        match engine.add_text_item_with_direction(
            text_req,
            false,
            peer_id,
            TransferDirection::PeerReceive,
        ) {
            Ok(item) => {
                engine.emit_toast(
                    ToastLevel::Info,
                    "收到局域网直传文本",
                    Some(format!("{} · {}", item.sender_device, item.title)),
                );
                (StatusCode::CREATED, Json(item)).into_response()
            }
            Err(crate::QDropError::BadRequest(msg)) => {
                api_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", msg)
            }
            Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
        }
    } else {
        api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "UNSUPPORTED_MEDIA_TYPE",
            "仅支持 multipart/form-data 或 application/json",
        )
    }
}

// ============================================================================
// DevDrop 路由
// ============================================================================

async fn api_dev_devices(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let devices = engine.dev_list_devices().await;
    attach_token_cookie(Json(devices).into_response(), auth.set_token_cookie)
}

async fn api_dev_install(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<DevInstallRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let result = engine.dev_install_package(req).await;
    attach_token_cookie(Json(result).into_response(), auth.set_token_cookie)
}

async fn api_dev_list_watchers(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    attach_token_cookie(
        Json(engine.dev_list_watchers()).into_response(),
        auth.set_token_cookie,
    )
}

async fn api_dev_add_watcher(
    State(engine): State<QDropEngine>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<AddWatcherRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.dev_add_watcher(req) {
        Ok(w) => attach_token_cookie(
            (StatusCode::CREATED, Json(w)).into_response(),
            auth.set_token_cookie,
        ),
        Err(crate::QDropError::BadRequest(m)) => {
            api_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", m)
        }
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

async fn api_dev_remove_watcher(
    State(engine): State<QDropEngine>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.dev_remove_watcher(&id) {
        Ok(true) => attach_token_cookie(
            Json(serde_json::json!({ "ok": true })).into_response(),
            auth.set_token_cookie,
        ),
        Ok(false) => api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "监听器不存在"),
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

async fn api_dev_toggle_watcher(
    State(engine): State<QDropEngine>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<ToggleWatcherRequest>,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        true,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    match engine.dev_toggle_watcher(&id, req.enabled) {
        Ok(w) => attach_token_cookie(Json(w).into_response(), auth.set_token_cookie),
        Err(crate::QDropError::NotFound(m)) => api_error(StatusCode::NOT_FOUND, "NOT_FOUND", m),
        Err(crate::QDropError::BadRequest(m)) => {
            api_error(StatusCode::BAD_REQUEST, "BAD_REQUEST", m)
        }
        Err(e) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", e.to_string()),
    }
}

// ============================================================================
// WebSocket 实时双向通道 GET /ws
// ============================================================================

#[derive(Debug, Default, Deserialize)]
struct WsQuery {
    t: Option<String>,
    client_id: Option<String>,
    device: Option<String>,
    pin_session: Option<String>,
}

async fn api_ws(
    State(engine): State<QDropEngine>,
    MaybeConnectInfo(addr): MaybeConnectInfo,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let auth = match check_auth(
        &engine,
        &headers,
        q.t.as_deref(),
        q.pin_session.as_deref(),
        true,
        false,
    ) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    let client_id = q
        .client_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("cli_{}", generate_short_id()));
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let device_name = q
        .device
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| guess_device_name_from_ua(&user_agent));
    let platform = guess_platform_from_ua(&user_agent);
    let ip = addr
        .map(|a| a.ip().to_string())
        .or_else(|| {
            headers
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split(',').next())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "lan".to_string());

    let conn_auth = WsConnectionAuth {
        presented_token: auth.presented_token,
        presented_pin_session: auth.presented_pin_session,
        is_host_session: auth.is_host_session,
    };

    let resp = ws.on_upgrade(move |socket| {
        handle_ws_connection(
            engine,
            socket,
            client_id,
            device_name,
            platform,
            ip,
            user_agent,
            auth.pin_verified,
            conn_auth,
        )
    });
    attach_token_cookie(resp, auth.set_token_cookie)
}

#[allow(clippy::too_many_arguments)]
async fn handle_ws_connection(
    engine: QDropEngine,
    socket: WebSocket,
    client_id: String,
    device_name: String,
    platform: DevicePlatform,
    ip: String,
    user_agent: String,
    pin_verified: bool,
    conn_auth: WsConnectionAuth,
) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = engine.subscribe_ws();
    let mut epoch_rx = engine.subscribe_auth_epoch();

    let now = now_millis();
    engine.add_client(crate::types::ConnectedClient {
        client_id: client_id.clone(),
        device_name: device_name.clone(),
        platform,
        ip,
        user_agent,
        pin_verified,
        connected_at: now,
        last_active_at: now,
    });

    // 首帧发送脱敏后的完整房间快照
    let snapshot = WsServerEvent::RoomSnapshot(engine.room_snapshot_payload());
    if let Ok(text) = serde_json::to_string(&snapshot) {
        if sender.send(Message::Text(text.into())).await.is_err() {
            engine.remove_client(&client_id);
            return;
        }
    }

    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(25));
    heartbeat.tick().await; // 跳过立即触发的首个 tick

    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                let ping = WsServerEvent::Ping(PingPongPayload { ts: now_millis() });
                if let Ok(text) = serde_json::to_string(&ping) {
                    if sender.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
            changed = epoch_rx.changed() => {
                if changed.is_err() {
                    break;
                }
                if let Err((code, msg)) = engine.revalidate_ws_auth(&conn_auth) {
                    let err = WsServerEvent::Error(ApiErrorBody {
                        code: code.to_string(),
                        message: msg.to_string(),
                    });
                    if let Ok(t) = serde_json::to_string(&err) {
                        let _ = sender.send(Message::Text(t.into())).await;
                    }
                    let _ = sender.send(Message::Close(None)).await;
                    break;
                }
            }
            bus_msg = rx.recv() => {
                match bus_msg {
                    Ok(ev) => {
                        if let WsServerEvent::PulseWave(ref p) = ev {
                            if let Some(ref tid) = p.target_client_id {
                                if tid != &client_id {
                                    continue;
                                }
                            }
                        }
                        if let Ok(text) = serde_json::to_string(&ev) {
                            if sender.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Text(raw))) => {
                        engine.touch_client(&client_id);
                        let Ok(client_ev) = serde_json::from_str::<WsClientEvent>(&raw) else {
                            let err = WsServerEvent::Error(ApiErrorBody {
                                code: "BAD_REQUEST".to_string(),
                                message: "无法解析 WebSocket 消息".to_string(),
                            });
                            if let Ok(t) = serde_json::to_string(&err) {
                                let _ = sender.send(Message::Text(t.into())).await;
                            }
                            continue;
                        };

                        match client_ev {
                            WsClientEvent::Ping(p) => {
                                let pong = WsServerEvent::Pong(PingPongPayload { ts: p.ts });
                                if let Ok(t) = serde_json::to_string(&pong) {
                                    let _ = sender.send(Message::Text(t.into())).await;
                                }
                            }
                            WsClientEvent::Pong(_) => {}
                            WsClientEvent::RequestSnapshot(_) => {
                                if let Err((code, msg)) = engine.revalidate_ws_auth(&conn_auth) {
                                    let err = WsServerEvent::Error(ApiErrorBody {
                                        code: code.to_string(),
                                        message: msg.to_string(),
                                    });
                                    if let Ok(t) = serde_json::to_string(&err) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                    let _ = sender.send(Message::Close(None)).await;
                                    break;
                                }
                                let snap = WsServerEvent::RoomSnapshot(engine.room_snapshot_payload());
                                if let Ok(t) = serde_json::to_string(&snap) {
                                    let _ = sender.send(Message::Text(t.into())).await;
                                }
                            }
                            WsClientEvent::UpdateCollab(req) => {
                                if let Err((code, msg)) = engine.revalidate_ws_auth(&conn_auth) {
                                    let err = WsServerEvent::Error(ApiErrorBody {
                                        code: code.to_string(),
                                        message: msg.to_string(),
                                    });
                                    if let Ok(t) = serde_json::to_string(&err) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                    let _ = sender.send(Message::Close(None)).await;
                                    break;
                                }
                                let sec = engine.security_config();
                                if sec.access_mode == AccessMode::ReadOnly {
                                    let err = WsServerEvent::Error(ApiErrorBody {
                                        code: "FORBIDDEN_READ_ONLY".to_string(),
                                        message: "当前房间为只读模式".to_string(),
                                    });
                                    if let Ok(t) = serde_json::to_string(&err) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                    continue;
                                }
                                if let Err(latest) = engine.update_collab(req) {
                                    let err = WsServerEvent::Error(ApiErrorBody {
                                        code: "CONFLICT".to_string(),
                                        message: "协作文档版本冲突，已同步最新内容".to_string(),
                                    });
                                    if let Ok(t) = serde_json::to_string(&err) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                    let sync = WsServerEvent::CollabUpdated(latest);
                                    if let Ok(t) = serde_json::to_string(&sync) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                }
                            }
                            WsClientEvent::SendText(req) => {
                                if let Err((code, msg)) = engine.revalidate_ws_auth(&conn_auth) {
                                    let err = WsServerEvent::Error(ApiErrorBody {
                                        code: code.to_string(),
                                        message: msg.to_string(),
                                    });
                                    if let Ok(t) = serde_json::to_string(&err) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                    let _ = sender.send(Message::Close(None)).await;
                                    break;
                                }
                                let sec = engine.security_config();
                                if sec.access_mode == AccessMode::ReadOnly {
                                    let err = WsServerEvent::Error(ApiErrorBody {
                                        code: "FORBIDDEN_READ_ONLY".to_string(),
                                        message: "当前房间为只读模式".to_string(),
                                    });
                                    if let Ok(t) = serde_json::to_string(&err) {
                                        let _ = sender.send(Message::Text(t.into())).await;
                                    }
                                    continue;
                                }
                                let _ = engine.add_text_item(req, false, client_id.clone());
                            }
                            WsClientEvent::UpdateDeviceName(payload) => {
                                engine.update_client_name(&client_id, &payload.device_name);
                            }
                        }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        let _ = sender.send(Message::Pong(data)).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    engine.remove_client(&client_id);
}

// ============================================================================
// 内嵌 PWA 静态资源回落（rust-embed）
// ============================================================================

fn build_static_response(
    headers: &HeaderMap,
    lookup: &str,
    content_type: &str,
    asset: rust_embed::EmbeddedFile,
) -> Response {
    let etag = format!("W/\"{}\"", hex::encode(&asset.metadata.sha256_hash()[..8]));
    let cache_control = if lookup.starts_with("assets/") || lookup.starts_with("icons/") {
        STATIC_IMMUTABLE_CACHE_CONTROL
    } else {
        "no-cache"
    };

    if etag_matches(
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CACHE_CONTROL, cache_control)
            .header(header::ETAG, etag.as_str())
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::empty())
            .unwrap();
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::ETAG, etag.as_str())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(asset.data))
        .unwrap()
}

async fn static_fallback(headers: HeaderMap, uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    if raw_path.starts_with("api/") {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "API 路由不存在");
    }

    let lookup = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    if let Some(asset) = WebAssets::get(lookup) {
        let mime = mime_guess::from_path(lookup).first_or_octet_stream();
        return build_static_response(&headers, lookup, mime.as_ref(), asset);
    }

    // SPA 回落 index.html
    if let Some(index) = WebAssets::get("index.html") {
        return build_static_response(&headers, "index.html", "text/html; charset=utf-8", index);
    }

    (StatusCode::NOT_FOUND, "Web assets not embedded").into_response()
}

fn guess_platform_from_ua(ua: &str) -> DevicePlatform {
    let l = ua.to_ascii_lowercase();
    if l.contains("harmonyos") || l.contains("openharmony") || l.contains("arkweb") {
        DevicePlatform::HarmonyOs
    } else if l.contains("iphone") || l.contains("ipad") || l.contains("ipod") {
        DevicePlatform::Ios
    } else if l.contains("android") {
        DevicePlatform::Android
    } else if l.contains("windows") {
        DevicePlatform::Windows
    } else if l.contains("mac os x") || l.contains("macintosh") {
        DevicePlatform::Macos
    } else if l.contains("linux") {
        DevicePlatform::Linux
    } else {
        DevicePlatform::Web
    }
}

fn guess_device_name_from_ua(ua: &str) -> String {
    let l = ua.to_ascii_lowercase();
    if l.contains("iphone") {
        "iPhone".to_string()
    } else if l.contains("ipad") {
        "iPad".to_string()
    } else if l.contains("harmonyos") || l.contains("openharmony") {
        "HarmonyOS 设备".to_string()
    } else if l.contains("android") {
        "Android 设备".to_string()
    } else if l.contains("windows") {
        "Windows 浏览器".to_string()
    } else if l.contains("macintosh") {
        "Mac 浏览器".to_string()
    } else {
        "Web 客户端".to_string()
    }
}

// 供测试快速构造历史记录辅助
#[allow(dead_code)]
fn _history_marker(_: HistoryRecord) {}
#[allow(dead_code)]
fn _kind_marker(_: ItemKind) {}
