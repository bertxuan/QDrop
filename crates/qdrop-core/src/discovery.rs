//! 局域网 mDNS 设备发现（`_qdrop._tcp.local.`）与节点直传（纯 Rust）。
//!
//! 安全与容错边界：
//! - 严格过滤非私网/非 Tailscale 地址并禁用 HTTP 重定向，防止恶意 mDNS 响应诱发 SSRF；
//! - 企业网或沙箱环境可能屏蔽 UDP 5353 组播，启动与注册失败均容错降级，绝不阻塞主服务。

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures_util::StreamExt;
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use tokio_util::io::ReaderStream;

use crate::sanitize::{now_millis, text_preview_title};
use crate::types::{
    AddTextRequest, ApiErrorBody, DevicePlatform, ItemKind, PeerDevice, PulseWavePayload, RoomItem,
    TransferDirection, TransferProgressEvent, TransferStatus,
};
use crate::{QDropError, CORE_VERSION};

pub const MDNS_SERVICE_TYPE: &str = "_qdrop._tcp.local.";

/// 判断 mDNS 发现的节点 IP 是否为真实私网 LAN（RFC1918 / ULA `fc00::/7`）或 Tailscale CGNAT（`100.64.0.0/10`）。
/// 严格过滤公网 IP、loopback（`127.0.0.0/8` / `::1`）、link-local（`169.254.0.0/16` / `fe80::/10`）、未指定与组播地址，
/// 防止局域网伪造 mDNS 记录触发针对本机服务、云元数据地址（`169.254.169.254`）或公网目标的 SSRF。
pub fn is_safe_peer_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_multicast()
            {
                return false;
            }
            let o = v4.octets();
            v4.is_private() || (o[0] == 100 && (64..=127).contains(&o[1]))
        }
        IpAddr::V6(v6) => {
            // 必须先还原 IPv4-mapped IPv6（如 ::ffff:127.0.0.1），防止绕过 IPv4 黑名单校验
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_safe_peer_ip(IpAddr::V4(v4));
            }
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return false;
            }
            let seg0 = v6.segments()[0];
            // 仅接受 ULA fc00::/7，拒绝 link-local fe80::/10 与公网地址
            (seg0 & 0xfe00) == 0xfc00
        }
    }
}

/// 局域网节点发现回调。
pub type PeerDiscoveredCallback = Arc<dyn Fn(PeerDevice) + Send + Sync>;

/// 局域网节点列表变更回调（例如节点离线 `ServiceRemoved`）。
pub type PeersChangedCallback = Arc<dyn Fn() + Send + Sync>;

/// 传输进度上报回调。
pub type ProgressCallback = Arc<dyn Fn(TransferProgressEvent) + Send + Sync>;

/// 局域网 mDNS 广播与发现服务（后台容错运行，永不阻塞或拖垮主服务）。
///
/// 并发不变量：`peers` 与 `fullname_to_peer_id` 仅做短临界区独立加锁，不在持一方写锁时同步等待另一方，避免死锁。
/// `fullname_to_peer_id` 用于桥接 `ServiceRemoved`（mDNS 仅回调 `fullname`，不含 TXT `id`）与业务节点 ID。
#[derive(Clone)]
pub struct DiscoveryService {
    self_id: String,
    peers: Arc<RwLock<HashMap<String, PeerDevice>>>,
    fullname_to_peer_id: Arc<RwLock<HashMap<String, String>>>,
    daemon: Arc<RwLock<Option<ServiceDaemon>>>,
}

impl DiscoveryService {
    /// 启动 mDNS 服务广播与局域网节点发现。
    pub fn start(
        self_id: String,
        device_name: String,
        bind_ip: String,
        port: u16,
        on_peer: PeerDiscoveredCallback,
        on_peers_changed: PeersChangedCallback,
    ) -> Self {
        Self::start_with_peers(
            self_id,
            device_name,
            bind_ip,
            port,
            Vec::new(),
            on_peer,
            on_peers_changed,
        )
    }

