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
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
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

use crate::engine::{
    QDropEngine, ThumbFlight, ThumbPayload, ThumbResult, THUMB_WIDTH_BUCKETS, WsConnectionAuth,
};
use crate::sanitize::{
    allocate_unique_timestamped_path, build_content_disposition, constant_time_eq,
    generate_short_id, generate_token, is_active_dangerous_type, is_inline_previewable,
    is_thumbnailable_image, now_millis, parse_cookie_value, sanitize_file_name,
};
use crate::streaming_zip::{stream_zip_to_writer, ZipSourceEntry};
use crate::types::{
    AccessMode, AddTextRequest, ApiErrorBody, CollabUpdateRequest, DevicePlatform, HealthResponse,
    HistoryQuery, HistoryRecord, ItemKind, PinAuthRequest, PinAuthResponse, PingPongPayload,
    PulseWavePayload, SendToPeerRequest, SessionInfo, ToastLevel, TransferDirection,
    TransferProgressEvent, TransferStatus, WsClientEvent, WsServerEvent,
};
use crate::{WebAssets, CORE_VERSION};

const COOKIE_TOKEN_NAME: &str = "qdrop_token";
const COOKIE_PIN_SESSION_NAME: &str = "qdrop_pin_session";
const UPLOAD_CHUNK_NOTIFY_INTERVAL_MS: i64 = 80;
const STREAM_BUF_SIZE: usize = 256 * 1024;
const MAX_THUMB_DIMENSION: u32 = 24_000;
const MAX_THUMB_PIXELS: u64 = 64_000_000;
const MAX_MULTIPART_META_FIELD_BYTES: usize = 4096;
const WS_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(75);
const THUMB_PASSTHROUGH_MAX_BYTES: u64 = 2 * 1024 * 1024;
const THUMB_PASSTHROUGH_SLACK_MAX_BYTES: u64 = 1024 * 1024;
const THUMB_PASSTHROUGH_HD_MIN_TARGET_WIDTH: u32 = 720;
const THUMB_PASSTHROUGH_HD_MAX_BYTES: u64 = 4 * 1024 * 1024;
const THUMB_PASSTHROUGH_HD_MAX_WIDTH: u32 = 2560;
const THUMB_PASSTHROUGH_HD_MAX_HEIGHT: u32 = 4096;
const THUMB_JPEG_QUALITY: u8 = 88;
const THUMB_CACHE_VERSION: &str = "v2";
const THUMB_ETAG_PREFIX: &str = "th2";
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
        .route("/api/peer/pulse", post(api_peer_pulse))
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
    // 全局禁止 Referer，防止包含 `?t=` 访问令牌的页面 URL 在外链跳转时泄漏凭据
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
///
/// 设计意图：
/// - 允许桌面宿主机 `host_pin_session` 无条件绕过 PIN 锁，避免房主被自身策略锁在外面；
/// - 仅当本次请求是通过 `?t=` Query 参数认证成功时才回写 `HttpOnly; SameSite=Lax` Cookie，
///   使扫码首访后浏览器后续发起的 `<img>`/`<video>`/下载直链无需再拼接明文 `?t=`。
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

/// 安全读取 multipart 非文件元数据字段（限制最大字节数，超限或未知字段流式丢弃以防 OOM）。
async fn read_bounded_field_text(
    field: &mut axum::extract::multipart::Field<'_>,
    max_bytes: usize,
) -> Option<String> {
    let mut buf: Vec<u8> = Vec::new();
    let mut overflowed = false;
    while let Ok(Some(chunk)) = field.chunk().await {
        if overflowed {
            continue;
        }
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            overflowed = true;
            buf.clear();
            continue;
        }
        buf.extend_from_slice(&chunk);
    }
    if overflowed {
        None
    } else {
        Some(String::from_utf8_lossy(&buf).into_owned())
    }
}