    /// 启动 mDNS 服务广播与发现，并在浏览线程启动前预填既有节点缓存，避免重启瞬间列表清空。
    pub fn start_with_peers(
        self_id: String,
        device_name: String,
        bind_ip: String,
        port: u16,
        initial_peers: Vec<PeerDevice>,
        on_peer: PeerDiscoveredCallback,
        on_peers_changed: PeersChangedCallback,
    ) -> Self {
        let peers: Arc<RwLock<HashMap<String, PeerDevice>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let fullname_to_peer_id: Arc<RwLock<HashMap<String, String>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let daemon_slot: Arc<RwLock<Option<ServiceDaemon>>> = Arc::new(RwLock::new(None));

        let svc = Self {
            self_id: self_id.clone(),
            peers: peers.clone(),
            fullname_to_peer_id: fullname_to_peer_id.clone(),
            daemon: daemon_slot.clone(),
        };

        for peer in initial_peers {
            svc.upsert_peer(peer);
        }

        let daemon = match ServiceDaemon::new() {
            Ok(d) => d,
            Err(err) => {
                tracing::warn!("mDNS 服务启动失败（已容错降级）: {}", err);
                return svc;
            }
        };

        // 注册自身服务
        let host_label = format!(
            "qdrop-{}.local.",
            self_id.chars().take(8).collect::<String>()
        );
        let instance_name = format!(
            "{}-{}",
            sanitize_instance_name(&device_name),
            self_id.chars().take(6).collect::<String>()
        );
        let platform_str = current_platform_str();
        let props = [
            ("id", self_id.as_str()),
            ("name", device_name.as_str()),
            ("platform", platform_str),
            ("version", CORE_VERSION),
            ("port", &port.to_string()),
        ];

        if let Ok(service_info) = ServiceInfo::new(
            MDNS_SERVICE_TYPE,
            &instance_name,
            &host_label,
            &bind_ip,
            port,
            &props[..],
        ) {
            if let Err(err) = daemon.register(service_info) {
                tracing::warn!("mDNS 广播注册失败（已容错降级）: {}", err);
            } else {
                tracing::info!(
                    "mDNS 已广播 {} @ {}:{}",
                    MDNS_SERVICE_TYPE,
                    bind_ip,
                    port
                );
            }
        }

        // 启动浏览线程
        match daemon.browse(MDNS_SERVICE_TYPE) {
            Ok(receiver) => {
                let peers_bg = peers.clone();
                let fn_map_bg = fullname_to_peer_id.clone();
                let my_id = self_id.clone();
                std::thread::Builder::new()
                    .name("qdrop-mdns-browser".to_string())
                    .spawn(move || {
                        while let Ok(event) = receiver.recv() {
                            match event {
                                ServiceEvent::ServiceResolved(info) => {
                                    let props = info.get_properties();
                                    let fullname = info.get_fullname().to_string();
                                    let peer_id = props
                                        .get_property_val_str("id")
                                        .unwrap_or(&fullname)
                                        .to_string();
                                    // 忽略自身广播，防止局域网节点列表出现回环自发现
                                    if peer_id == my_id {
                                        continue;
                                    }
                                    let peer_port = info.get_port();
                                    if peer_port == 0 {
                                        continue;
                                    }
                                    let Some(ip) = info
                                        .get_addresses_v4()
                                        .into_iter()
                                        .find(|a| is_safe_peer_ip(IpAddr::V4(**a)))
                                        .map(|a| a.to_string())
                                    else {
                                        continue;
                                    };
                                    let name = props
                                        .get_property_val_str("name")
                                        .unwrap_or_else(|| info.get_hostname())
                                        .to_string();
                                    let platform = parse_platform(
                                        props.get_property_val_str("platform").unwrap_or("unknown"),
                                    );
                                    let version = props
                                        .get_property_val_str("version")
                                        .unwrap_or("1.0.5")
                                        .to_string();

                                    let peer = PeerDevice {
                                        id: peer_id.clone(),
                                        name,
                                        platform,
                                        base_url: format!("http://{}:{}", ip, peer_port),
                                        ip,
                                        port: peer_port,
                                        version,
                                        last_seen_at: now_millis(),
                                        accepts_direct_drop: true,
                                    };

                                    if let Ok(mut map) = peers_bg.write() {
                                        map.insert(peer_id.clone(), peer.clone());
                                    }
                                    if let Ok(mut fn_map) = fn_map_bg.write() {
                                        fn_map.insert(fullname, peer_id);
                                    }
                                    on_peer(peer);
                                }
                                ServiceEvent::ServiceRemoved(_, fullname) => {
                                    let mapped_id = fn_map_bg
                                        .write()
                                        .ok()
                                        .and_then(|mut fn_map| fn_map.remove(&fullname));
                                    let removed = if let Ok(mut map) = peers_bg.write() {
                                        if let Some(pid) = mapped_id {
                                            map.remove(&pid).is_some()
                                        } else {
                                            let before = map.len();
                                            map.retain(|k, v| {
                                                k != &fullname && !fullname.contains(&v.id)
                                            });
                                            map.len() != before
                                        }
                                    } else {
                                        false
                                    };
                                    if removed {
                                        on_peers_changed();
                                    }
                                }
                                _ => {}
                            }
                        }
                    })
                    .ok();
            }
            Err(err) => {
                tracing::warn!("mDNS 节点浏览启动失败（已容错降级）: {}", err);
            }
        }

        if let Ok(mut slot) = daemon_slot.write() {
            *slot = Some(daemon);
        }

        svc
    }