/// 原子提交 `.part` 文件至目标目录，使用 `hard_link` 防并发同名覆盖，
/// 在不支持硬链接的文件系统上回退至碰撞检测 `rename`。
/// 原因：常规 `rename` 在 POSIX/Windows 上可能静默覆盖同名已存在文件，而 `hard_link` 在目标存在时原子返回 `AlreadyExists`。
async fn commit_part_file_no_overwrite(
    part_path: &std::path::Path,
    target_dir: &std::path::Path,
    safe_name: &str,
) -> std::io::Result<PathBuf> {
    let mut attempt = 0u32;
    loop {
        let (_name, candidate) = allocate_unique_timestamped_path(target_dir, safe_name);
        match tokio::fs::hard_link(part_path, &candidate).await {
            Ok(()) => {
                let _ = tokio::fs::remove_file(part_path).await;
                return Ok(candidate);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && attempt < 64 => {
                attempt += 1;
                continue;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(err);
            }
            Err(_) => {
                let mut r_attempt = 0u32;
                let mut final_dest = candidate;
                while final_dest.exists() && r_attempt < 64 {
                    let (_, next) = allocate_unique_timestamped_path(target_dir, safe_name);
                    final_dest = next;
                    r_attempt += 1;
                }
                tokio::fs::rename(part_path, &final_dest).await?;
                return Ok(final_dest);
            }
        }
    }
}

/// 将已落盘文件迁移到托管区 `data_dir/files`（用于 `singleUse` 在文件字段先于标志位到达时确保可真删除）。
/// 原因：multipart 字段顺序不可控；仅位于托管区内的文件才会被 `engine::cleanup_managed_file` 在自毁时真删磁盘文件。
async fn move_file_to_managed_dir(
    src_path: &std::path::Path,
    managed_dir: &std::path::Path,
    safe_name: &str,
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(managed_dir)?;
    let dest = commit_part_file_no_overwrite(src_path, managed_dir, safe_name).await;
    if let Ok(path) = dest {
        return Ok(path);
    }
    // 跨盘 EXDEV 时回退 copy + remove
    let (_name, fallback) = allocate_unique_timestamped_path(managed_dir, safe_name);
    tokio::fs::copy(src_path, &fallback).await?;
    let _ = tokio::fs::remove_file(src_path).await;
    Ok(fallback)
}

/// 共享真流式 multipart 上传落盘逻辑（供 `/api/upload` 与 `/api/peer/drop` 共用）。
async fn ingest_multipart_upload(
    engine: &QDropEngine,
    headers: &HeaderMap,
    mut multipart: Multipart,
    direction: TransferDirection,
    default_sender_device: &str,
    override_client_id: Option<String>,
) -> Result<Vec<crate::types::RoomItem>, Response> {
    let content_length_hint = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let default_single_use = engine.security_config().default_single_use;
    let managed_files_dir = engine.storage().files_dir().to_path_buf();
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

        // 非文件字段：白名单 + 4KB 上限安全读入，未知或超限字段流式丢弃防 OOM
        if raw_file_name.is_none() && field_name != "file" {
            match field_name.as_str() {
                "clientId" | "client_id" => {
                    if let Some(text_val) =
                        read_bounded_field_text(&mut field, MAX_MULTIPART_META_FIELD_BYTES).await
                    {
                        if !text_val.trim().is_empty() {
                            client_id = Some(text_val.trim().to_string());
                        }
                    }
                }
                "deviceName" | "device_name" => {
                    if let Some(text_val) =
                        read_bounded_field_text(&mut field, MAX_MULTIPART_META_FIELD_BYTES).await
                    {
                        if !text_val.trim().is_empty() {
                            device_name = Some(text_val.trim().to_string());
                        }
                    }
                }
                "ttlSecs" | "ttl_secs" => {
                    if let Some(text_val) =
                        read_bounded_field_text(&mut field, MAX_MULTIPART_META_FIELD_BYTES).await
                    {
                        ttl_secs = text_val.trim().parse::<u64>().ok();
                    }
                }
                "singleUse" | "single_use" => {
                    if let Some(text_val) =
                        read_bounded_field_text(&mut field, MAX_MULTIPART_META_FIELD_BYTES).await
                    {
                        let v = text_val.trim().to_ascii_lowercase();
                        single_use = Some(v == "true" || v == "1" || v == "yes");
                    }
                }
                _ => {
                    // 未知字段流式丢弃，绝不无上限读取到内存
                    while let Ok(Some(_)) = field.chunk().await {}
                }
            }
            continue;
        }

        // 文件流字段：阅后即焚优先落入托管区 data_dir/files 以便销毁时真删磁盘文件；
        // 普通文件落入目标下载目录。临时文件使用专属短名 .qdrop-{short_id}.part 防 MAX_PATH 与误删第三方 .part。
        let safe_name = sanitize_file_name(raw_file_name.as_deref().unwrap_or("upload.bin"));
        let mime_hint = field.content_type().map(str::to_string);
        let target_dir = if single_use.unwrap_or(default_single_use) {
            let _ = std::fs::create_dir_all(&managed_files_dir);
            managed_files_dir.clone()
        } else {
            engine.resolve_download_dir()
        };
        let part_path = target_dir.join(format!(
            "{}{}.part",
            crate::storage::QDROP_PART_PREFIX,
            generate_short_id()
        ));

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
        let progress_cid = override_client_id.clone().or_else(|| client_id.clone());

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
            client_id: progress_cid.clone(),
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
                            client_id: progress_cid.clone(),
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
                client_id: progress_cid,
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

        // 原子非覆盖提交为最终时间戳文件名
        let final_path = match commit_part_file_no_overwrite(&part_path, &target_dir, &safe_name).await {
            Ok(p) => p,
            Err(err) => {
                return Err(api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "INTERNAL_ERROR",
                    format!("提交上传文件失败: {}", err),
                ));
            }
        };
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
    let sender_cid = override_client_id
        .clone()
        .or_else(|| client_id.clone())
        .unwrap_or_else(generate_short_id);
    let progress_cid = override_client_id.or(client_id);
    let eff_single_use = single_use.unwrap_or(default_single_use);
    let mut created_items = Vec::with_capacity(staged.files.len());
    let mut commit_guard = staged.into_commit_guard(engine.clone());

    while let Some(mut sf) = commit_guard.pop_next() {
        // 若 multipart 中 file 字段先于 singleUse=true 到达，迁移至托管区确保自毁真删磁盘文件
        if eff_single_use && !sf.storage_path.starts_with(&managed_files_dir) {
            if let Ok(moved) =
                move_file_to_managed_dir(&sf.storage_path, &managed_files_dir, &sf.original_name)
                    .await
            {
                sf.storage_path = moved;
                commit_guard.in_flight_path = Some(sf.storage_path.clone());
            }
        }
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
            client_id: progress_cid.clone(),
            device_name: Some(sender_device.clone()),
            error: None,
            updated_at: now_millis(),
        });

        created_items.push(item);
    }

    commit_guard.finish();

    Ok(created_items)
}

/// 真流式 `POST /api/upload`：边收边写 `.qdrop-*.part` 临时文件 + 计算 SHA-256 + 节流进度广播 + 原子提交。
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

    match ingest_multipart_upload(
        &engine,
        &headers,
        multipart,
        TransferDirection::Upload,
        "网页端设备",
        None,
    )
    .await
    {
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
        if let Some(ctx) = self.finish.take() {
            if self.eof_reached {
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
            } else if ctx.should_self_destruct {
                // 未到达 EOF 即断连，释放阅后即焚认领允许重新下载
                ctx.engine.release_single_use_claim(&ctx.item_id);
            }
        }
    }
}

async fn api_get_file(
    State(engine): State<QDropEngine>,
    method: Method,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
) -> Response {
    let is_head = method == Method::HEAD;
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
    let previewable =
        !dangerous && is_inline_previewable(&file_meta.file_name, &file_meta.mime_type);

    // 仅白名单且非危险类型允许 inline；?view=1 对非白名单同样强制 attachment + sandbox CSP 防同源 XSS
    // （避免攻击者上传 .html/.svg 后诱导用户点击预览链接在 QDrop 同源下执行脚本窃取 Cookie/令牌）。
    let (disposition, add_sandbox_csp) = if !force_download && previewable {
        ("inline", false)
    } else {
        ("attachment", true)
    };

    let content_disp = build_content_disposition(disposition, &file_meta.file_name);
    let etag = match &file_meta.sha256 {
        Some(h) if !h.is_empty() => format!("\"{}\"", &h[..h.len().min(32)]),
        _ => format!("\"{}-{}-{}\"", item.id, total_len, mtime_ms),
    };

    // 检查 HTTP Range 请求头与非阅后即焚、非强制下载全量请求的 If-None-Match (304)：
    // - 阅后即焚（single_use）禁用缓存且不发 ETag，避免从缓存重放已销毁文件；
    // - 强制下载（?download=1）跳过 304，避免浏览器/WebView 命中缓存后吞掉用户主动触发的保存动作。
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    if !item.single_use
        && !force_download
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
                // 仅当非 HEAD 且覆盖完整区间 [0, total_len - 1] 才视为完整交付（杜绝 Safari 末字节探测误烧）
                let complete = !is_head && start == 0 && end == total_len.saturating_sub(1);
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
            None => (StatusCode::OK, 0, total_len.saturating_sub(1), !is_head),
        }
    } else {
        (StatusCode::OK, 0, total_len.saturating_sub(1), !is_head)
    };

    let serve_len = if total_len == 0 {
        0
    } else {
        end - start + 1
    };

    if start > 0 && !is_head {
        if let Err(_) = file.seek(std::io::SeekFrom::Start(start)).await {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                "文件定位失败",
            );
        }
    }

    // 仅在非 HEAD、完整交付（非 ?view=1 预览、非局部 Range 探测）时计数 / 原子认领并触发 singleUse 自毁；
    // 若在此之前返回 409/416 或客户端仅为 iOS Safari 的首字节/末字节探测 Range，均不得误烧条目。
    let should_count =
        !is_head && is_complete_delivery && !want_view && (force_download || status == StatusCode::OK);
    let should_self_destruct = should_count && item.single_use;

    // 必须原子认领后才能开始返回响应体，防止两个并发 GET 请求同时读到 single_use == true 并双双完成下载
    if should_self_destruct && !engine.claim_single_use_delivery(&id) {
        return api_error(
            StatusCode::CONFLICT,
            "SINGLE_USE_CLAIMED",
            "该阅后即焚文件正在被下载或已销毁",
        );
    }

    let body = if is_head || serve_len == 0 {
        if !is_head && serve_len == 0 {
            if should_count {
                engine.increment_download_count(&id);
            }
            if should_self_destruct {
                let _ = engine.remove_item(&id, "singleUse");
            }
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
    if item.single_use {
        // 阅后即焚一律禁缓存且绝不下发 ETag
        rh.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    } else if force_download {
        // 强制下载发 no-store 且跳过 304，但仍保留 ETag 以兼容下载器针对大文件的 If-Range 断点续传校验
        rh.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Ok(hv) = HeaderValue::from_str(&etag) {
            rh.insert(header::ETAG, hv);
        }
    } else if let Ok(hv) = HeaderValue::from_str(&etag) {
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
    *THUMB_WIDTH_BUCKETS.last().unwrap_or(&1440)
}

/// 浏览器原生可安全展示的原图透传 MIME 映射（严格排除 bmp/svg/tiff/ico）。
fn safe_passthrough_content_type(format: image::ImageFormat) -> Option<&'static str> {
    match format {
        image::ImageFormat::Jpeg => Some("image/jpeg"),
        image::ImageFormat::Png => Some("image/png"),
        image::ImageFormat::WebP => Some("image/webp"),
        image::ImageFormat::Gif => Some("image/gif"),
        _ => None,
    }
}

/// 判断是否应直接无损透传原图，避免小/中体积文字截图经有损 JPEG 二次压缩变糊。
fn should_passthrough_original(
    format: Option<image::ImageFormat>,
    src_len: u64,
    orig_w: u32,
    orig_h: u32,
    target_width: u32,
) -> Option<&'static str> {
    let ct = safe_passthrough_content_type(format?)?;
    // 高清档位（w >= 720）：覆盖所有手机高清截屏与 2K 桌面截屏，零损耗原样透传
    if target_width >= THUMB_PASSTHROUGH_HD_MIN_TARGET_WIDTH
        && src_len <= THUMB_PASSTHROUGH_HD_MAX_BYTES
        && orig_w <= THUMB_PASSTHROUGH_HD_MAX_WIDTH
        && orig_h <= THUMB_PASSTHROUGH_HD_MAX_HEIGHT
    {
        return Some(ct);
    }
    let max_h = (target_width as u64).saturating_mul(2);
    let h_ok = (orig_h as u64) <= max_h;
    if !h_ok {
        return None;
    }
    let exact_fit = orig_w <= target_width && src_len <= THUMB_PASSTHROUGH_MAX_BYTES;
    // 截图略大于档位（如 1183px vs 1024px，差距 <= 1.25x 且体积 <= 1MB）也直接无损透传
    let slack_fit = (orig_w as u64).saturating_mul(4) <= (target_width as u64).saturating_mul(5)
        && src_len <= THUMB_PASSTHROUGH_SLACK_MAX_BYTES;
    if exact_fit || slack_fit {
        Some(ct)
    } else {
        None
    }
}