    /// 创建一个空壳（不启动网络广播），用于测试或离线环境。
    pub fn disabled(self_id: String) -> Self {
        Self {
            self_id,
            peers: Arc::new(RwLock::new(HashMap::new())),
            fullname_to_peer_id: Arc::new(RwLock::new(HashMap::new())),
            daemon: Arc::new(RwLock::new(None)),
        }
    }

    /// 返回当前已发现的局域网节点列表。
    pub fn list_peers(&self) -> Vec<PeerDevice> {
        let now = now_millis();
        let Ok(mut map) = self.peers.write() else {
            return Vec::new();
        };
        // 超过 5 分钟未刷新的陈旧节点自动清理
        map.retain(|_, p| now - p.last_seen_at < 5 * 60 * 1000);
        if let Ok(mut fn_map) = self.fullname_to_peer_id.write() {
            fn_map.retain(|_, pid| map.contains_key(pid));
        }
        let mut list: Vec<PeerDevice> = map.values().cloned().collect();
        list.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));
        list
    }

    /// 按 ID 获取指定节点。
    pub fn get_peer(&self, peer_id: &str) -> Option<PeerDevice> {
        self.peers
            .read()
            .ok()
            .and_then(|map| map.get(peer_id).cloned())
    }

    /// 手动注册/更新节点（便于测试或手动添加 IP）。
    pub fn upsert_peer(&self, peer: PeerDevice) {
        if peer.id == self.self_id {
            return;
        }
        if let Ok(mut map) = self.peers.write() {
            map.insert(peer.id.clone(), peer);
        }
    }

    /// 优雅关闭 mDNS daemon。
    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.daemon.write() {
            if let Some(d) = slot.take() {
                let _ = d.shutdown();
            }
        }
    }
}

fn build_peer_client(timeout_secs: u64) -> Result<reqwest::Client, QDropError> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| QDropError::Internal(format!("创建 HTTP 客户端失败: {}", e)))
}

/// 构造大文件流式直传专用 HTTP 客户端：保留连接超时、TCP keepalive 与读超时，不设总时长上限。
fn build_peer_upload_client() -> Result<reqwest::Client, QDropError> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(6))
        .tcp_keepalive(Some(Duration::from_secs(15)))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| QDropError::Internal(format!("创建 HTTP 上传客户端失败: {}", e)))
}