/// 计算高质量缩略图目标尺寸：按目标宽度适配，长边受 `min(width * 2, 2400)` 约束，绝不放大原图。
fn compute_thumb_target_size(orig_w: u32, orig_h: u32, target_width: u32) -> (u32, u32) {
    let max_long = target_width.saturating_mul(2).min(2400).max(target_width);
    let scale_w = target_width as f64 / orig_w as f64;
    let orig_long = orig_w.max(orig_h) as f64;
    let scale_long = max_long as f64 / orig_long;
    let scale = scale_w.min(scale_long).min(1.0);
    let tw = ((orig_w as f64 * scale).round() as u32).clamp(1, orig_w);
    let th = ((orig_h as f64 * scale).round() as u32).clamp(1, orig_h);
    (tw, th)
}

/// 将任意色彩空间图像转换为 Rgb8；带透明通道时与白底做 alpha-blend，避免 JPEG 无透明通道导致黑底或编码失败。
fn flatten_to_rgb8(img: image::DynamicImage) -> image::RgbImage {
    if !img.color().has_alpha() {
        return img.into_rgb8();
    }
    let rgba = img.into_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = image::RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3] as u32;
        let inv = 255 - a;
        let r = ((px[0] as u32 * a + 255 * inv + 127) / 255) as u8;
        let g = ((px[1] as u32 * a + 255 * inv + 127) / 255) as u8;
        let b = ((px[2] as u32 * a + 255 * inv + 127) / 255) as u8;
        out.put_pixel(x, y, image::Rgb([r, g, b]));
    }
    out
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

    let is_single_use = item.single_use;
    // 阅后即焚图片强制限定为 <= 320 的小缩略图预览，禁透传原图与禁持久化缓存
    let width = if is_single_use {
        quantize_thumb_width(q.w.unwrap_or(320)).min(320)
    } else {
        quantize_thumb_width(q.w.unwrap_or(360))
    };
    let Ok(src_meta) = tokio::fs::metadata(&src_path).await else {
        return api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "源文件不存在");
    };
    let src_len = src_meta.len();
    let src_mtime_ms = metadata_mtime_ms(&src_meta);
    let etag = format!(
        "\"{}-{}-{}-{}-{}\"",
        THUMB_ETAG_PREFIX, id, width, src_len, src_mtime_ms
    );

    if !is_single_use
        && etag_matches(
            headers
                .get(header::IF_NONE_MATCH)
                .and_then(|v| v.to_str().ok()),
            &etag,
        )
    {
        let resp = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
            .header(header::ETAG, etag.as_str())
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::empty())
            .unwrap();
        return attach_token_cookie(resp, auth.set_token_cookie);
    }

    let cache_path = engine.storage().thumbs_dir().join(format!(
        "{}_{}_{}_{}_{}.jpg",
        id, THUMB_CACHE_VERSION, width, src_len, src_mtime_ms
    ));

    let bytes_res: ThumbResult = if !is_single_use {
        if let Ok(cached) = tokio::fs::read(&cache_path).await {
            Ok(ThumbPayload {
                bytes: cached,
                content_type: "image/jpeg",
            })
        } else {
            generate_thumb_with_singleflight(&engine, &id, width, src_len, src_mtime_ms, &src_path, &cache_path, true).await
        }
    } else {
        generate_thumb_with_singleflight(&engine, &id, width, src_len, src_mtime_ms, &src_path, &cache_path, false).await
    };

    match bytes_res {
        Ok(payload) => {
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, payload.content_type)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if is_single_use {
                builder = builder.header(header::CACHE_CONTROL, "no-store");
            } else {
                builder = builder
                    .header(header::CACHE_CONTROL, THUMB_CACHE_CONTROL)
                    .header(header::ETAG, etag.as_str());
            }
            let resp = builder.body(Body::from(payload.bytes)).unwrap();
            attach_token_cookie(resp, auth.set_token_cookie)
        }
        Err((status, code, msg)) => api_error(status, code, msg),
    }
}

#[allow(clippy::too_many_arguments)]
async fn generate_thumb_with_singleflight(
    engine: &QDropEngine,
    id: &str,
    width: u32,
    src_len: u64,
    src_mtime_ms: u128,
    src_path: &std::path::Path,
    cache_path: &std::path::Path,
    allow_cache_and_passthrough: bool,
) -> ThumbResult {
    match engine.acquire_thumb_flight(id, width, src_len, src_mtime_ms) {
        ThumbFlight::Leader(flight_guard, slot) => {
            // 解耦后台解码任务与 Leader 请求生命周期：即使 Leader 断连取消，
            // 后台任务仍完成写盘与填入共享结果槽，杜绝双倍解码与 400/422 放大为 500。
            let engine_bg = engine.clone();
            let slot_bg = Arc::clone(&slot);
            let src_clone = src_path.to_path_buf();
            let cache_clone = cache_path.to_path_buf();
            let id_bg = id.to_string();
            tokio::spawn(async move {
                let _flight_guard = flight_guard;
                if allow_cache_and_passthrough {
                    if let Ok(cached) = tokio::fs::read(&cache_clone).await {
                        slot_bg.complete(Ok(ThumbPayload {
                            bytes: cached,
                            content_type: "image/jpeg",
                        }));
                        return;
                    }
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
                    "{}_{}_{}_{}_{}.{}.tmp",
                    id_bg,
                    THUMB_CACHE_VERSION,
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
                    let detected_format = dim_reader.format();
                    let (orig_w, orig_h) = dim_reader.into_dimensions().map_err(|e| {
                        (
                            StatusCode::BAD_REQUEST,
                            "BAD_REQUEST",
                            format!("读取图片尺寸失败: {}", e),
                        )
                    })?;
                    let total_pixels = (orig_w as u64).saturating_mul(orig_h as u64);
                    if orig_w == 0
                        || orig_h == 0
                        || orig_w > MAX_THUMB_DIMENSION
                        || orig_h > MAX_THUMB_DIMENSION
                        || total_pixels > MAX_THUMB_PIXELS
                    {
                        return Err((
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "IMAGE_TOO_LARGE",
                            format!("图片尺寸超出缩略图限制 ({}x{})", orig_w, orig_h),
                        ));
                    }

                    // 仅非阅后即焚图片允许小/中体积原生格式原图零损透传
                    if allow_cache_and_passthrough {
                        if let Some(passthrough_ct) = should_passthrough_original(
                            detected_format,
                            src_len,
                            orig_w,
                            orig_h,
                            width,
                        ) {
                            if let Ok(raw_bytes) = std::fs::read(&src_clone) {
                                return Ok(ThumbPayload {
                                    bytes: raw_bytes,
                                    content_type: passthrough_ct,
                                });
                            }
                        }
                    }

                    let mut reader = image::ImageReader::open(&src_clone)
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
                    // 解码前强制施加尺寸与分配内存上限，防御恶意构造的超小体积高分辨率解压炸弹（zip/image bomb）
                    let mut limits = image::Limits::default();
                    limits.max_image_width = Some(MAX_THUMB_DIMENSION);
                    limits.max_image_height = Some(MAX_THUMB_DIMENSION);
                    limits.max_alloc = Some(256 * 1024 * 1024);
                    reader.limits(limits);
                    let img = reader.decode().map_err(|e| {
                        (
                            StatusCode::BAD_REQUEST,
                            "BAD_REQUEST",
                            format!("解码图片失败: {}", e),
                        )
                    })?;

                    let (tw, th) = compute_thumb_target_size(orig_w, orig_h, width);
                    let resized = if tw < orig_w || th < orig_h {
                        img.resize_exact(tw, th, image::imageops::FilterType::CatmullRom)
                    } else {
                        img
                    };
                    let rgb = flatten_to_rgb8(resized);
                    let mut data = Vec::new();
                    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
                        &mut data,
                        THUMB_JPEG_QUALITY,
                    );
                    rgb.write_with_encoder(encoder).map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "INTERNAL_ERROR",
                            format!("编码缩略图失败: {}", e),
                        )
                    })?;
                    if allow_cache_and_passthrough {
                        if let Err(err) = std::fs::write(&tmp_path, &data) {
                            tracing::warn!("写入缩略图临时文件 {:?} 失败: {}", tmp_path, err);
                            let _ = std::fs::remove_file(&tmp_path);
                        } else if let Err(err) = std::fs::rename(&tmp_path, &cache_clone) {
                            tracing::warn!("重命名缩略图缓存 {:?} 失败: {}", cache_clone, err);
                            let _ = std::fs::remove_file(&tmp_path);
                        }
                    }
                    Ok(ThumbPayload {
                        bytes: data,
                        content_type: "image/jpeg",
                    })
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

    // 基于内存双工管道实现零落盘且带背压的流式 ZIP 打包：下游读取变慢时自动反压读取源盘，内存占用恒定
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

/// 校验对等节点直连安全边界（`/api/peer/drop` 与 `/api/peer/pulse` 共用）：
/// - 仅允许回环或局域网私有 IP
/// - 禁止只读模式
/// - 禁止在开启 PIN 保护时免密触发
/// - 必须携带非空 `X-QDrop-Peer-Id` 请求头
fn check_peer_boundary(
    engine: &QDropEngine,
    addr: Option<SocketAddr>,
    headers: &HeaderMap,
) -> Result<(SocketAddr, String), Response> {
    let Some(sock_addr) = addr else {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_PEER_IP",
            "无法确认对端来源地址",
        ));
    };
    if !is_lan_or_loopback_ip(sock_addr.ip()) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_PEER_IP",
            "仅允许局域网或本机节点直传",
        ));
    }

    let sec = engine.security_config();
    if sec.access_mode == AccessMode::ReadOnly {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN_READ_ONLY",
            "当前房间为只读模式",
        ));
    }
    if sec.require_pin {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "PIN_REQUIRED",
            "目标设备已启用 PIN 保护，暂不接受免密雷达直传",
        ));
    }

    let Some(peer_id) = headers
        .get("x-qdrop-peer-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "PEER_ID_REQUIRED",
            "缺少 X-QDrop-Peer-Id 请求头",
        ));
    };

    Ok((sock_addr, peer_id.to_string()))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerPulseBody {
    sender_name: Option<String>,
    item_id: Option<String>,
    item_title: Option<String>,
}