#[allow(clippy::too_many_arguments)]
fn make_peer_transfer_event(
    transfer_id: &str,
    item_id: Option<String>,
    file_name: &str,
    peer: &PeerDevice,
    started_at: i64,
    total_bytes: u64,
    status: TransferStatus,
    bytes: u64,
    err: Option<String>,
) -> TransferProgressEvent {
    let now = now_millis();
    let elapsed_secs = ((now - started_at).max(1) as f64) / 1000.0;
    let speed = if elapsed_secs > 0.0 {
        (bytes as f64 / elapsed_secs) as u64
    } else {
        0
    };
    let percent = if total_bytes > 0 {
        ((bytes as f64 / total_bytes as f64) * 100.0).min(100.0)
    } else if status == TransferStatus::Completed {
        100.0
    } else {
        0.0
    };
    TransferProgressEvent {
        transfer_id: transfer_id.to_string(),
        item_id,
        file_name: file_name.to_string(),
        direction: TransferDirection::PeerSend,
        status,
        bytes_transferred: bytes,
        total_bytes,
        speed_bytes_per_sec: speed,
        progress_percent: percent,
        eta_secs: if speed > 0 && total_bytes > bytes {
            Some((total_bytes - bytes) / speed)
        } else {
            None
        },
        client_id: Some(peer.id.clone()),
        device_name: Some(peer.name.clone()),
        error: err,
        updated_at: now,
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_file_multipart(
    client: &reqwest::Client,
    base: &str,
    peer: &PeerDevice,
    path: &PathBuf,
    file_name: &str,
    mime: &str,
    total_bytes: u64,
    transfer_id: &str,
    item_id: Option<String>,
    started_at: i64,
    sender_peer_id: &str,
    sender_device_name: &str,
    on_progress: &ProgressCallback,
) -> Result<(), String> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("打开本地文件失败: {}", e))?;

    let stream = ReaderStream::with_capacity(file, 64 * 1024);
    let on_prog = on_progress.clone();
    let tid = transfer_id.to_string();
    let iid = item_id;
    let fname = file_name.to_string();
    let peer_snapshot = peer.clone();
    let mut sent_bytes: u64 = 0;
    let mut last_emit = started_at;

    let monitored_stream = stream.map(move |chunk| {
        if let Ok(ref bytes) = chunk {
            sent_bytes += bytes.len() as u64;
            let now = now_millis();
            // 按 100ms 节流进度广播（完成帧除外），避免大文件分块直传刷爆 WebSocket 与 UI 渲染线程
            if now - last_emit >= 100 || sent_bytes >= total_bytes {
                last_emit = now;
                on_prog(make_peer_transfer_event(
                    &tid,
                    iid.clone(),
                    &fname,
                    &peer_snapshot,
                    started_at,
                    total_bytes,
                    TransferStatus::Active,
                    sent_bytes,
                    None,
                ));
            }
        }
        chunk
    });

    let part = reqwest::multipart::Part::stream_with_length(
        reqwest::Body::wrap_stream(monitored_stream),
        total_bytes,
    )
    .file_name(file_name.to_string())
    .mime_str(mime)
    .map_err(|e| format!("构造 MIME 失败: {}", e))?;

    let form = reqwest::multipart::Form::new()
        .text("deviceName", sender_device_name.to_string())
        .part("file", part);

    client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", sender_peer_id)
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("转发文件失败: {}", e))
        .and_then(|resp| {
            if resp.status().is_success() {
                Ok(())
            } else {
                Err(format!("对端返回 HTTP {}", resp.status()))
            }
        })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PeerPulseRequest<'a> {
    sender_name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    item_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    item_title: Option<&'a str>,
}

/// 向局域网其他 QDrop 桌面端直接发送纯文本/链接（`POST /api/peer/drop`，禁用重定向）。
pub async fn send_text_to_peer(
    peer: &PeerDevice,
    content: String,
    title: Option<String>,
    sender_peer_id: &str,
    sender_device_name: &str,
    on_progress: ProgressCallback,
) -> Result<TransferProgressEvent, QDropError> {
    if content.trim().is_empty() {
        return Err(QDropError::BadRequest("文本内容不能为空".to_string()));
    }
    let client = build_peer_client(30)?;
    let base = peer.base_url.trim_end_matches('/');
    let transfer_id = format!("peer_{}", uuid::Uuid::new_v4().simple());
    let display_title = title
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| text_preview_title(&content, 48));
    let total_bytes = content.len() as u64;
    let started_at = now_millis();

    on_progress(make_peer_transfer_event(
        &transfer_id,
        None,
        &display_title,
        peer,
        started_at,
        total_bytes,
        TransferStatus::Active,
        0,
        None,
    ));

    let body = AddTextRequest {
        content,
        mime_type: None,
        device_name: Some(sender_device_name.to_string()),
        title: Some(display_title.clone()),
        ttl_secs: None,
    };

    let send_res = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", sender_peer_id)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("转发文本失败: {}", e))
        .and_then(|resp| {
            if resp.status().is_success() {
                Ok(())
            } else {
                Err(format!("对端返回 HTTP {}", resp.status()))
            }
        });

    let final_ev = match send_res {
        Ok(()) => make_peer_transfer_event(
            &transfer_id,
            None,
            &display_title,
            peer,
            started_at,
            total_bytes,
            TransferStatus::Completed,
            total_bytes,
            None,
        ),
        Err(err_msg) => make_peer_transfer_event(
            &transfer_id,
            None,
            &display_title,
            peer,
            started_at,
            total_bytes,
            TransferStatus::Failed,
            0,
            Some(err_msg),
        ),
    };
    on_progress(final_ev.clone());
    Ok(final_ev)
}

/// 将本地文件列表直接流式推送至局域网对端（不写入本端房间）。
pub async fn send_files_to_peer(
    peer: &PeerDevice,
    files: Vec<(PathBuf, String, String, u64)>,
    sender_peer_id: &str,
    sender_device_name: &str,
    on_progress: ProgressCallback,
) -> Result<Vec<TransferProgressEvent>, QDropError> {
    let client = build_peer_upload_client()?;
    let base = peer.base_url.trim_end_matches('/');
    let mut events = Vec::with_capacity(files.len());

    for (path, file_name, mime, total_bytes) in files {
        let transfer_id = format!("peer_{}", uuid::Uuid::new_v4().simple());
        let started_at = now_millis();

        on_progress(make_peer_transfer_event(
            &transfer_id,
            None,
            &file_name,
            peer,
            started_at,
            total_bytes,
            TransferStatus::Active,
            0,
            None,
        ));

        let send_res = send_file_multipart(
            &client,
            base,
            peer,
            &path,
            &file_name,
            &mime,
            total_bytes,
            &transfer_id,
            None,
            started_at,
            sender_peer_id,
            sender_device_name,
            &on_progress,
        )
        .await;

        let final_ev = match send_res {
            Ok(()) => make_peer_transfer_event(
                &transfer_id,
                None,
                &file_name,
                peer,
                started_at,
                total_bytes,
                TransferStatus::Completed,
                total_bytes,
                None,
            ),
            Err(err_msg) => make_peer_transfer_event(
                &transfer_id,
                None,
                &file_name,
                peer,
                started_at,
                total_bytes,
                TransferStatus::Failed,
                0,
                Some(err_msg),
            ),
        };
        on_progress(final_ev.clone());
        events.push(final_ev);
    }

    Ok(events)
}

/// 向局域网对端桌面端发送「星轨光波」跨电脑提醒（`POST /api/peer/pulse`，禁用重定向，6 秒超时）。
pub async fn send_pulse_to_peer(
    peer: &PeerDevice,
    sender_peer_id: &str,
    sender_device_name: &str,
    item_id: Option<String>,
    item_title: Option<String>,
) -> Result<PulseWavePayload, QDropError> {
    let client = build_peer_client(6)?;
    let base = peer.base_url.trim_end_matches('/');
    let req_body = PeerPulseRequest {
        sender_name: sender_device_name,
        item_id: item_id.as_deref(),
        item_title: item_title.as_deref(),
    };

    let resp = client
        .post(format!("{}/api/peer/pulse", base))
        .header("X-QDrop-Peer-Id", sender_peer_id)
        .json(&req_body)
        .send()
        .await
        .map_err(|e| QDropError::Internal(format!("发送星轨光波失败: {}", e)))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<ApiErrorBody>(&text)
            .map(|b| b.message)
            .unwrap_or_else(|_| text);
        let msg = if detail.trim().is_empty() {
            format!("对端返回 HTTP {}", status)
        } else {
            format!("对端返回 HTTP {}: {}", status, detail)
        };
        return Err(QDropError::Internal(msg));
    }

    resp.json::<PulseWavePayload>()
        .await
        .map_err(|e| QDropError::Internal(format!("解析对端光波响应失败: {}", e)))
}