/// 受控局域网对等节点「星轨光波」接收端点 `POST /api/peer/pulse`：
/// - 复用 `/api/peer/drop` 相同安全边界（LAN/loopback、非只读、非 PIN、非空 `X-QDrop-Peer-Id`）
/// - 按来源 IP 限流（10 秒最多 12 次，超限返回 429 `RATE_LIMITED`）
/// - 定向广播 `target_client_id: Some("host")`，仅接收方桌面端响应，手机 H5 自动忽略
async fn api_peer_pulse(
    State(engine): State<QDropEngine>,
    MaybeConnectInfo(addr): MaybeConnectInfo,
    headers: HeaderMap,
    request: Request,
) -> Response {
    let (sock_addr, _peer_id) = match check_peer_boundary(&engine, addr, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };

    let ip_key = sock_addr.ip().to_string();
    if let Err(retry_after) = engine.check_peer_pulse_rate_limit(&ip_key) {
        let mut resp = api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            format!("光波提醒发送过于频繁，请 {} 秒后再试", retry_after),
        );
        if let Ok(hv) = HeaderValue::from_str(&retry_after.to_string()) {
            resp.headers_mut().insert(header::RETRY_AFTER, hv);
        }
        return resp;
    }

    let body_bytes = match axum::body::to_bytes(request.into_body(), 16 * 1024).await {
        Ok(b) => b,
        Err(err) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "BAD_REQUEST",
                format!("读取光波请求体失败: {}", err),
            );
        }
    };
    let parsed: PeerPulseBody = if body_bytes.is_empty() {
        PeerPulseBody::default()
    } else {
        match serde_json::from_slice(&body_bytes) {
            Ok(b) => b,
            Err(err) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "BAD_REQUEST",
                    format!("解析光波请求 JSON 失败: {}", err),
                );
            }
        }
    };

    let sender_name: String = parsed
        .sender_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(64).collect())
        .unwrap_or_else(|| format!("局域网节点 ({})", sock_addr.ip()));
    let item_id: Option<String> = parsed
        .item_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(128).collect());
    let item_title: Option<String> = parsed
        .item_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect());

    let payload = PulseWavePayload {
        target_client_id: Some("host".to_string()),
        sender_name,
        item_id,
        item_title,
        sent_at: now_millis(),
    };
    engine.emit_incoming_peer_pulse(payload.clone());
    (StatusCode::OK, Json(payload)).into_response()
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
    let (sock_addr, peer_id) = match check_peer_boundary(&engine, addr, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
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
            Some(peer_id),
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

/// WebSocket 实时双向通道主循环。
///
/// 运行时核心不变量：
/// - 注册时获取单调 `conn_id`，退出时仅匹配 `conn_id` 才注销客户端，防止快速重连时旧连接误踢新连接；
/// - 监听 `auth_epoch` 变更与业务指令前实时复检凭据，确保令牌轮换/PIN 收紧后立即踢出已失权连接；
/// - 25s 心跳 Ping + 75s 空闲超时，及时回收移动端切后台产生的半开僵尸连接；
/// - 广播通道出现 `Lagged` 时补发完整脱敏 `RoomSnapshot`，保证慢客户端状态自愈而不静默丢事件。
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
    let conn_id = engine.register_client(crate::types::ConnectedClient {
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
            engine.remove_client_if_matches(&client_id, conn_id);
            return;
        }
    }

    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(25));
    heartbeat.tick().await; // 跳过立即触发的首个 tick
    let mut last_seen = Instant::now();

    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                if last_seen.elapsed() > WS_IDLE_TIMEOUT {
                    tracing::debug!("WS 客户端 {} 超过 {:?} 无响应，主动断开", client_id, WS_IDLE_TIMEOUT);
                    let _ = sender.send(Message::Close(None)).await;
                    break;
                }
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
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::debug!("WS 客户端 {} 广播积压跳过 {} 条事件，补发 RoomSnapshot", client_id, skipped);
                        let snap = WsServerEvent::RoomSnapshot(engine.room_snapshot_payload());
                        if let Ok(text) = serde_json::to_string(&snap) {
                            if sender.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Text(raw))) => {
                        last_seen = Instant::now();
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
                                engine.update_client_name(&client_id, &payload.device_name);
                            }
                        }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        last_seen = Instant::now();
                        engine.touch_client(&client_id);
                        let _ = sender.send(Message::Pong(data)).await;
                    }
                    Some(Ok(Message::Pong(_))) => {
                        last_seen = Instant::now();
                        engine.touch_client(&client_id);
                    }
                    Some(Ok(Message::Binary(_))) => {
                        last_seen = Instant::now();
                        engine.touch_client(&client_id);
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                }
            }
        }
    }

    engine.remove_client_if_matches(&client_id, conn_id);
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