/// 将房间条目转发给局域网其他 QDrop 节点的 `/api/peer/drop`（纯 Rust `reqwest` + rustls）。
///
/// 安全边界：强制禁用自动重定向（`Policy::none()`），防止被劫持或恶意对端通过 302 跳转将请求导向内网/本机敏感接口。
pub async fn send_items_to_peer(
    peer: &PeerDevice,
    items: Vec<(RoomItem, Option<PathBuf>)>,
    sender_peer_id: &str,
    sender_device_name: &str,
    on_progress: ProgressCallback,
) -> Result<Vec<TransferProgressEvent>, QDropError> {
    let mut text_client: Option<reqwest::Client> = None;
    let mut upload_client: Option<reqwest::Client> = None;

    let mut events = Vec::with_capacity(items.len());
    let base = peer.base_url.trim_end_matches('/');

    for (item, maybe_path) in items {
        let transfer_id = format!("peer_{}", uuid::Uuid::new_v4().simple());
        let file_name = item
            .file_meta
            .as_ref()
            .map(|m| m.file_name.clone())
            .unwrap_or_else(|| item.title.clone());
        let total_bytes = item
            .file_meta
            .as_ref()
            .map(|m| m.size_bytes)
            .or_else(|| item.text_content.as_ref().map(|t| t.len() as u64))
            .unwrap_or(0);

        let started_at = now_millis();
        on_progress(make_peer_transfer_event(
            &transfer_id,
            Some(item.id.clone()),
            &file_name,
            peer,
            started_at,
            total_bytes,
            TransferStatus::Active,
            0,
            None,
        ));

        let send_res = if matches!(item.kind, ItemKind::Text | ItemKind::Link) {
            let client = match text_client.as_ref() {
                Some(c) => c,
                None => {
                    let c = build_peer_client(30)?;
                    text_client.insert(c)
                }
            };
            let body = AddTextRequest {
                content: item.text_content.unwrap_or_default(),
                mime_type: item.text_mime_type,
                device_name: Some(sender_device_name.to_string()),
                title: Some(item.title.clone()),
                ttl_secs: None,
            };
            client
                .post(format!("{}/api/peer/drop", base))
                .header("X-QDrop-Peer-Id", sender_peer_id)
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("转发文本失败: {}", e))
                .and_then(|resp| {
                    if resp.status().is_success() {
                        Ok(())
                    } else {
                        Err(format!("对端返回 HTTP {}", resp.status()))
                    }
                })
        } else if let Some(path) = maybe_path {
            let client = match upload_client.as_ref() {
                Some(c) => c,
                None => {
                    let c = build_peer_upload_client()?;
                    upload_client.insert(c)
                }
            };
            let mime = item
                .file_meta
                .as_ref()
                .map(|m| m.mime_type.clone())
                .unwrap_or_else(|| "application/octet-stream".to_string());
            send_file_multipart(
                client,
                base,
                peer,
                &path,
                &file_name,
                &mime,
                total_bytes,
                &transfer_id,
                Some(item.id.clone()),
                started_at,
                sender_peer_id,
                sender_device_name,
                &on_progress,
            )
            .await
        } else {
            Err("条目缺少本地文件源".to_string())
        };

        let final_ev = match send_res {
            Ok(()) => make_peer_transfer_event(
                &transfer_id,
                Some(item.id.clone()),
                &file_name,
                peer,
                started_at,
                total_bytes,
                TransferStatus::Completed,
                total_bytes,
                None,
            ),
            Err(err_msg) => make_peer_transfer_event(
                &transfer_id,
                Some(item.id.clone()),
                &file_name,
                peer,
                started_at,
                total_bytes,
                TransferStatus::Failed,
                0,
                Some(err_msg),
            ),
        };
        on_progress(final_ev.clone());
        events.push(final_ev);
    }

    Ok(events)
}

fn sanitize_instance_name(name: &str) -> String {
    let s: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();
    if s.is_empty() {
        "qdrop".to_string()
    } else {
        s
    }
}

fn current_platform_str() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

fn parse_platform(s: &str) -> DevicePlatform {
    match s.to_ascii_lowercase().as_str() {
        "windows" => DevicePlatform::Windows,
        "macos" => DevicePlatform::Macos,
        "linux" => DevicePlatform::Linux,
        "android" => DevicePlatform::Android,
        "harmonyos" | "harmony" => DevicePlatform::HarmonyOs,
        "ios" => DevicePlatform::Ios,
        "web" => DevicePlatform::Web,
        _ => DevicePlatform::Unknown,
    }
}
