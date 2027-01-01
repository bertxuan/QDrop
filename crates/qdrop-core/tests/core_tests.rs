//! QDrop 核心引擎集成与单元测试（验收门禁）。

use std::io::{Cursor, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

use qdrop_core::network;
use qdrop_core::sanitize;
use qdrop_core::server;
use qdrop_core::storage::AppStorage;
use qdrop_core::types::{
    AccessMode, AddTextRequest, AppSettings, CollabDocState, CollabUpdateRequest, HistoryQuery,
    HistoryRecord, ItemKind, PinAuthRequest, PinAuthResponse, RoomItem, RoomSecurityConfig,
    SessionInfo, TransferDirection, TransferStatus,
};
use qdrop_core::QDropEngine;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn spawn_test_server() -> (QDropEngine, String, TempDir) {
    let tmp = tempfile::tempdir().expect("创建临时目录失败");
    let engine = QDropEngine::new(Some(tmp.path().to_path_buf())).expect("初始化引擎失败");
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定测试端口失败");
    let addr = listener.local_addr().unwrap();
    let router = engine.build_router();
    tokio::spawn(async move {
        let svc = router.into_make_service_with_connect_info::<SocketAddr>();
        axum::serve(listener, svc).await.unwrap();
    });
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    (engine, base_url, tmp)
}

#[test]
fn test_network_filter_preserves_windows_hotspot_and_excludes_invalid() {
    // 必须保留 Windows 移动热点 192.168.137.1 并正确标注 hotspot
    let hotspot = network::classify_interface(
        "Local Area Connection* 10",
        Ipv4Addr::new(192, 168, 137, 1),
        false,
        None,
    )
    .expect("Windows 移动热点 192.168.137.1 绝不能被过滤");
    assert!(hotspot.is_hotspot);
    assert!(!hotspot.is_virtual);
    assert!(!hotspot.is_vpn);
    assert!(hotspot.display_name.contains("移动热点"));
    assert_eq!(hotspot.ip, "192.168.137.1");

    // 必须过滤 loopback / APIPA / Fake-IP
    assert!(network::classify_interface("lo", Ipv4Addr::new(127, 0, 0, 1), true, None).is_none());
    assert!(
        network::classify_interface("WLAN", Ipv4Addr::new(169, 254, 12, 34), false, None).is_none()
    );
    assert!(
        network::classify_interface("Meta", Ipv4Addr::new(198, 18, 0, 1), false, None).is_none()
    );
    assert!(
        network::classify_interface("Clash", Ipv4Addr::new(198, 19, 0, 2), false, None).is_none()
    );

    // 物理 Wi-Fi 得分应高于 VPN 与虚拟网卡
    let wifi = network::classify_interface("Wi-Fi", Ipv4Addr::new(192, 168, 1, 20), false, None)
        .expect("Wi-Fi 网卡应保留");
    let vpn = network::classify_interface("Tailscale", Ipv4Addr::new(100, 64, 0, 5), false, None)
        .expect("VPN 网卡可保留用于切换");
    let veth = network::classify_interface(
        "vEthernet (WSL)",
        Ipv4Addr::new(172, 24, 0, 1),
        false,
        None,
    )
    .expect("虚拟网卡可保留但低优先级");
    assert!(wifi.score > hotspot.score);
    assert!(hotspot.score > vpn.score);
    assert!(vpn.score > veth.score);
    assert!(vpn.is_vpn);
    assert!(veth.is_virtual);
}

#[test]
fn test_sanitize_file_name_and_dedupe() {
    assert_eq!(sanitize::sanitize_file_name("../../etc/passwd"), "passwd");
    assert_eq!(
        sanitize::sanitize_file_name("..\\..\\windows\\system32\\evil:name?.exe"),
        "evil_name_.exe"
    );
    assert_eq!(sanitize::sanitize_file_name("CON.txt"), "_CON.txt");
    assert_eq!(sanitize::sanitize_file_name("NUL"), "_NUL");
    assert_eq!(sanitize::sanitize_file_name("   ...  "), "file");

    let mut used = std::collections::HashSet::new();
    assert_eq!(sanitize::dedupe_name("photo.png", &mut used), "photo.png");
    assert_eq!(
        sanitize::dedupe_name("PHOTO.PNG", &mut used),
        "PHOTO (1).PNG"
    );
    assert_eq!(
        sanitize::dedupe_name("photo.png", &mut used),
        "photo (2).png"
    );
}

#[test]
fn test_package_mimes_coverage() {
    assert_eq!(
        sanitize::detect_mime("demo.apk", None),
        "application/vnd.android.package-archive"
    );
    assert_eq!(sanitize::detect_mime("demo.ipa", None), "application/octet-stream");
    assert_eq!(
        sanitize::detect_mime("entry.hap", None),
        "application/vnd.harmonyos.hap"
    );
    assert_eq!(
        sanitize::detect_mime("shared.hsp", None),
        "application/vnd.harmonyos.hsp"
    );
    assert_eq!(sanitize::detect_mime("release.app", None), "application/octet-stream");
    assert_eq!(sanitize::classify_item_kind("demo.apk", "application/octet-stream"), ItemKind::Package);
    assert_eq!(sanitize::classify_item_kind("entry.hap", "application/octet-stream"), ItemKind::Package);
    assert_eq!(sanitize::classify_item_kind("shared.hsp", "application/octet-stream"), ItemKind::Package);
    assert_eq!(sanitize::classify_item_kind("app.ipa", "application/octet-stream"), ItemKind::Package);
    assert_eq!(sanitize::classify_item_kind("setup.msi", "application/octet-stream"), ItemKind::Package);
    assert_eq!(sanitize::classify_item_kind("installer.dmg", "application/octet-stream"), ItemKind::Package);
    assert_eq!(sanitize::classify_item_kind("tool.exe", "application/octet-stream"), ItemKind::Package);
}

#[tokio::test]
async fn test_auth_token_pin_and_readonly() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let client = reqwest::Client::new();

    // 1. 无 Token 访问受保护接口返回 401
    let r = client.get(format!("{}/api/items", base)).send().await.unwrap();
    assert_eq!(r.status(), 401);

    // 2. 开启 PIN 与只读保护前先写入一条测试文本
    engine
        .add_text_item(
            AddTextRequest {
                content: "secret-note".to_string(),
                mime_type: None,
                device_name: None,
                title: None,
                ttl_secs: None,
            },
            true,
            "host".to_string(),
        )
        .unwrap();

    let sec = RoomSecurityConfig {
        token_enabled: true,
        token: "tok_test123".to_string(),
        persist_token: false,
        require_pin: true,
        pin: Some("4321".to_string()),
        access_mode: AccessMode::ReadOnly,
        default_ttl_secs: None,
        default_single_use: false,
    };
    engine.update_security(sec);

    // 3. Query ?t= 首跳校验成功并返回 Set-Cookie；PIN 未验证时 session 脱敏不泄漏条目
    let sess_resp = client
        .get(format!("{}/api/session?t=tok_test123", base))
        .send()
        .await
        .unwrap();
    assert_eq!(sess_resp.status(), 200);
    let set_cookie = sess_resp
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(set_cookie.contains("qdrop_token=tok_test123"));
    let sess: SessionInfo = sess_resp.json().await.unwrap();
    assert!(!sess.pin_verified);
    assert!(sess.room_items.is_empty());

    // 4. 未过 PIN 访问 /api/items 返回 403 PIN_REQUIRED
    let items_locked = client
        .get(format!("{}/api/items", base))
        .header("X-QDrop-Token", "tok_test123")
        .send()
        .await
        .unwrap();
    assert_eq!(items_locked.status(), 403);
    assert!(items_locked.text().await.unwrap().contains("PIN_REQUIRED"));

    // 5. 错误 PIN 返回 403 PIN_INVALID
    let bad_pin = client
        .post(format!("{}/api/auth/pin?t=tok_test123", base))
        .json(&PinAuthRequest {
            pin: "0000".to_string(),
            device_name: Some("Test".to_string()),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(bad_pin.status(), 403);
    assert!(bad_pin.text().await.unwrap().contains("PIN_INVALID"));

    // 6. 正确 PIN 返回 sessionToken
    let ok_pin = client
        .post(format!("{}/api/auth/pin?t=tok_test123", base))
        .json(&PinAuthRequest {
            pin: "4321".to_string(),
            device_name: Some("Test".to_string()),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(ok_pin.status(), 200);
    let pin_res: PinAuthResponse = ok_pin.json().await.unwrap();
    assert!(pin_res.verified);

    // 7. 用 sessionToken 可以读列表，但只读模式下写操作返回 403 FORBIDDEN_READ_ONLY
    let items_ok = client
        .get(format!("{}/api/items", base))
        .header("Authorization", format!("Bearer {}", pin_res.session_token))
        .send()
        .await
        .unwrap();
    assert_eq!(items_ok.status(), 200);
    let items: Vec<RoomItem> = items_ok.json().await.unwrap();
    assert_eq!(items.len(), 1);

    let write_blocked = client
        .post(format!("{}/api/items/text", base))
        .header("Authorization", format!("Bearer {}", pin_res.session_token))
        .json(&AddTextRequest {
            content: "try-write".to_string(),
            mime_type: None,
            device_name: None,
            title: None,
            ttl_secs: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(write_blocked.status(), 403);
    assert!(write_blocked
        .text()
        .await
        .unwrap()
        .contains("FORBIDDEN_READ_ONLY"));
}

#[tokio::test]
async fn test_file_range_suffix_clamp_and_ios_download() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let file_path = tmp.path().join("中文测试.bin");
    let content = b"0123456789abcdefghijklmnopqrstuvwxyz".to_vec();
    std::fs::write(&file_path, &content).unwrap();

    let added = engine.add_local_files(vec![file_path], None, None).unwrap();
    let id = &added[0].id;
    let client = reqwest::Client::new();

    // 1. 普通 Range: bytes=0-9
    let r1 = client
        .get(format!("{}/files/{}?t={}", base, id, tok))
        .header("Range", "bytes=0-9")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 206);
    assert_eq!(r1.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(
        r1.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert!(r1.headers().get("etag").is_some());
    assert_eq!(
        r1.headers().get("content-range").unwrap(),
        &format!("bytes 0-9/{}", content.len())
    );
    assert_eq!(r1.bytes().await.unwrap().as_ref(), b"0123456789");

    // 2. Suffix Range: bytes=-5
    let r2 = client
        .get(format!("{}/files/{}?t={}", base, id, tok))
        .header("Range", "bytes=-5")
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 206);
    assert_eq!(r2.bytes().await.unwrap().as_ref(), b"vwxyz");

    // 3. 越界 clamp: bytes=30-9999
    let r3 = client
        .get(format!("{}/files/{}?t={}", base, id, tok))
        .header("Range", "bytes=30-9999")
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status(), 206);
    assert_eq!(
        r3.headers().get("content-range").unwrap(),
        &format!("bytes 30-{}/{}", content.len() - 1, content.len())
    );
    assert_eq!(r3.bytes().await.unwrap().as_ref(), b"uvwxyz");

    // 4. 不可满足返回 416
    let r4 = client
        .get(format!("{}/files/{}?t={}", base, id, tok))
        .header("Range", "bytes=999-1000")
        .send()
        .await
        .unwrap();
    assert_eq!(r4.status(), 416);

    // 5. iOS Safari ?download=1 双 filename
    let r5 = client
        .get(format!("{}/files/{}?download=1&t={}", base, id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r5.status(), 200);
    let disp = r5
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(disp.starts_with("attachment;"));
    assert!(disp.contains("filename=\""));
    assert!(disp.contains("filename*=UTF-8''"));
    assert!(disp.contains("%E4%B8%AD%E6%96%87")); // "中文"
}

#[tokio::test]
async fn test_html_svg_xss_protection() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let html_path = tmp.path().join("evil.html");
    std::fs::write(&html_path, b"<script>alert(1)</script>").unwrap();
    let svg_path = tmp.path().join("evil.svg");
    std::fs::write(
        &svg_path,
        b"<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>",
    )
    .unwrap();
    let added = engine
        .add_local_files(vec![html_path, svg_path], None, None)
        .unwrap();

    let client = reqwest::Client::new();
    for item in added {
        let resp = client
            .get(format!("{}/files/{}?view=1&t={}", base, item.id, tok))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let disp = resp
            .headers()
            .get("content-disposition")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(disp.starts_with("attachment;"), "高风险类型必须强制 attachment");
        let csp = resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("sandbox"));
        assert_eq!(
            resp.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
    }
}

#[tokio::test]
async fn test_streaming_upload_and_filename_sanitize() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let payload = vec![0x42u8; 256 * 1024 + 17]; // >256KB
    let expected_sha = hex::encode(Sha256::digest(&payload));

    let part = reqwest::multipart::Part::bytes(payload.clone())
        .file_name("../../中文:evil?.bin")
        .mime_str("application/octet-stream")
        .unwrap();
    let form = reqwest::multipart::Form::new()
        .text("deviceName", "Pixel 9")
        .text("clientId", "cli_up_1")
        .part("file", part);

    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/api/upload?t={}", base, tok))
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let items: Vec<RoomItem> = resp.json().await.unwrap();
    assert_eq!(items.len(), 1);
    let meta = items[0].file_meta.as_ref().unwrap();
    assert!(!meta.file_name.contains(".."));
    assert!(!meta.file_name.contains('/'));
    assert!(!meta.file_name.contains(':'));
    assert!(!meta.file_name.contains('?'));
    assert_eq!(meta.size_bytes, payload.len() as u64);
    assert_eq!(meta.sha256.as_deref(), Some(expected_sha.as_str()));

    // 校验可完整下载还原
    let dl = client
        .get(format!("{}/files/{}?download=1&t={}", base, items[0].id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), 200);
    assert_eq!(dl.bytes().await.unwrap().as_ref(), payload.as_slice());
}

#[tokio::test]
async fn test_streaming_zip_roundtrip_and_dedupe() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let d1 = tmp.path().join("dir1");
    let d2 = tmp.path().join("dir2");
    std::fs::create_dir_all(&d1).unwrap();
    std::fs::create_dir_all(&d2).unwrap();

    let f1 = d1.join("dup.txt");
    let f2 = d2.join("dup.txt");
    let f3 = d1.join("你好世界.md");
    std::fs::write(&f1, b"first-copy-content").unwrap();
    std::fs::write(&f2, b"second-copy-content").unwrap();
    std::fs::write(&f3, "# 标题\n内容".as_bytes()).unwrap();

    engine
        .add_local_files(vec![f1, f2, f3], None, None)
        .unwrap();

    let client = reqwest::Client::new();
    let resp = client
        .get(format!("{}/api/bundle.zip?t={}", base, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers().get("content-type").unwrap(), "application/zip");
    let zip_bytes = resp.bytes().await.unwrap();

    let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes)).expect("流式 ZIP 应可正常解压");
    assert_eq!(archive.len(), 3);

    let mut contents = Vec::new();
    let mut names = Vec::new();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).unwrap();
        names.push(entry.name().to_string());
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).unwrap();
        contents.push(buf);
    }
    assert!(names.contains(&"dup.txt".to_string()));
    assert!(names.contains(&"dup (1).txt".to_string()));
    assert!(names.contains(&"你好世界.md".to_string()));
    assert!(contents.contains(&b"first-copy-content".to_vec()));
    assert!(contents.contains(&b"second-copy-content".to_vec()));
    assert!(contents.contains(&"# 标题\n内容".as_bytes().to_vec()));
}

#[tokio::test]
async fn test_collab_optimistic_concurrency_conflict_409() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;
    let client = reqwest::Client::new();

    // 首次基于 v0 更新 -> v1
    let r1 = client
        .put(format!("{}/api/collab?t={}", base, tok))
        .json(&CollabUpdateRequest {
            content: "hello v1".to_string(),
            base_version: 0,
            client_id: "c1".to_string(),
            device_name: "PC".to_string(),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 200);
    let doc1: CollabDocState = r1.json().await.unwrap();
    assert_eq!(doc1.version, 1);
    assert_eq!(doc1.content, "hello v1");

    // 陈旧客户端基于 v0 写入 -> 409 Conflict 且携带最新文档
    let r2 = client
        .put(format!("{}/api/collab?t={}", base, tok))
        .json(&CollabUpdateRequest {
            content: "stale write".to_string(),
            base_version: 0,
            client_id: "c2".to_string(),
            device_name: "Phone".to_string(),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 409);
    let body: serde_json::Value = r2.json().await.unwrap();
    assert_eq!(body["code"], "CONFLICT");
    assert_eq!(body["version"], 1);
    assert_eq!(body["content"], "hello v1");

    // 基于 v1 再次写入 -> v2
    let r3 = client
        .put(format!("{}/api/collab?t={}", base, tok))
        .json(&CollabUpdateRequest {
            content: "merged v2".to_string(),
            base_version: 1,
            client_id: "c2".to_string(),
            device_name: "Phone".to_string(),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status(), 200);
    let doc2: CollabDocState = r3.json().await.unwrap();
    assert_eq!(doc2.version, 2);
}

#[test]
fn test_sqlite_wal_history_pagination_search_delete_clear() {
    let tmp = tempfile::tempdir().unwrap();
    let storage = AppStorage::open(tmp.path().to_path_buf()).unwrap();
    assert_eq!(storage.journal_mode().unwrap().to_ascii_lowercase(), "wal");

    for i in 0..15 {
        let title = if i % 3 == 0 {
            format!("HarmonyOS_app_{}.hap", i)
        } else {
            format!("photo_{}.png", i)
        };
        storage
            .insert_history(&HistoryRecord {
                id: format!("h_{}", i),
                item_id: None,
                kind: ItemKind::File,
                direction: TransferDirection::Upload,
                title,
                file_name: None,
                local_path: None,
                text_preview: None,
                size_bytes: 1024 * (i as u64 + 1),
                duration_ms: 100,
                avg_speed_bytes_per_sec: 10240,
                peer_device: "Mate 70".to_string(),
                sha256: None,
                status: TransferStatus::Completed,
                error: None,
                created_at: 1_700_000_000_000 + i as i64,
            })
            .unwrap();
    }

    // 分页（倒序最新在前）
    let page1 = storage
        .query_history(&HistoryQuery {
            limit: Some(5),
            offset: Some(0),
            q: None,
        })
        .unwrap();
    assert_eq!(page1.len(), 5);
    assert_eq!(page1[0].id, "h_14");

    let page2 = storage
        .query_history(&HistoryQuery {
            limit: Some(5),
            offset: Some(5),
            q: None,
        })
        .unwrap();
    assert_eq!(page2.len(), 5);
    assert_eq!(page2[0].id, "h_9");

    // 关键词搜索
    let found = storage
        .query_history(&HistoryQuery {
            limit: Some(50),
            offset: Some(0),
            q: Some("HarmonyOS".to_string()),
        })
        .unwrap();
    assert_eq!(found.len(), 5);

    // 删单条
    assert!(storage.delete_history_item("h_14").unwrap());
    assert!(!storage.delete_history_item("h_14").unwrap());

    // 清空
    storage.clear_history().unwrap();
    let empty = storage.query_history(&HistoryQuery::default()).unwrap();
    assert!(empty.is_empty());
}

#[tokio::test]
async fn test_single_use_and_thumb_generation() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    // 1. 生成一张 400x200 的测试 PNG 图片并验证缩略图
    let img_path: PathBuf = tmp.path().join("sample.png");
    let img = image::RgbaImage::from_pixel(400, 200, image::Rgba([0, 229, 212, 255]));
    img.save(&img_path).unwrap();

    let added = engine
        .add_local_files(vec![img_path.clone()], Some(true), None)
        .unwrap();
    let id = added[0].id.clone();
    assert!(added[0].file_meta.as_ref().unwrap().has_thumbnail);

    let client = reqwest::Client::new();
    let thumb_resp = client
        .get(format!("{}/thumbs/{}?w=1024&t={}", base, id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(thumb_resp.status(), 200);
    // 阅后即焚图片禁止无损原图透传与长缓存：强制缩放 <= 320 JPEG + no-store + 无 ETag
    assert_eq!(thumb_resp.headers().get("content-type").unwrap(), "image/jpeg");
    assert_eq!(
        thumb_resp.headers().get("cache-control").unwrap(),
        "no-store"
    );
    assert!(
        thumb_resp.headers().get("etag").is_none(),
        "阅后即焚缩略图不得下发 ETag"
    );
    assert_eq!(
        thumb_resp.headers().get("referrer-policy").unwrap(),
        "no-referrer"
    );
    let thumb_bytes = thumb_resp.bytes().await.unwrap();
    let decoded = image::load_from_memory(&thumb_bytes).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (320, 160));

    // 2. 单次下载自毁（但绝不删除桌面原文件）
    let dl = client
        .get(format!("{}/files/{}?download=1&t={}", base, id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), 200);
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    assert!(engine.get_item(&id).is_none(), "singleUse 条目下载后应自动销毁");
    assert!(img_path.exists(), "桌面端直引本地原文件绝不可被删除");
}

#[tokio::test]
async fn test_upload_hap_and_png_meta_and_thumb() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    // 1. 构造内存 PNG 字节
    let mut png_bytes = Vec::new();
    let img = image::RgbImage::from_pixel(160, 100, image::Rgb([13, 110, 255]));
    img.write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
        .unwrap();

    // 2. 构造内存 .hap（含 Stage 模型 module.json）
    let mut hap_bytes = Vec::new();
    {
        let mut z = zip::ZipWriter::new(Cursor::new(&mut hap_bytes));
        let opts = zip::write::SimpleFileOptions::default();
        z.start_file("module.json", opts).unwrap();
        z.write_all(
            br#"{
                "app": {
                    "bundleName": "com.bertxuan.qdrop.e2e",
                    "versionName": "2.0.0",
                    "versionCode": 200,
                    "label": "QDrop E2E"
                },
                "module": { "name": "entry" }
            }"#,
        )
        .unwrap();
        z.finish().unwrap();
    }

    let form = reqwest::multipart::Form::new()
        .part(
            "file",
            reqwest::multipart::Part::bytes(png_bytes)
                .file_name("shot.png")
                .mime_str("image/png")
                .unwrap(),
        )
        .part(
            "file",
            reqwest::multipart::Part::bytes(hap_bytes)
                .file_name("qdrop-e2e-demo.hap")
                .mime_str("application/vnd.harmonyos.hap")
                .unwrap(),
        );

    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/api/upload?t={}", base, tok))
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let items: Vec<RoomItem> = resp.json().await.unwrap();
    assert_eq!(items.len(), 2);

    // 校验 PNG 宽高与缩略图
    let png_item = items
        .iter()
        .find(|i| i.title == "shot.png")
        .expect("应包含上传的 PNG");
    let png_meta = png_item.file_meta.as_ref().unwrap();
    assert_eq!(png_meta.width, Some(160));
    assert_eq!(png_meta.height, Some(100));
    let thumb_resp = client
        .get(format!("{}/thumbs/{}?w=320&t={}", base, png_item.id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(thumb_resp.status(), 200);
    // 160x100 小 PNG 在 w=320 下直接无损透传原图
    assert_eq!(thumb_resp.headers().get("content-type").unwrap(), "image/png");
    let decoded = image::load_from_memory(&thumb_resp.bytes().await.unwrap()).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (160, 100));

    // 校验 .hap 按扩展名归类为简洁安装包类别 ItemKind::Package
    let hap_item = items
        .iter()
        .find(|i| i.title == "qdrop-e2e-demo.hap")
        .expect("应包含上传的 HAP");
    assert_eq!(hap_item.kind, ItemKind::Package);
    assert_eq!(
        hap_item.file_meta.as_ref().unwrap().extension.as_deref(),
        Some("hap")
    );
}

// ============================================================================
// P0 + P1 + P2 专项回归测试
// ============================================================================

#[tokio::test]
async fn test_host_pin_session_and_legacy_settings_compat() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let host_pin = engine.host_pin_session().to_string();
    assert!(!host_pin.is_empty());

    // 老版本 settings.json 含历史未知字段 devMode=true 且缺少 shelfEdge 应零报错反序列化并默认 "right"
    let legacy_json = r#"{
        "deviceName": "OldPC",
        "downloadDir": "",
        "preferredPort": 8080,
        "preferredInterface": null,
        "theme": "dark",
        "devMode": true,
        "autoOpenReceived": false,
        "soundEnabled": true,
        "globalHotkeyShelf": "Alt+Shift+Q",
        "globalHotkeyClipboard": "Alt+Shift+V",
        "launchOnStartup": false,
        "startMinimizedToTray": false
    }"#;
    let parsed: AppSettings = serde_json::from_str(legacy_json).expect("老 settings.json 应兼容");
    assert_eq!(parsed.shelf_edge, "right");
    assert_eq!(parsed.shelf_y_permille, 500);

    // shelfYPermille 越界值应自动钳位至 0..=1000
    let mut clamped_req = engine.settings();
    clamped_req.shelf_y_permille = 1500;
    let updated_settings = engine.update_settings(clamped_req).unwrap();
    assert_eq!(updated_settings.shelf_y_permille, 1000);

    // 手动编辑 settings.json 写入非法 shelfEdge 与越界 shelfYPermille 时 load_settings 应归一与钳位
    let dirty_tmp = tempfile::tempdir().unwrap();
    let dirty_storage = AppStorage::open(dirty_tmp.path().to_path_buf()).unwrap();
    let mut dirty_settings = updated_settings.clone();
    dirty_settings.device_name = "DirtyConfigPC".to_string();
    dirty_settings.shelf_edge = "top".to_string();
    dirty_settings.shelf_y_permille = 2500;
    dirty_storage.save_settings(&dirty_settings).unwrap();
    let loaded_dirty = dirty_storage.load_settings();
    assert_eq!(loaded_dirty.device_name, "DirtyConfigPC");
    assert_eq!(loaded_dirty.shelf_edge, "right");
    assert_eq!(loaded_dirty.shelf_y_permille, 1000);

    // 开启 PIN + 更换 Token
    engine.update_security(RoomSecurityConfig {
        token_enabled: true,
        token: "tok_new_secret".to_string(),
        persist_token: false,
        require_pin: true,
        pin: Some("9876".to_string()),
        access_mode: AccessMode::ReadWrite,
        default_ttl_secs: None,
        default_single_use: false,
    });

    let client = reqwest::Client::new();
    // 1. Header X-QDrop-Pin-Session 命中 host_pin_session 放行
    let r1 = client
        .get(format!("{}/api/items", base))
        .header("X-QDrop-Pin-Session", &host_pin)
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 200);

    // 2. Query ?pin_session= 命中 host_pin_session 放行
    let r2 = client
        .get(format!("{}/api/items?pin_session={}", base, host_pin))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 200);

    // 3. Cookie qdrop_pin_session 命中 host_pin_session 放行
    let r3 = client
        .get(format!("{}/api/items", base))
        .header("Cookie", format!("qdrop_pin_session={}", host_pin))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status(), 200);
}

#[test]
fn test_folder_recursive_add_skips_noise_and_caps() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let root = tmp.path().join("project");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(root.join("target/debug")).unwrap();

        std::fs::write(root.join("a.txt"), b"a").unwrap();
        std::fs::write(root.join("sub/b.txt"), b"b").unwrap();
        std::fs::write(root.join(".git/config"), b"ignored").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), b"ignored").unwrap();
        std::fs::write(root.join("target/debug/bin"), b"ignored").unwrap();

        let engine = QDropEngine::new(Some(data_dir)).unwrap();
        let added = engine.add_local_files(vec![root], None, None).unwrap();
        let names: Vec<String> = added.into_iter().map(|i| i.title).collect();
        assert_eq!(names.len(), 2);
        assert!(names.contains(&"a.txt".to_string()));
        assert!(names.contains(&"b.txt".to_string()));

        // 单次上限 500 个文件验证
        let many = tmp.path().join("many");
        std::fs::create_dir_all(&many).unwrap();
        for i in 0..505 {
            std::fs::write(many.join(format!("f_{:03}.txt", i)), b"x").unwrap();
        }
        let capped = engine.add_local_files(vec![many], None, None).unwrap();
        assert_eq!(capped.len(), 500);
    });
}

/// 极简 RFC 6455 测试客户端辅助：读取下一帧（返回 opcode 与载荷）。
async fn ws_read_frame(stream: &mut TcpStream) -> Option<(u8, Vec<u8>)> {
    let mut header = [0u8; 2];
    if stream.read_exact(&mut header).await.is_err() {
        return None;
    }
    let opcode = header[0] & 0x0f;
    let masked = (header[1] & 0x80) != 0;
    let len_code = (header[1] & 0x7f) as u64;
    let payload_len = match len_code {
        126 => {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.ok()?;
            u16::from_be_bytes(ext) as usize
        }
        127 => {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await.ok()?;
            u64::from_be_bytes(ext) as usize
        }
        n => n as usize,
    };
    let mut mask = [0u8; 4];
    if masked {
        stream.read_exact(&mut mask).await.ok()?;
    }
    let mut payload = vec![0u8; payload_len];
    stream.read_exact(&mut payload).await.ok()?;
    if masked {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= mask[i % 4];
        }
    }
    Some((opcode, payload))
}

#[tokio::test]
async fn test_ws_redacts_secrets_and_revokes_on_security_change() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let port: u16 = base.rsplit(':').next().unwrap().parse().unwrap();
    let tok = engine.security_config().token;

    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!(
        "GET /ws?t={}&client_id=ws_t1&device=Phone HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n",
        tok, port
    );
    stream.write_all(req.as_bytes()).await.unwrap();

    // 读完 HTTP 101 响应头
    let mut resp_buf = Vec::new();
    let mut byte = [0u8; 1];
    while !resp_buf.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).await.unwrap();
        resp_buf.push(byte[0]);
    }
    let resp_head = String::from_utf8_lossy(&resp_buf);
    assert!(resp_head.contains("101 Switching Protocols"), "WS 握手失败: {}", resp_head);

    // 验证首帧 RoomSnapshot 已脱敏且不包含明文 token/pin，且客户端 IP 为真实 127.0.0.1
    let mut got_snapshot = false;
    for _ in 0..4 {
        let (op, data) = ws_read_frame(&mut stream).await.expect("应收到首帧");
        assert_eq!(op, 1);
        let text = String::from_utf8(data).unwrap();
        let val: serde_json::Value = serde_json::from_str(&text).unwrap();
        if val["type"] == "roomSnapshot" {
            assert_eq!(val["payload"]["security"]["token"], "");
            assert!(val["payload"]["security"]["pin"].is_null());
            assert!(!text.contains(&tok), "外部 WS 快照绝不可包含明文 token");
            got_snapshot = true;
            break;
        }
    }
    assert!(got_snapshot, "未收到 roomSnapshot 帧");

    // 验证 ConnectedClient.ip 是真实回环地址而非 "lan"
    let clients = engine.list_clients();
    let ws_cli = clients.iter().find(|c| c.client_id == "ws_t1").unwrap();
    assert_eq!(ws_cli.ip, "127.0.0.1");

    // 房主热改安全配置：开启 PIN 2468
    let mut sec = engine.security_config();
    sec.require_pin = true;
    sec.pin = Some("2468".to_string());
    engine.update_security(sec);

    // 外部 WS 不得收到明文 "2468"，且必须收到 Error(PIN_REQUIRED) 并被断开
    let mut got_pin_required = false;
    let mut got_close = false;
    for _ in 0..8 {
        match tokio::time::timeout(
            std::time::Duration::from_secs(2),
            ws_read_frame(&mut stream),
        )
        .await
        {
            Ok(Some((1, data))) => {
                let text = String::from_utf8(data).unwrap();
                assert!(!text.contains("2468"), "外部 WS 广播绝不可包含明文 PIN");
                let val: serde_json::Value = serde_json::from_str(&text).unwrap();
                if val["type"] == "error" && val["payload"]["code"] == "PIN_REQUIRED" {
                    got_pin_required = true;
                }
            }
            Ok(Some((8, _))) | Ok(None) => {
                got_close = true;
                break;
            }
            _ => break,
        }
    }
    assert!(got_pin_required, "热改开启 PIN 后旧 WS 必须收到 PIN_REQUIRED");
    assert!(got_close, "热改开启 PIN 后旧 WS 必须被服务端关闭");
}

#[tokio::test]
async fn test_peer_drop_endpoint_and_lan_ip_guard() {
    assert!(server::is_lan_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
    assert!(server::is_lan_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10))));
    assert!(server::is_lan_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))));
    assert!(server::is_lan_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 2, 3))));
    assert!(!server::is_lan_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));

    let (engine, base, _tmp) = spawn_test_server().await;
    // 确认默认已开启 Token
    assert!(engine.security_config().token_enabled);
    let client = reqwest::Client::new();

    // 1. 缺 X-QDrop-Peer-Id 返回 400
    let missing_hdr = client
        .post(format!("{}/api/peer/drop", base))
        .json(&AddTextRequest {
            content: "hello peer".to_string(),
            mime_type: None,
            device_name: Some("PeerA".to_string()),
            title: None,
            ttl_secs: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(missing_hdr.status(), 400);

    // 2. 免 Token 成功接收直传文本
    let text_ok = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", "peer_a_01")
        .json(&AddTextRequest {
            content: "hello from peer".to_string(),
            mime_type: None,
            device_name: Some("PeerA".to_string()),
            title: None,
            ttl_secs: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(text_ok.status(), 201);

    // 3. 免 Token 成功接收直传文件
    let form = reqwest::multipart::Form::new()
        .text("deviceName", "PeerA")
        .part(
            "file",
            reqwest::multipart::Part::bytes(b"peer-file-bytes".to_vec())
                .file_name("peer_doc.txt")
                .mime_str("text/plain")
                .unwrap(),
        );
    let file_ok = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", "peer_a_01")
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(file_ok.status(), 201);
    assert_eq!(engine.list_items().len(), 2);

    // 4. 确认已写入 PeerReceive 历史
    let hist = engine.get_history(HistoryQuery::default()).unwrap();
    assert!(hist
        .iter()
        .any(|h| h.direction == TransferDirection::PeerReceive && h.title == "peer_doc.txt"));

    // 5. 只读模式下拒绝直传
    let mut sec = engine.security_config();
    sec.access_mode = AccessMode::ReadOnly;
    engine.update_security(sec);
    let ro_resp = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", "peer_a_01")
        .json(&AddTextRequest {
            content: "should reject".to_string(),
            mime_type: None,
            device_name: Some("PeerA".to_string()),
            title: None,
            ttl_secs: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(ro_resp.status(), 403);
}

#[tokio::test]
async fn test_single_use_view_range_and_bundle_zip_guards() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let file_path = tmp.path().join("burn_after_read.txt");
    std::fs::write(&file_path, b"secret-one-time-payload").unwrap();
    let normal_path = tmp.path().join("normal.txt");
    std::fs::write(&normal_path, b"normal-payload").unwrap();

    let added_su = engine
        .add_local_files(vec![file_path.clone()], Some(true), None)
        .unwrap();
    let su_id = added_su[0].id.clone();
    let _added_norm = engine
        .add_local_files(vec![normal_path], Some(false), None)
        .unwrap();

    let client = reqwest::Client::new();

    // 1. ?view=1 预览绝不销毁 singleUse
    let view_resp = client
        .get(format!("{}/files/{}?view=1&t={}", base, su_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(view_resp.status(), 200);
    let _ = view_resp.bytes().await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert!(engine.get_item(&su_id).is_some(), "?view=1 预览不得销毁 singleUse");

    // 2. 局部 Range 探测绝不销毁 singleUse
    let range_resp = client
        .get(format!("{}/files/{}?t={}", base, su_id, tok))
        .header("Range", "bytes=0-5")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), 206);
    let _ = range_resp.bytes().await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert!(engine.get_item(&su_id).is_some(), "局部 Range 探测不得销毁 singleUse");

    // 3. /api/bundle.zip 必须过滤跳过 singleUse 文件
    let zip_resp = client
        .get(format!("{}/api/bundle.zip?t={}", base, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(zip_resp.status(), 200);
    let zip_bytes = zip_resp.bytes().await.unwrap();
    let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes)).unwrap();
    assert_eq!(archive.len(), 1);
    assert_eq!(archive.by_index(0).unwrap().name(), "normal.txt");

    // 4. 完整下载读至 EOF 后自动销毁，但不删原文件
    let dl = client
        .get(format!("{}/files/{}?download=1&t={}", base, su_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), 200);
    assert_eq!(dl.bytes().await.unwrap().as_ref(), b"secret-one-time-payload");
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(engine.get_item(&su_id).is_none(), "完整下载 EOF 后应自动销毁");
    assert!(file_path.exists(), "桌面原文件不得删除");
}

#[tokio::test]
async fn test_pin_rate_limit_429() {
    let (engine, base, _tmp) = spawn_test_server().await;
    engine.update_security(RoomSecurityConfig {
        token_enabled: true,
        token: "tok_rl".to_string(),
        persist_token: false,
        require_pin: true,
        pin: Some("1357".to_string()),
        access_mode: AccessMode::ReadWrite,
        default_ttl_secs: None,
        default_single_use: false,
    });

    let client = reqwest::Client::new();
    // 前 4 次错误返回 403 PIN_INVALID
    for _ in 0..4 {
        let r = client
            .post(format!("{}/api/auth/pin?t=tok_rl", base))
            .json(&PinAuthRequest {
                pin: "0000".to_string(),
                device_name: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);
    }

    // 第 5 次错误触发锁定返回 429 + Retry-After
    let r5 = client
        .post(format!("{}/api/auth/pin?t=tok_rl", base))
        .json(&PinAuthRequest {
            pin: "0000".to_string(),
            device_name: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(r5.status(), 429);
    assert!(r5.headers().get("retry-after").is_some());

    // 锁定期间即使输入正确 PIN 也必须返回 429
    let r6 = client
        .post(format!("{}/api/auth/pin?t=tok_rl", base))
        .json(&PinAuthRequest {
            pin: "1357".to_string(),
            device_name: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(r6.status(), 429);
}

#[tokio::test]
async fn test_security_persistence_across_restarts() {
    let tmp = tempfile::tempdir().expect("创建临时目录失败");
    let data_dir = tmp.path().to_path_buf();
    let security_file = data_dir.join("security.json");

    // 1. 默认 persist_token=false：每次启动生成全新 96-bit（24 位 hex）令牌，磁盘绝无 security.json
    let first_token = {
        let engine1 = QDropEngine::new(Some(data_dir.clone())).expect("首次启动引擎失败");
        let sec1 = engine1.security_config();
        assert!(sec1.token_enabled);
        assert!(!sec1.persist_token, "persist_token 默认必须为 false");
        assert_eq!(sec1.token.len(), 24, "默认令牌应为 96-bit (24 hex chars)");
        assert!(!security_file.exists(), "默认模式下磁盘不得创建 security.json");
        sec1.token
    };
    let second_token = {
        let engine2 = QDropEngine::new(Some(data_dir.clone())).expect("第二次启动引擎失败");
        let sec2 = engine2.security_config();
        assert!(!sec2.persist_token);
        assert_eq!(sec2.token.len(), 24);
        assert_ne!(sec2.token, first_token, "默认模式下重启必须生成新令牌");
        assert!(!security_file.exists(), "默认模式下重启后仍不得存在 security.json");
        sec2.token
    };

    // 2. 显式开启 persist_token=true：持久化令牌，但绝不明文落盘 PIN；重启沿用同一令牌且不会锁死
    let persisted_token = {
        let engine3 = QDropEngine::new(Some(data_dir.clone())).expect("第三次启动引擎失败");
        let mut next = engine3.security_config();
        next.persist_token = true;
        next.require_pin = true;
        next.pin = Some("6543".to_string());
        next.access_mode = AccessMode::ReadOnly;
        let updated = engine3.update_security(next);
        assert!(security_file.exists(), "开启 persist_token 后应创建 security.json");

        let raw_json = std::fs::read_to_string(&security_file).expect("读取 security.json 失败");
        assert!(!raw_json.contains("6543"), "security.json 绝不得包含明文 PIN");
        let disk_cfg: RoomSecurityConfig = serde_json::from_str(&raw_json).unwrap();
        assert!(disk_cfg.pin.is_none(), "磁盘 pin 字段必须为 null");
        assert!(!disk_cfg.require_pin, "落盘配置应关闭 require_pin 以防重启死锁");
        assert!(disk_cfg.persist_token);
        assert_eq!(disk_cfg.token, updated.token);
        assert_eq!(disk_cfg.access_mode, AccessMode::ReadOnly);
        assert_ne!(updated.token, second_token);
        updated.token
    };

    {
        let engine4 = QDropEngine::new(Some(data_dir.clone())).expect("第四次启动引擎失败");
        let sec4 = engine4.security_config();
        assert!(sec4.persist_token);
        assert_eq!(sec4.token, persisted_token, "开启持久化后重启应沿用同一令牌");
        assert!(!sec4.require_pin, "重启后不应残留无法解锁的 require_pin");
        assert!(sec4.pin.is_none());
        assert_eq!(sec4.access_mode, AccessMode::ReadOnly);

        // 3. 刷新令牌应立即覆盖落盘并产生新 24 位 hex 令牌
        let mut refreshed = sec4.clone();
        refreshed.token = String::new();
        let after_refresh = engine4.update_security(refreshed);
        assert_eq!(after_refresh.token.len(), 24);
        assert_ne!(after_refresh.token, persisted_token);
        let raw_after = std::fs::read_to_string(&security_file).unwrap();
        assert!(raw_after.contains(&after_refresh.token));
        assert!(!raw_after.contains(&persisted_token));

        // 4. ephemeral 模式不得覆写已有 security.json
        let eph = QDropEngine::new_ephemeral(Some(data_dir.clone())).expect("创建 eph 失败");
        assert_ne!(eph.security_config().token, after_refresh.token);
        assert_eq!(eph.security_config().token.len(), 24);
        assert!(security_file.exists());

        // 5. 将 persist_token 切回 false：立即清除 security.json，零残留落盘密钥
        let mut disabled = after_refresh.clone();
        disabled.persist_token = false;
        engine4.update_security(disabled);
        assert!(!security_file.exists(), "关闭 persist_token 后必须立刻删除 security.json");
    }

    // 6. 关回 false 后再次重启，恢复生成全新随机令牌
    {
        let engine5 = QDropEngine::new(Some(data_dir)).expect("第五次启动引擎失败");
        assert!(!engine5.security_config().persist_token);
        assert_eq!(engine5.security_config().token.len(), 24);
        assert!(!security_file.exists());
    }
}

async fn connect_test_ws(port: u16, token: &str, client_id: &str, device: &str) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!(
        "GET /ws?t={}&client_id={}&device={} HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n",
        token, client_id, device, port
    );
    stream.write_all(req.as_bytes()).await.unwrap();

    let mut resp_buf = Vec::new();
    let mut byte = [0u8; 1];
    while !resp_buf.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).await.unwrap();
        resp_buf.push(byte[0]);
    }
    let resp_head = String::from_utf8_lossy(&resp_buf);
    assert!(resp_head.contains("101 Switching Protocols"), "WS 握手失败: {}", resp_head);

    // 消费首帧 roomSnapshot
    for _ in 0..4 {
        let (op, data) = ws_read_frame(&mut stream).await.expect("应收到首帧");
        if op == 1 {
            let val: serde_json::Value = serde_json::from_slice(&data).unwrap();
            if val["type"] == "roomSnapshot" {
                break;
            }
        }
    }
    stream
}

async fn recv_pulse_wave(stream: &mut TcpStream, timeout_ms: u64) -> Option<serde_json::Value> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return None;
        }
        let remain = deadline - now;
        match tokio::time::timeout(remain, ws_read_frame(stream)).await {
            Ok(Some((1, data))) => {
                let val: serde_json::Value = serde_json::from_slice(&data).unwrap();
                if val["type"] == "pulseWave" {
                    return Some(val);
                }
            }
            Ok(Some(_)) => continue,
            _ => return None,
        }
    }
}

#[tokio::test]
async fn test_pulse_wave_targeted_and_broadcast() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let port: u16 = base.rsplit(':').next().unwrap().parse().unwrap();
    let tok = engine.security_config().token;

    let mut ws_a = connect_test_ws(port, &tok, "phone_a", "Redmi").await;
    let mut ws_b = connect_test_ws(port, &tok, "phone_b", "Mate").await;

    let item = engine
        .add_text_item(
            AddTextRequest {
                content: "星轨光波测试消息".to_string(),
                mime_type: None,
                device_name: None,
                title: Some("测试清单".to_string()),
                ttl_secs: None,
            },
            true,
            "host".to_string(),
        )
        .unwrap();

    // 1. 定向发送给 phone_a：只有 phone_a 应收到，phone_b 必须收不到
    let targeted = engine
        .send_pulse_wave(Some("phone_a".to_string()), Some(item.id.clone()))
        .expect("定向发送光波应成功");
    assert_eq!(targeted.target_client_id.as_deref(), Some("phone_a"));
    assert_eq!(targeted.item_id.as_deref(), Some(item.id.as_str()));
    assert_eq!(targeted.item_title.as_deref(), Some("测试清单"));
    assert_eq!(targeted.sender_name, engine.settings().device_name);

    let msg_a = recv_pulse_wave(&mut ws_a, 1500)
        .await
        .expect("phone_a 应收到定向 pulseWave");
    assert_eq!(msg_a["payload"]["targetClientId"], "phone_a");
    assert_eq!(msg_a["payload"]["itemId"], item.id);
    assert_eq!(msg_a["payload"]["itemTitle"], "测试清单");
    assert!(
        recv_pulse_wave(&mut ws_b, 300).await.is_none(),
        "phone_b 不应收到发给 phone_a 的定向 pulseWave"
    );

    // 2. 广播发送（target_client_id = None）：phone_a 与 phone_b 均应收到
    let broadcast = engine
        .send_pulse_wave(None, None)
        .expect("广播发送光波应成功");
    assert!(broadcast.target_client_id.is_none());
    assert!(broadcast.item_id.is_none());
    assert!(broadcast.item_title.is_none());

    let bc_a = recv_pulse_wave(&mut ws_a, 1500)
        .await
        .expect("phone_a 应收到广播 pulseWave");
    let bc_b = recv_pulse_wave(&mut ws_b, 1500)
        .await
        .expect("phone_b 应收到广播 pulseWave");
    assert!(bc_a["payload"]["targetClientId"].is_null());
    assert!(bc_b["payload"]["targetClientId"].is_null());
}

fn is_17_digit_ts_prefix(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 18 && bytes[17] == b'_' && bytes[..17].iter().all(|b| b.is_ascii_digit())
}

#[test]
fn test_timestamped_filename_format_sanitize_truncate_and_collision() {
    // 1. 17 位本地时间前缀 + 原文件名/扩展名
    let jpg_name = sanitize::build_timestamped_filename("1000000497.jpg");
    assert!(
        is_17_digit_ts_prefix(&jpg_name),
        "时间戳前缀应为 17 位数字加下划线: {}",
        jpg_name
    );
    assert!(jpg_name.ends_with("_1000000497.jpg"), "应保留原文件名: {}", jpg_name);

    // 2. 保留中文与扩展名
    let cn_name = sanitize::build_timestamped_filename("需求文档.pdf");
    assert!(is_17_digit_ts_prefix(&cn_name));
    assert_eq!(&cn_name[18..], "需求文档.pdf");

    // 3. 清洗路径分隔符、Windows 非法字符、控制字符与首尾点/空格，空名回退 file
    let dirty_name = sanitize::build_timestamped_filename("dir\\sub/bad:name*?\"<>|\u{0007}.png");
    assert!(is_17_digit_ts_prefix(&dirty_name));
    let tail = &dirty_name[18..];
    assert!(tail.ends_with(".png"), "应保留扩展名: {}", dirty_name);
    for bad in ['<', '>', ':', '"', '/', '\\', '|', '?', '*', '\u{0007}'] {
        assert!(!tail.contains(bad), "不应包含非法字符 {:?}: {}", bad, tail);
    }

    let empty_name = sanitize::build_timestamped_filename("   ...  ");
    assert!(is_17_digit_ts_prefix(&empty_name));
    assert_eq!(&empty_name[18..], "file");

    let no_ext = sanitize::build_timestamped_filename("README");
    assert!(is_17_digit_ts_prefix(&no_ext));
    assert_eq!(&no_ext[18..], "README");

    // 4. 超长中文主体截断至最多 80 个 Unicode 字符并保留扩展名
    let long_raw = format!("{}.pdf", "测".repeat(120));
    let long_name = sanitize::build_timestamped_filename(&long_raw);
    assert!(is_17_digit_ts_prefix(&long_name));
    assert!(long_name.ends_with(".pdf"));
    let (stem, ext) = sanitize::split_stem_ext(&long_name[18..]);
    assert_eq!(ext, Some("pdf"));
    assert_eq!(stem.chars().count(), 80, "主体应截断为最多 80 个 Unicode 字符");

    // 5. 同毫秒同名冲突自动递增 _2、_3（含无扩展名）
    let tmp = tempfile::tempdir().unwrap();
    let fixed_ts = "20261227014805123";
    let (n1, p1) = sanitize::allocate_unique_timestamped_path_with_ts(tmp.path(), fixed_ts, "demo.jpg");
    assert_eq!(n1, "20261227014805123_demo.jpg");
    std::fs::write(&p1, b"1").unwrap();

    let (n2, p2) = sanitize::allocate_unique_timestamped_path_with_ts(tmp.path(), fixed_ts, "demo.jpg");
    assert_eq!(n2, "20261227014805123_demo_2.jpg");
    std::fs::write(&p2, b"2").unwrap();

    let (n3, _p3) = sanitize::allocate_unique_timestamped_path_with_ts(tmp.path(), fixed_ts, "demo.jpg");
    assert_eq!(n3, "20261227014805123_demo_3.jpg");

    let (ne1, pe1) = sanitize::allocate_unique_timestamped_path_with_ts(tmp.path(), fixed_ts, "note");
    assert_eq!(ne1, "20261227014805123_note");
    std::fs::write(&pe1, b"n1").unwrap();
    let (ne2, _pe2) = sanitize::allocate_unique_timestamped_path_with_ts(tmp.path(), fixed_ts, "note");
    assert_eq!(ne2, "20261227014805123_note_2");
}

#[tokio::test]
async fn test_upload_uses_custom_download_dir_and_clear_room_keeps_user_files() {
    let tmp_data = tempfile::tempdir().expect("创建临时 data_dir 失败");
    let tmp_dl = tempfile::tempdir().expect("创建临时 custom_download_dir 失败");
    let custom_dl = tmp_dl.path().to_path_buf();

    // 先验证测试沙箱隔离：未配置 settings.json 时默认落盘至 data_dir/files，不污染真实下载目录
    let sandbox_engine = QDropEngine::new(Some(tmp_data.path().to_path_buf())).unwrap();
    assert_eq!(
        sandbox_engine.resolve_download_dir(),
        tmp_data.path().join("files"),
        "自定义 data_dir 且无 settings.json 时应默认沙箱隔离到 data_dir/files"
    );
    drop(sandbox_engine);

    // 在自定义下载目录预先放置一个 QDrop 专属残留 .qdrop-*.part、一个第三方 .part 和一个普通用户文件
    let stale_part = custom_dl.join(".qdrop-deadbeef.part");
    let third_party_part = custom_dl.join("firefox_download.part");
    let existing_user_file = custom_dl.join("用户原有文件.txt");
    std::fs::write(&stale_part, b"partial").unwrap();
    std::fs::write(&third_party_part, b"other-app-partial").unwrap();
    std::fs::write(&existing_user_file, b"keep-me").unwrap();

    // 预写 settings.json 指向独立 custom_download_dir
    let custom_settings = AppSettings {
        download_dir: custom_dl.to_string_lossy().to_string(),
        ..AppSettings::default()
    };
    std::fs::write(
        tmp_data.path().join("settings.json"),
        serde_json::to_string_pretty(&custom_settings).unwrap(),
    )
    .unwrap();

    let engine = QDropEngine::new(Some(tmp_data.path().to_path_buf())).unwrap();
    assert_eq!(engine.resolve_download_dir(), custom_dl);
    assert!(!stale_part.exists(), "启动时应清理 downloadDir 中残留的 .qdrop-*.part 文件");
    assert!(third_party_part.exists(), "启动清理绝不可误删第三方软件的 .part 文件");
    assert!(existing_user_file.exists(), "启动清理绝不可删除普通用户文件");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = engine.build_router();
    tokio::spawn(async move {
        let svc = router.into_make_service_with_connect_info::<SocketAddr>();
        axum::serve(listener, svc).await.unwrap();
    });
    let base = format!("http://127.0.0.1:{}", addr.port());
    let tok = engine.security_config().token;

    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(b"hello-custom-download-dir".to_vec())
            .file_name("验收笔记.txt")
            .mime_str("text/plain")
            .unwrap(),
    );
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/api/upload?t={}", base, tok))
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let items: Vec<RoomItem> = resp.json().await.unwrap();
    assert_eq!(items.len(), 1);
    let meta = items[0].file_meta.as_ref().unwrap();
    assert_eq!(meta.file_name, "验收笔记.txt", "房间展示文件名应保留清洗后的原名");

    let saved_path = PathBuf::from(meta.local_path.as_deref().expect("应返回 local_path"));
    assert_eq!(saved_path.parent(), Some(custom_dl.as_path()), "上传文件必须落入 custom_download_dir");
    let saved_name = saved_path.file_name().unwrap().to_str().unwrap();
    assert!(
        is_17_digit_ts_prefix(saved_name) && saved_name.ends_with(".txt"),
        "落盘文件名应符合 ^\\d{{17}}_.+\\.txt$: {}",
        saved_name
    );
    assert!(saved_path.exists());
    assert_eq!(std::fs::read(&saved_path).unwrap(), b"hello-custom-download-dir");

    // 确认 data_dir/files 保持为空（无多余落盘与残留 .part）
    let data_files: Vec<_> = std::fs::read_dir(tmp_data.path().join("files"))
        .unwrap()
        .flatten()
        .collect();
    assert!(data_files.is_empty(), "data_dir/files 应保持为空，实际: {:?}", data_files);

    // clear_room 绝不可删除保存在 custom_download_dir 中的正式接收文件
    engine.clear_room(false);
    assert!(engine.list_items().is_empty());
    assert!(saved_path.exists(), "clear_room 绝不得删除用户 downloadDir 中的正式接收文件");
    assert!(existing_user_file.exists(), "clear_room 绝不得删除用户原有文件");
}

#[tokio::test]
async fn test_export_room_zip_to_download_dir() {
    let tmp_data = tempfile::tempdir().expect("创建临时 data_dir 失败");
    let tmp_dl = tempfile::tempdir().expect("创建临时 download_dir 失败");
    let tmp_src = tempfile::tempdir().expect("创建临时源目录失败");
    let custom_dl = tmp_dl.path().to_path_buf();

    let custom_settings = AppSettings {
        download_dir: custom_dl.to_string_lossy().to_string(),
        ..AppSettings::default()
    };
    std::fs::write(
        tmp_data.path().join("settings.json"),
        serde_json::to_string_pretty(&custom_settings).unwrap(),
    )
    .unwrap();

    let engine = QDropEngine::new(Some(tmp_data.path().to_path_buf())).unwrap();
    assert_eq!(engine.resolve_download_dir(), custom_dl);

    // 1. 空房间调用必须返回 Err
    assert!(
        engine.export_room_zip(None).await.is_err(),
        "空房间打包 ZIP 应返回错误"
    );

    // 2. 放入 2 个同名普通文件（检验去重）+ 1 个文本条目 + 1 个 single_use 文件
    let dir1 = tmp_src.path().join("dir1");
    let dir2 = tmp_src.path().join("dir2");
    std::fs::create_dir_all(&dir1).unwrap();
    std::fs::create_dir_all(&dir2).unwrap();

    let f1 = dir1.join("dup.txt");
    let f2 = dir2.join("dup.txt");
    let f_once = dir1.join("secret_once.txt");
    std::fs::write(&f1, b"first-zip-copy").unwrap();
    std::fs::write(&f2, b"second-zip-copy").unwrap();
    std::fs::write(&f_once, b"burn-after-read").unwrap();

    let added_normal = engine
        .add_local_files(vec![f1, f2], Some(false), None)
        .unwrap();
    assert_eq!(added_normal.len(), 2);
    let _added_once = engine
        .add_local_files(vec![f_once], Some(true), None)
        .unwrap();
    let text_item = engine
        .add_text_item(
            AddTextRequest {
                content: "纯文本不应被打包进 ZIP".to_string(),
                mime_type: None,
                device_name: None,
                title: Some("备注".to_string()),
                ttl_secs: None,
            },
            true,
            "host".to_string(),
        )
        .unwrap();

    // 3. 打包整个房间
    let res = engine
        .export_room_zip(None)
        .await
        .expect("打包房间 ZIP 应成功");
    assert_eq!(res.file_count, 2, "应自动排除纯文本与 single_use 文件");
    assert!(res.size_bytes > 0);
    assert!(
        is_17_digit_ts_prefix(&res.file_name) && &res.file_name[18..] == "QDrop_bundle.zip",
        "文件名应符合 ^\\d{{17}}_QDrop_bundle\\.zip$: {}",
        res.file_name
    );

    let zip_path = PathBuf::from(&res.local_path);
    assert_eq!(zip_path.parent(), Some(custom_dl.as_path()));
    assert!(zip_path.exists());
    assert_eq!(std::fs::metadata(&zip_path).unwrap().len(), res.size_bytes);

    let zip_bytes = std::fs::read(&zip_path).unwrap();
    assert!(
        zip_bytes.starts_with(b"PK\x03\x04"),
        "文件头必须为 ZIP 魔数 PK\\x03\\x04"
    );

    let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes)).expect("导出的 ZIP 应可正常解压");
    assert_eq!(archive.len(), 2);
    let mut names = Vec::new();
    let mut contents = Vec::new();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).unwrap();
        names.push(entry.name().to_string());
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).unwrap();
        contents.push(buf);
    }
    assert!(names.contains(&"dup.txt".to_string()));
    assert!(names.contains(&"dup (1).txt".to_string()));
    assert!(!names.contains(&"secret_once.txt".to_string()));
    assert!(contents.contains(&b"first-zip-copy".to_vec()));
    assert!(contents.contains(&b"second-zip-copy".to_vec()));

    // 无残留 .part 文件
    let has_part = std::fs::read_dir(&custom_dl)
        .unwrap()
        .flatten()
        .any(|e| e.file_name().to_string_lossy().ends_with(".part"));
    assert!(!has_part, "download_dir 不应残留任何 .part 文件");

    // 4. 仅传纯文本 ID 返回 Err；指定单个文件 ID 时只打包 1 个
    assert!(
        engine
            .export_room_zip(Some(vec![text_item.id.clone()]))
            .await
            .is_err(),
        "仅指定纯文本条目 ID 应返回错误"
    );
    let single_res = engine
        .export_room_zip(Some(vec![added_normal[0].id.clone()]))
        .await
        .expect("按单个 ID 打包 ZIP 应成功");
    assert_eq!(single_res.file_count, 1);
    assert!(PathBuf::from(&single_res.local_path).exists());
}

// ============================================================================
// Round 10 性能优化回归测试
// ============================================================================

#[tokio::test]
async fn test_thumb_immutable_etag_304_and_concurrent_singleflight() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let img_path = tmp.path().join("concurrent.png");
    // 尺寸超过 480 * 1.25 = 600，确保 w=360（量化至 480 档）走完整的单飞缩放与 JPEG 编码缓存路径
    let img = image::RgbaImage::from_pixel(1024, 768, image::Rgba([45, 160, 240, 255]));
    img.save(&img_path).unwrap();

    let added = engine.add_local_files(vec![img_path], None, None).unwrap();
    let id = added[0].id.clone();

    let client = reqwest::Client::new();
    // 1. 并发 12 个同 (item_id, width) 请求，走单飞去重 + Semaphore 限流，全部应返回 200 JPEG
    let mut handles = Vec::new();
    for _ in 0..12 {
        let c = client.clone();
        let url = format!("{}/thumbs/{}?w=360&t={}", base, id, tok);
        handles.push(tokio::spawn(async move {
            let resp = c.get(url).send().await.unwrap();
            assert_eq!(resp.status(), 200);
            assert_eq!(
                resp.headers().get("cache-control").unwrap(),
                "private, max-age=31536000, immutable"
            );
            let etag = resp
                .headers()
                .get("etag")
                .expect("缩略图响应必须包含 ETag")
                .to_str()
                .unwrap()
                .to_string();
            let bytes = resp.bytes().await.unwrap();
            assert!(bytes.len() > 100);
            assert_eq!(&bytes[0..2], &[0xFF, 0xD8], "缩略图应为合法 JPEG");
            (etag, bytes.len())
        }));
    }

    let mut first_etag: Option<String> = None;
    let mut first_len: Option<usize> = None;
    for h in handles {
        let (etag, len) = h.await.unwrap();
        if let Some(ref expected) = first_etag {
            assert_eq!(&etag, expected);
            assert_eq!(len, first_len.unwrap());
        } else {
            first_etag = Some(etag);
            first_len = Some(len);
        }
    }

    // 2. 携带 If-None-Match 命中 ETag 应直接返回 304 Not Modified
    let etag = first_etag.unwrap();
    let not_mod = client
        .get(format!("{}/thumbs/{}?w=360&t={}", base, id, tok))
        .header("If-None-Match", &etag)
        .send()
        .await
        .unwrap();
    assert_eq!(not_mod.status(), 304);
    assert_eq!(
        not_mod.headers().get("cache-control").unwrap(),
        "private, max-age=31536000, immutable"
    );
    assert_eq!(not_mod.headers().get("etag").unwrap().to_str().unwrap(), etag);
}

#[tokio::test]
async fn test_file_etag_304_respects_single_use() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let normal_path = tmp.path().join("cacheable.txt");
    let once_path = tmp.path().join("once_no_304.txt");
    std::fs::write(&normal_path, b"normal-cacheable-file-body").unwrap();
    std::fs::write(&once_path, b"single-use-must-not-304").unwrap();

    let normal = engine
        .add_local_files(vec![normal_path], Some(false), None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    let once = engine
        .add_local_files(vec![once_path.clone()], Some(true), None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();

    let client = reqwest::Client::new();

    // 1. 普通文件：首次 200 获取 ETag，再带 If-None-Match 返回 304；带 Range 时不返回 304 而返回 206
    let r1 = client
        .get(format!("{}/files/{}?t={}", base, normal.id, tok))
        .header("Accept-Encoding", "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 200);
    assert!(
        r1.headers().get("content-encoding").is_none(),
        "/files/ 不得启用 gzip 压缩"
    );
    let normal_etag = r1.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert_eq!(r1.bytes().await.unwrap().as_ref(), b"normal-cacheable-file-body");

    let r_304 = client
        .get(format!("{}/files/{}?t={}", base, normal.id, tok))
        .header("If-None-Match", &normal_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(r_304.status(), 304);
    assert_eq!(
        r_304.headers().get("etag").unwrap().to_str().unwrap(),
        normal_etag
    );

    let r_range = client
        .get(format!("{}/files/{}?t={}", base, normal.id, tok))
        .header("If-None-Match", &normal_etag)
        .header("Range", "bytes=0-5")
        .send()
        .await
        .unwrap();
    assert_eq!(r_range.status(), 206);
    assert_eq!(r_range.bytes().await.unwrap().as_ref(), b"normal");

    // 2. 阅后即焚文件：一律发 Cache-Control: no-store 且绝不下发 ETag，也不返回 304
    let su_view = client
        .get(format!("{}/files/{}?view=1&t={}", base, once.id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(su_view.status(), 200);
    assert_eq!(
        su_view.headers().get("cache-control").unwrap().to_str().unwrap(),
        "no-store",
        "阅后即焚文件所有响应必须带 Cache-Control: no-store"
    );
    assert!(
        su_view.headers().get("etag").is_none(),
        "阅后即焚文件绝不得下发 ETag"
    );
    let _ = su_view.bytes().await.unwrap();

    let su_retry = client
        .get(format!("{}/files/{}?view=1&t={}", base, once.id, tok))
        .header("If-None-Match", "*")
        .send()
        .await
        .unwrap();
    assert_eq!(
        su_retry.status(),
        200,
        "阅后即焚文件绝不能命中 If-None-Match 返回 304"
    );
    assert_eq!(su_retry.bytes().await.unwrap().as_ref(), b"single-use-must-not-304");
    assert!(once_path.exists());
}

#[test]
fn test_prune_thumbs_dir_evicts_oldest_and_expired() {
    use std::time::{Duration, SystemTime};

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let now = SystemTime::now();

    let write_with_age = |name: &str, size: usize, age_secs: u64| {
        let p = dir.join(name);
        let f = std::fs::File::create(&p).unwrap();
        let data = vec![0xAAu8; size];
        std::io::Write::write_all(&mut (&f), &data).unwrap();
        f.set_modified(now - Duration::from_secs(age_secs)).unwrap();
        p
    };

    // 1. 超过 120 秒安全阈值的残留 .tmp 与超过 7 天过期文件应被优先清理
    let tmp_file = write_with_age("stale_240.123.tmp", 50, 180);
    let expired = write_with_age("expired_240.jpg", 100, 10 * 86400);
    // 2. 三个未过期文件（各 100 字节），容量上限设为 220 字节，应淘汰最旧的 old_a
    let old_a = write_with_age("old_a_240.jpg", 100, 3600);
    let mid_b = write_with_age("mid_b_240.jpg", 100, 1800);
    let new_c = write_with_age("new_c_240.jpg", 100, 60);

    let removed = qdrop_core::storage::prune_thumbs_dir(dir, 220, 7 * 86400);
    assert_eq!(removed, 3, "应删除 .tmp + 过期文件 + 最旧超容文件");
    assert!(!tmp_file.exists());
    assert!(!expired.exists());
    assert!(!old_a.exists());
    assert!(mid_b.exists());
    assert!(new_c.exists());
}

#[tokio::test]
async fn test_static_assets_cache_control_etag_304_and_gzip() {
    let (_engine, base, _tmp) = spawn_test_server().await;
    let client = reqwest::Client::new();

    // 1. 根路径 index.html：no-cache + ETag + gzip + If-None-Match 304
    let idx = client
        .get(format!("{}/", base))
        .header("Accept-Encoding", "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(idx.status(), 200);
    assert_eq!(idx.headers().get("cache-control").unwrap(), "no-cache");
    let idx_etag = idx
        .headers()
        .get("etag")
        .expect("index.html 必须包含 ETag")
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        idx_etag.starts_with("W/\""),
        "gzip 兼容静态资源 ETag 应为弱标签 W/\"...\"，实际: {}",
        idx_etag
    );
    assert_eq!(
        idx.headers().get("content-encoding").and_then(|v| v.to_str().ok()),
        Some("gzip"),
        "HTML 静态资源应支持 gzip 压缩"
    );

    let idx_304 = client
        .get(format!("{}/", base))
        .header("If-None-Match", &idx_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(idx_304.status(), 304);
    assert_eq!(idx_304.headers().get("cache-control").unwrap(), "no-cache");
    assert_eq!(
        idx_304.headers().get("etag").unwrap().to_str().unwrap(),
        idx_etag
    );

    // 2. 若内嵌了 assets/* 或 icons/* 资源，验证强缓存 immutable + ETag + 304
    let immutable_path = qdrop_core::WebAssets::iter()
        .find(|p| p.starts_with("assets/") || p.starts_with("icons/"))
        .map(|p| p.to_string());
    if let Some(asset_path) = immutable_path {
        let a_resp = client
            .get(format!("{}/{}", base, asset_path))
            .send()
            .await
            .unwrap();
        assert_eq!(a_resp.status(), 200);
        assert_eq!(
            a_resp.headers().get("cache-control").unwrap(),
            "public, max-age=31536000, immutable"
        );
        let a_etag = a_resp
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();

        let a_304 = client
            .get(format!("{}/{}", base, asset_path))
            .header("If-None-Match", &a_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(a_304.status(), 304);
        assert_eq!(
            a_304.headers().get("cache-control").unwrap(),
            "public, max-age=31536000, immutable"
        );
    }
}

// ============================================================================
// Round 11 审查问题修复回归测试 (M2 / M3 / M4)
// ============================================================================

#[tokio::test]
async fn test_thumb_cache_invalidates_when_source_file_replaced() {
    use std::time::{Duration, SystemTime};

    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    // 1. 写入纯红 240x180 PNG 并生成缩略图缓存
    let img_path = tmp.path().join("replaceable.png");
    let red_img = image::RgbImage::from_pixel(240, 180, image::Rgb([230, 30, 30]));
    red_img.save(&img_path).unwrap();

    let added = engine
        .add_local_files(vec![img_path.clone()], None, None)
        .unwrap();
    let id = added[0].id.clone();

    let client = reqwest::Client::new();
    let r1 = client
        .get(format!("{}/thumbs/{}?w=240&t={}", base, id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 200);
    let etag1 = r1.headers().get("etag").unwrap().to_str().unwrap().to_string();
    let bytes1 = r1.bytes().await.unwrap();
    let dec1 = image::load_from_memory(&bytes1).unwrap().to_rgb8();
    let p1 = dec1.get_pixel(dec1.width() / 2, dec1.height() / 2);
    assert!(p1[0] > 180 && p1[2] < 80, "首张缩略图应偏红，实际 RGB={:?}", p1.0);

    // 2. 同路径替换为纯蓝 300x200 PNG 并推进 mtime，验证缓存键失效且返回新图 + 新 ETag
    let blue_img = image::RgbImage::from_pixel(300, 200, image::Rgb([20, 60, 235]));
    blue_img.save(&img_path).unwrap();
    let f = std::fs::OpenOptions::new().write(true).open(&img_path).unwrap();
    f.set_modified(SystemTime::now() + Duration::from_secs(5))
        .unwrap();
    drop(f);

    let r2 = client
        .get(format!("{}/thumbs/{}?w=240&t={}", base, id, tok))
        .header("If-None-Match", &etag1)
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 200, "同名替换后携带旧 ETag 必须重新返回 200");
    let etag2 = r2.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert_ne!(etag1, etag2, "源文件替换后 ETag 必须变化");
    let bytes2 = r2.bytes().await.unwrap();
    let dec2 = image::load_from_memory(&bytes2).unwrap().to_rgb8();
    let p2 = dec2.get_pixel(dec2.width() / 2, dec2.height() / 2);
    assert!(
        p2[2] > 180 && p2[0] < 80,
        "替换后的缩略图应偏蓝而非旧缓存红色，实际 RGB={:?}",
        p2.0
    );

    // 3. 删除条目后，thumbs_dir 中该 id 对应的所有版本缓存文件均应被清理
    assert!(engine.remove_item(&id, "deleted").unwrap());
    let prefix = format!("{}_", id);
    let leftover = std::fs::read_dir(engine.storage().thumbs_dir())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
        .count();
    assert_eq!(leftover, 0, "删除条目后不应残留任何 {id}_* 缩略图缓存文件");
}

#[tokio::test]
async fn test_thumb_singleflight_propagates_422_error_without_500() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    // 1. 构造合法 PNG 文件头 + 30000x30000 IHDR（不分配像素，直接触发 into_dimensions -> 422）
    let mut oversized_png = Vec::new();
    oversized_png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]); // PNG signature
    let mut ihdr = Vec::with_capacity(17);
    ihdr.extend_from_slice(b"IHDR");
    ihdr.extend_from_slice(&30_000u32.to_be_bytes());
    ihdr.extend_from_slice(&30_000u32.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(2); // color type RGB
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(&ihdr);
    let crc = hasher.finalize();
    oversized_png.extend_from_slice(&13u32.to_be_bytes());
    oversized_png.extend_from_slice(&ihdr);
    oversized_png.extend_from_slice(&crc.to_be_bytes());
    // 附带空 IDAT + IEND，使 png 解码器顺利完成头部信息读取并返回 (30000, 30000)
    let idat: &[u8] = b"IDAT";
    let mut idat_hasher = crc32fast::Hasher::new();
    idat_hasher.update(idat);
    oversized_png.extend_from_slice(&0u32.to_be_bytes());
    oversized_png.extend_from_slice(idat);
    oversized_png.extend_from_slice(&idat_hasher.finalize().to_be_bytes());
    oversized_png.extend_from_slice(&0u32.to_be_bytes());
    oversized_png.extend_from_slice(b"IEND");
    oversized_png.extend_from_slice(&0xAE42_6082u32.to_be_bytes());

    let over_path = tmp.path().join("oversized.png");
    std::fs::write(&over_path, &oversized_png).unwrap();
    let corrupt_path = tmp.path().join("corrupt.png");
    std::fs::write(&corrupt_path, b"not-a-valid-png-payload").unwrap();

    let added = engine
        .add_local_files(vec![over_path, corrupt_path], None, None)
        .unwrap();
    let over_id = added[0].id.clone();
    let corrupt_id = added[1].id.clone();

    let client = reqwest::Client::new();

    // 2. 并发 12 请求超限图片：必须全部返回 422 IMAGE_TOO_LARGE，零 500
    let mut handles_422 = Vec::new();
    for _ in 0..12 {
        let c = client.clone();
        let url = format!("{}/thumbs/{}?w=360&t={}", base, over_id, tok);
        handles_422.push(tokio::spawn(async move {
            let resp = c.get(url).send().await.unwrap();
            let status = resp.status();
            let body = resp.text().await.unwrap();
            (status, body)
        }));
    }
    for h in handles_422 {
        let (status, body) = h.await.unwrap();
        assert_eq!(
            status, 422,
            "超限图片并发单飞请求必须全部返回 422 而非 500，实际 {}: {}",
            status, body
        );
        assert!(body.contains("IMAGE_TOO_LARGE"));
    }

    // 3. 并发 12 请求损坏图片：必须全部返回 400 BAD_REQUEST，零 500
    let mut handles_400 = Vec::new();
    for _ in 0..12 {
        let c = client.clone();
        let url = format!("{}/thumbs/{}?w=360&t={}", base, corrupt_id, tok);
        handles_400.push(tokio::spawn(async move {
            let resp = c.get(url).send().await.unwrap();
            let status = resp.status();
            let body = resp.text().await.unwrap();
            (status, body)
        }));
    }
    for h in handles_400 {
        let (status, body) = h.await.unwrap();
        assert_eq!(
            status, 400,
            "损坏图片并发单飞请求必须全部返回 400 而非 500，实际 {}: {}",
            status, body
        );
    }
}

#[test]
fn test_prune_thumbs_dir_preserves_fresh_tmp_files() {
    use std::time::{Duration, SystemTime};

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let now = SystemTime::now();

    let write_with_age = |name: &str, size: usize, age_secs: u64| {
        let p = dir.join(name);
        let f = std::fs::File::create(&p).unwrap();
        let data = vec![0xBBu8; size];
        std::io::Write::write_all(&mut (&f), &data).unwrap();
        f.set_modified(now - Duration::from_secs(age_secs)).unwrap();
        p
    };

    let fresh_tmp = write_with_age("active_360_100_12345.aaa.tmp", 64, 10);
    let stale_tmp = write_with_age("orphan_360_100_12345.bbb.tmp", 64, 180);

    let removed = qdrop_core::storage::prune_thumbs_dir(dir, 1024 * 1024, 7 * 86400);
    assert_eq!(removed, 1, "应仅清理超过 120 秒的孤儿 .tmp 文件");
    assert!(fresh_tmp.exists(), "活跃写入中的新鲜 .tmp 文件绝不得被误删");
    assert!(!stale_tmp.exists(), "超龄孤儿 .tmp 文件应被清理");
}

// ============================================================================
// Round 17 高清缩略图引擎回归测试 (1440 分档 / 无损透传 / 超宽防压扁 / RGBA 白底)
// ============================================================================

#[test]
fn test_quantize_thumb_width_buckets_up_to_1440() {
    use qdrop_core::server::quantize_thumb_width;

    assert_eq!(quantize_thumb_width(1), 320);
    assert_eq!(quantize_thumb_width(240), 320);
    assert_eq!(quantize_thumb_width(320), 320);
    assert_eq!(quantize_thumb_width(360), 480);
    assert_eq!(quantize_thumb_width(480), 480);
    assert_eq!(quantize_thumb_width(720), 720);
    assert_eq!(quantize_thumb_width(1024), 1024);
    assert_eq!(quantize_thumb_width(1025), 1440);
    assert_eq!(quantize_thumb_width(1440), 1440);
    assert_eq!(quantize_thumb_width(4096), 1440);
}

#[tokio::test]
async fn test_file_force_download_bypasses_304_and_sets_no_store() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    let path = tmp.path().join("photo_repeat_dl.png");
    let img = image::RgbImage::from_pixel(64, 64, image::Rgb([10, 120, 220]));
    img.save(&path).unwrap();
    let orig_bytes = std::fs::read(&path).unwrap();

    let item = engine
        .add_local_files(vec![path], Some(false), None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();

    let client = reqwest::Client::new();

    // 1. ?view=1 仍正常返回 ETag 并在携带 If-None-Match 时返回 304 Not Modified
    let view_r1 = client
        .get(format!("{}/files/{}?view=1&t={}", base, item.id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(view_r1.status(), 200);
    let view_etag = view_r1
        .headers()
        .get("etag")
        .expect("?view=1 必须返回 ETag")
        .to_str()
        .unwrap()
        .to_string();
    let _ = view_r1.bytes().await.unwrap();

    let view_304 = client
        .get(format!("{}/files/{}?view=1&t={}", base, item.id, tok))
        .header("If-None-Match", &view_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(view_304.status(), 304, "?view=1 命中 If-None-Match 仍应返回 304");

    // 2. ?download=1 即使携带匹配 ETag 也绝不能返回 304，必须返回 200 + attachment + no-store 且非 singleUse 保留 ETag（兼容 If-Range 续传）
    for flag in ["1", "true"] {
        let dl = client
            .get(format!("{}/files/{}?download={}&t={}", base, item.id, flag, tok))
            .header("If-None-Match", &view_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(dl.status(), 200, "?download={} 携带 If-None-Match 必须返回 200", flag);
        let disp = dl
            .headers()
            .get("content-disposition")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            disp.starts_with("attachment"),
            "强制下载必须带 Content-Disposition: attachment，实际: {}",
            disp
        );
        assert_eq!(
            dl.headers()
                .get("cache-control")
                .expect("强制下载必须返回 Cache-Control: no-store")
                .to_str()
                .unwrap(),
            "no-store"
        );
        assert_eq!(
            dl.headers()
                .get("etag")
                .expect("非 singleUse 强制下载应保留 ETag 以兼容大文件 If-Range 续传")
                .to_str()
                .unwrap(),
            view_etag
        );
        assert_eq!(dl.bytes().await.unwrap().as_ref(), orig_bytes.as_slice());
    }
}

#[tokio::test]
async fn test_thumb_passthrough_wide_and_rgba_png() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    // 1. 1183x271 文字截图尺寸 PNG：在 w=1024 档位应无损透传原图
    let shot_path = tmp.path().join("text_shot.png");
    let shot_img = image::RgbImage::from_pixel(1183, 271, image::Rgb([245, 248, 252]));
    shot_img.save(&shot_path).unwrap();
    let orig_shot_bytes = std::fs::read(&shot_path).unwrap();

    // 2. 1080x2400 手机高清截屏 PNG：在 w=720 档位（<=4MB 且 <=2560x4096）应无损透传原图
    let phone_path = tmp.path().join("phone_shot.png");
    let phone_img = image::RgbImage::from_pixel(1080, 2400, image::Rgb([240, 244, 250]));
    phone_img.save(&phone_path).unwrap();
    let orig_phone_bytes = std::fs::read(&phone_path).unwrap();

    // 3. 2800x560 超宽 PNG（orig_w > 2560）：在 w=1024 档位应按宽度缩放为 1024x205 并写入 v2 JPEG 缓存
    let wide_path = tmp.path().join("wide_banner.png");
    let wide_img = image::RgbImage::from_pixel(2800, 560, image::Rgb([30, 120, 220]));
    wide_img.save(&wide_path).unwrap();

    // 4. 2800x420 RGBA 带全透明像素 PNG（orig_w > 2560）：在 w=1024 档位必须走重新编码并以白底合成（不黑底/不失败）
    let rgba_path = tmp.path().join("transparent.png");
    let rgba_img = image::RgbaImage::from_fn(2800, 420, |x, _y| {
        if x < 1400 {
            image::Rgba([0, 0, 0, 0]) // 左半全透明 -> 应合成为纯白
        } else {
            image::Rgba([20, 180, 120, 255]) // 右半纯绿青
        }
    });
    rgba_img.save(&rgba_path).unwrap();

    let added = engine
        .add_local_files(vec![shot_path, phone_path, wide_path, rgba_path], None, None)
        .unwrap();
    let shot_id = added[0].id.clone();
    let phone_id = added[1].id.clone();
    let wide_id = added[2].id.clone();
    let rgba_id = added[3].id.clone();

    let client = reqwest::Client::new();

    // 验证 1：1183x271 PNG 无损透传
    let r_shot = client
        .get(format!("{}/thumbs/{}?w=1024&t={}", base, shot_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r_shot.status(), 200);
    assert_eq!(
        r_shot.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/png",
        "中小体积 PNG 截图应无损透传 image/png"
    );
    let shot_etag = r_shot.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert!(
        shot_etag.starts_with("\"th2-"),
        "缩略图 ETag 应升级为 th2 版本，实际: {}",
        shot_etag
    );
    let shot_bytes = r_shot.bytes().await.unwrap();
    assert_eq!(shot_bytes.as_ref(), orig_shot_bytes.as_slice(), "透传字节必须与原图完全一致");
    let shot_cached_count = std::fs::read_dir(engine.storage().thumbs_dir())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(&format!("{}_", shot_id))
        })
        .count();
    assert_eq!(shot_cached_count, 0, "原图无损透传不应在 thumbs_dir 写入重复缓存文件");

    // 验证 2：1080x2400 手机截屏在 w=720 无损透传；但在 w=320 紧凑胶片档位仍缩放为 JPEG
    let r_phone_hd = client
        .get(format!("{}/thumbs/{}?w=720&t={}", base, phone_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r_phone_hd.status(), 200);
    assert_eq!(
        r_phone_hd.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/png",
        "1080x2400 手机截屏在 w=720 应无损透传原图"
    );
    assert_eq!(
        r_phone_hd.bytes().await.unwrap().as_ref(),
        orig_phone_bytes.as_slice(),
        "1080x2400 手机截屏透传字节必须与原图完全一致"
    );
    let phone_hd_cached = std::fs::read_dir(engine.storage().thumbs_dir())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(&format!("{}_v2_720_", phone_id))
        })
        .count();
    assert_eq!(phone_hd_cached, 0, "手机截屏高清透传不应落盘重复缩略图");

    let r_phone_small = client
        .get(format!("{}/thumbs/{}?w=320&t={}", base, phone_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r_phone_small.status(), 200);
    assert_eq!(
        r_phone_small.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/jpeg",
        "紧凑档位 w=320 仍应缩放为 JPEG"
    );
    let phone_small_dec = image::load_from_memory(&r_phone_small.bytes().await.unwrap()).unwrap();
    assert!(
        phone_small_dec.width() <= 320 && phone_small_dec.height() <= 640,
        "w=320 缩放后尺寸应符合紧凑约束，实际: {}x{}",
        phone_small_dec.width(),
        phone_small_dec.height()
    );

    // 验证 3：2800x560 超宽图高质量缩放为 1024x205 且落盘 v2 缓存
    let r_wide = client
        .get(format!("{}/thumbs/{}?w=1024&t={}", base, wide_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r_wide.status(), 200);
    assert_eq!(
        r_wide.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/jpeg"
    );
    let wide_bytes = r_wide.bytes().await.unwrap();
    let wide_dec = image::load_from_memory(&wide_bytes).unwrap();
    assert_eq!(
        (wide_dec.width(), wide_dec.height()),
        (1024, 205),
        "2800x560 超宽图在 w=1024 应缩放为 1024x205"
    );
    let has_v2_cache = std::fs::read_dir(engine.storage().thumbs_dir())
        .unwrap()
        .flatten()
        .any(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.starts_with(&format!("{}_v2_1024_", wide_id)) && n.ends_with(".jpg")
        });
    assert!(has_v2_cache, "重编码缩略图应以 _v2_1024_*.jpg 命名缓存");

    // 验证 4：RGBA 透明 PNG 成功生成缩略图且透明区为白底而非黑底
    let r_rgba = client
        .get(format!("{}/thumbs/{}?w=1024&t={}", base, rgba_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(r_rgba.status(), 200);
    assert_eq!(
        r_rgba.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/jpeg"
    );
    let rgba_bytes = r_rgba.bytes().await.unwrap();
    let rgba_dec = image::load_from_memory(&rgba_bytes).unwrap().to_rgb8();
    assert_eq!(rgba_dec.width(), 1024);
    let left_px = rgba_dec.get_pixel(100, rgba_dec.height() / 2);
    assert!(
        left_px[0] > 240 && left_px[1] > 240 && left_px[2] > 240,
        "透明区域与白底 alpha-blend 后应接近纯白，实际 RGB={:?}",
        left_px.0
    );
    let right_px = rgba_dec.get_pixel(900, rgba_dec.height() / 2);
    assert!(
        right_px[1] > 140 && right_px[0] < 60,
        "不透明青绿区域应保持原色，实际 RGB={:?}",
        right_px.0
    );

    // 验证 5：删除 wide_id 后，_v2_ 缓存文件应被彻底清理
    assert!(engine.remove_item(&wide_id, "deleted").unwrap());
    let leftover = std::fs::read_dir(engine.storage().thumbs_dir())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(&format!("{}_", wide_id))
        })
        .count();
    assert_eq!(leftover, 0, "删除条目后不应残留 _v2_ 缩略图缓存文件");
}

// ============================================================================
// Round 18 核心链路安全与稳定性修复回归测试
// ============================================================================

#[tokio::test]
async fn test_xss_view_query_blocks_active_and_non_whitelist_types() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;
    let client = reqwest::Client::new();

    // 1. 伪装未知扩展名 + 各类危险 MIME 上传
    let dangerous_mimes = [
        ("xslt_evil.foo", "application/xslt+xml"),
        ("xsl_evil.foo", "text/xsl"),
        ("wap_evil.foo", "application/vnd.wap.xhtml+xml"),
        ("math_evil.foo", "application/mathml+xml"),
        ("rss_evil.foo", "application/rss+xml"),
        ("mixed_evil.foo", "multipart/x-mixed-replace"),
        ("script_evil.foo", "application/ecmascript"),
    ];

    for (fname, mime) in dangerous_mimes {
        assert!(
            sanitize::is_active_dangerous_type(fname, mime),
            "{} ({}) 必须被判定为危险类型",
            fname,
            mime
        );
        assert!(!sanitize::is_inline_previewable(fname, mime));

        let form = reqwest::multipart::Form::new().part(
            "file",
            reqwest::multipart::Part::bytes(b"<evil/>".to_vec())
                .file_name(fname)
                .mime_str(mime)
                .unwrap(),
        );
        let up = client
            .post(format!("{}/api/upload?t={}", base, tok))
            .multipart(form)
            .send()
            .await
            .unwrap();
        assert_eq!(up.status(), 201);
        let items: Vec<RoomItem> = up.json().await.unwrap();
        let id = &items[0].id;

        let resp = client
            .get(format!("{}/files/{}?view=1&t={}", base, id, tok))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let disp = resp
            .headers()
            .get("content-disposition")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            disp.starts_with("attachment;"),
            "{} ({}) 即使带 ?view=1 也必须强制 attachment，实际: {}",
            fname,
            mime,
            disp
        );
        let csp = resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("sandbox") && csp.contains("default-src 'none'"));
    }

    // 2. 非白名单扩展名即使 MIME 为 octet-stream，带 ?view=1 也不得 inline
    let bin_path = tmp.path().join("opaque.xyz");
    std::fs::write(&bin_path, b"opaque-bytes").unwrap();
    let bin_item = engine
        .add_local_files(vec![bin_path], None, None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    let bin_resp = client
        .get(format!("{}/files/{}?view=1&t={}", base, bin_item.id, tok))
        .send()
        .await
        .unwrap();
    assert!(bin_resp
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("attachment;"));
    assert!(bin_resp
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("sandbox"));

    // 3. 安全扩展名 (.xslt/.mathml 禁止，.txt 允许 inline)
    assert!(sanitize::is_active_dangerous_type("a.xslt", "application/octet-stream"));
    assert!(sanitize::is_active_dangerous_type("a.mathml", "application/octet-stream"));
    assert!(sanitize::is_active_dangerous_type("a.xhtml", "application/octet-stream"));
    assert!(sanitize::is_active_dangerous_type("a.xml", "application/octet-stream"));

    let txt_path = tmp.path().join("safe.txt");
    std::fs::write(&txt_path, b"hello safe text").unwrap();
    let txt_item = engine
        .add_local_files(vec![txt_path], None, None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    let txt_resp = client
        .get(format!("{}/files/{}?view=1&t={}", base, txt_item.id, tok))
        .send()
        .await
        .unwrap();
    assert!(txt_resp
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("inline;"));
}

#[tokio::test]
async fn test_peer_drop_blocked_when_pin_enabled_and_preserves_peer_id() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let client = reqwest::Client::new();

    // 1. 未开启 PIN 时，multipart 直传应成功并写入校验后的 peer_id 作为 sender_client_id
    let form_ok = reqwest::multipart::Form::new()
        .text("deviceName", "PeerB")
        .text("clientId", "spoofed_id")
        .part(
            "file",
            reqwest::multipart::Part::bytes(b"peer-bytes".to_vec())
                .file_name("from_peer.txt")
                .mime_str("text/plain")
                .unwrap(),
        );
    let r_ok = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", "real_peer_id_42")
        .multipart(form_ok)
        .send()
        .await
        .unwrap();
    assert_eq!(r_ok.status(), 201);
    let items: Vec<RoomItem> = r_ok.json().await.unwrap();
    assert_eq!(items[0].sender_client_id, "real_peer_id_42");

    // 2. 开启 PIN 保护后，文本与 multipart 分支必须均返回 403 PIN_REQUIRED
    let mut sec = engine.security_config();
    sec.require_pin = true;
    sec.pin = Some("1234".to_string());
    engine.update_security(sec);

    let r_text_blocked = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", "real_peer_id_42")
        .json(&AddTextRequest {
            content: "bypass attempt".to_string(),
            mime_type: None,
            device_name: Some("PeerB".to_string()),
            title: None,
            ttl_secs: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(r_text_blocked.status(), 403);
    assert!(r_text_blocked.text().await.unwrap().contains("PIN_REQUIRED"));

    let form_blocked = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(b"bypass".to_vec())
            .file_name("bypass.bin")
            .mime_str("application/octet-stream")
            .unwrap(),
    );
    let r_file_blocked = client
        .post(format!("{}/api/peer/drop", base))
        .header("X-QDrop-Peer-Id", "real_peer_id_42")
        .multipart(form_blocked)
        .send()
        .await
        .unwrap();
    assert_eq!(r_file_blocked.status(), 403);
    assert!(r_file_blocked.text().await.unwrap().contains("PIN_REQUIRED"));
}

#[tokio::test]
async fn test_single_use_head_tail_range_managed_delete_and_concurrency() {
    let tmp_data = tempfile::tempdir().unwrap();
    let tmp_dl = tempfile::tempdir().unwrap();
    let custom_dl = tmp_dl.path().to_path_buf();

    let custom_settings = AppSettings {
        download_dir: custom_dl.to_string_lossy().to_string(),
        ..AppSettings::default()
    };
    std::fs::write(
        tmp_data.path().join("settings.json"),
        serde_json::to_string_pretty(&custom_settings).unwrap(),
    )
    .unwrap();

    let engine = QDropEngine::new(Some(tmp_data.path().to_path_buf())).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = engine.build_router();
    tokio::spawn(async move {
        let svc = router.into_make_service_with_connect_info::<SocketAddr>();
        axum::serve(listener, svc).await.unwrap();
    });
    let base = format!("http://127.0.0.1:{}", addr.port());
    let tok = engine.security_config().token;
    let client = reqwest::Client::new();

    // 1. 0 字节阅后即焚上传：落入托管区 data_dir/files；HEAD 绝不误烧；GET 下载后真删磁盘文件
    let form_empty = reqwest::multipart::Form::new()
        .part(
            "file",
            reqwest::multipart::Part::bytes(Vec::new())
                .file_name("zero.txt")
                .mime_str("text/plain")
                .unwrap(),
        )
        .text("singleUse", "true"); // 故意放在 file 字段之后，验证迁移逻辑
    let up_empty = client
        .post(format!("{}/api/upload?t={}", base, tok))
        .multipart(form_empty)
        .send()
        .await
        .unwrap();
    assert_eq!(up_empty.status(), 201);
    let empty_items: Vec<RoomItem> = up_empty.json().await.unwrap();
    let empty_id = empty_items[0].id.clone();
    let empty_path = PathBuf::from(
        empty_items[0]
            .file_meta
            .as_ref()
            .unwrap()
            .local_path
            .as_deref()
            .unwrap(),
    );
    assert!(
        empty_path.starts_with(engine.storage().files_dir()),
        "singleUse 上传文件必须落入托管区 data_dir/files，实际: {:?}",
        empty_path
    );
    assert!(empty_path.exists());

    let head_resp = client
        .head(format!("{}/files/{}?download=1&t={}", base, empty_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status(), 200);
    assert_eq!(head_resp.headers().get("cache-control").unwrap(), "no-store");
    assert!(head_resp.headers().get("etag").is_none());
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert!(engine.get_item(&empty_id).is_some(), "HEAD 请求绝不得误烧 0 字节 singleUse");
    assert!(empty_path.exists());

    let get_empty = client
        .get(format!("{}/files/{}?download=1&t={}", base, empty_id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(get_empty.status(), 200);
    let _ = get_empty.bytes().await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(engine.get_item(&empty_id).is_none());
    assert!(!empty_path.exists(), "singleUse 自毁后必须真正删除托管区磁盘文件");

    // 2. Safari 末字节探测 Range: bytes=(N-1)-(N-1) 绝不得误烧阅后即焚文件
    let payload = b"0123456789abcdef".to_vec();
    let form_su = reqwest::multipart::Form::new()
        .text("singleUse", "true")
        .part(
            "file",
            reqwest::multipart::Part::bytes(payload.clone())
                .file_name("burn_tail.bin")
                .mime_str("application/octet-stream")
                .unwrap(),
        );
    let up_su = client
        .post(format!("{}/api/upload?t={}", base, tok))
        .multipart(form_su)
        .send()
        .await
        .unwrap();
    assert_eq!(up_su.status(), 201);
    let su_items: Vec<RoomItem> = up_su.json().await.unwrap();
    let su_id = su_items[0].id.clone();
    let su_path = PathBuf::from(
        su_items[0]
            .file_meta
            .as_ref()
            .unwrap()
            .local_path
            .as_deref()
            .unwrap(),
    );
    assert!(su_path.starts_with(engine.storage().files_dir()));

    let tail_probe = client
        .get(format!("{}/files/{}?download=1&t={}", base, su_id, tok))
        .header("Range", format!("bytes={}-{}", payload.len() - 1, payload.len() - 1))
        .send()
        .await
        .unwrap();
    assert_eq!(tail_probe.status(), 206);
    assert_eq!(tail_probe.bytes().await.unwrap().as_ref(), b"f");
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert!(
        engine.get_item(&su_id).is_some(),
        "Safari 末字节 Range 探测不得误烧 singleUse"
    );
    assert!(su_path.exists());

    // 3. 并发双读 singleUse：原子认领确保最多 1 个 200，另一个 409/404
    let mut c_handles = Vec::new();
    for _ in 0..4 {
        let c = client.clone();
        let url = format!("{}/files/{}?download=1&t={}", base, su_id, tok);
        c_handles.push(tokio::spawn(async move {
            let r = c.get(url).send().await.unwrap();
            let status = r.status();
            let bytes = if status.is_success() {
                r.bytes().await.unwrap().to_vec()
            } else {
                Vec::new()
            };
            (status, bytes)
        }));
    }
    let mut ok_count = 0;
    for h in c_handles {
        let (st, bytes) = h.await.unwrap();
        if st == 200 {
            ok_count += 1;
            assert_eq!(bytes, payload);
        } else {
            assert!(
                st == 409 || st == 404,
                "并发抢读 singleUse 失败方必须返回 409 或 404，实际: {}",
                st
            );
        }
    }
    assert_eq!(ok_count, 1, "并发请求同一 singleUse 文件只能成功下载 1 次");
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(engine.get_item(&su_id).is_none());
    assert!(!su_path.exists(), "singleUse 完整下载后托管区文件应彻底删除");
}

#[test]
fn test_mdns_safe_peer_ip_filter() {
    use qdrop_core::discovery::is_safe_peer_ip;
    use std::net::Ipv6Addr;

    // 接受：RFC1918 私网、Tailscale CGNAT、IPv6 ULA
    assert!(is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20))));
    assert!(is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))));
    assert!(is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1))));
    assert!(is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 1, 2))));
    assert!(is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(100, 127, 255, 254))));
    assert!(is_safe_peer_ip(IpAddr::V6("fd00::1".parse::<Ipv6Addr>().unwrap())));

    // 拒绝：loopback、link-local、未指定、公网、IPv6 link-local / ::1
    assert!(!is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
    assert!(!is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))));
    assert!(!is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0))));
    assert!(!is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));
    assert!(!is_safe_peer_ip(IpAddr::V4(Ipv4Addr::new(224, 0, 0, 251))));
    assert!(!is_safe_peer_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
    assert!(!is_safe_peer_ip(IpAddr::V6(Ipv6Addr::UNSPECIFIED)));
    assert!(!is_safe_peer_ip(IpAddr::V6("fe80::1".parse::<Ipv6Addr>().unwrap())));
    assert!(!is_safe_peer_ip(IpAddr::V6("2001:4860:4860::8888".parse::<Ipv6Addr>().unwrap())));
}

#[test]
fn test_cleanup_stale_part_files_only_removes_qdrop_prefix() {
    let tmp = tempfile::tempdir().unwrap();
    let qdrop_part = tmp.path().join(".qdrop-abcd1234.part");
    let firefox_part = tmp.path().join("ubuntu.iso.part");
    let other_hidden = tmp.path().join(".other_temp.part");
    let normal = tmp.path().join("notes.txt");

    std::fs::write(&qdrop_part, b"q").unwrap();
    std::fs::write(&firefox_part, b"f").unwrap();
    std::fs::write(&other_hidden, b"o").unwrap();
    std::fs::write(&normal, b"n").unwrap();

    qdrop_core::storage::cleanup_stale_part_files(tmp.path());

    assert!(!qdrop_part.exists(), "应清理 .qdrop-*.part 临时文件");
    assert!(firefox_part.exists(), "绝不得误删第三方 .part 文件");
    assert!(other_hidden.exists(), "绝不得误删非 .qdrop- 前缀的隐藏 .part 文件");
    assert!(normal.exists(), "绝不得误删普通文件");
}

#[tokio::test]
async fn test_thumb_pixel_area_limit_422() {
    let (engine, base, tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;

    // 构造 10000x10000 PNG（单边 <= 24000，但总像素 100MP > 64MP）
    let mut big_area_png = Vec::new();
    big_area_png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = Vec::with_capacity(17);
    ihdr.extend_from_slice(b"IHDR");
    ihdr.extend_from_slice(&10_000u32.to_be_bytes());
    ihdr.extend_from_slice(&10_000u32.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    let mut h = crc32fast::Hasher::new();
    h.update(&ihdr);
    big_area_png.extend_from_slice(&13u32.to_be_bytes());
    big_area_png.extend_from_slice(&ihdr);
    big_area_png.extend_from_slice(&h.finalize().to_be_bytes());
    let mut idat_h = crc32fast::Hasher::new();
    idat_h.update(b"IDAT");
    big_area_png.extend_from_slice(&0u32.to_be_bytes());
    big_area_png.extend_from_slice(b"IDAT");
    big_area_png.extend_from_slice(&idat_h.finalize().to_be_bytes());
    big_area_png.extend_from_slice(&0u32.to_be_bytes());
    big_area_png.extend_from_slice(b"IEND");
    big_area_png.extend_from_slice(&0xAE42_6082u32.to_be_bytes());

    let p = tmp.path().join("huge_area.png");
    std::fs::write(&p, &big_area_png).unwrap();
    let item = engine
        .add_local_files(vec![p], None, None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();

    let client = reqwest::Client::new();
    let resp = client
        .get(format!("{}/thumbs/{}?w=320&t={}", base, item.id, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 422);
    assert!(resp.text().await.unwrap().contains("IMAGE_TOO_LARGE"));
}

#[tokio::test]
async fn test_upload_multipart_bounds_meta_and_discards_unknown_fields() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let tok = engine.security_config().token;
    let client = reqwest::Client::new();

    let form = reqwest::multipart::Form::new()
        .text("unknownGiant", "X".repeat(64 * 1024))
        .text("deviceName", "D".repeat(8192)) // > 4096 字节会被丢弃回落默认名
        .part(
            "file",
            reqwest::multipart::Part::bytes(b"ok-bytes".to_vec())
                .file_name("bounded.txt")
                .mime_str("text/plain")
                .unwrap(),
        );
    let resp = client
        .post(format!("{}/api/upload?t={}", base, tok))
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let items: Vec<RoomItem> = resp.json().await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].sender_device, "网页端设备");
}

#[tokio::test]
async fn test_token_disabled_does_not_emit_set_cookie() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let mut sec = engine.security_config();
    sec.token_enabled = false;
    engine.update_security(sec);

    let client = reqwest::Client::new();
    let resp = client
        .get(format!("{}/api/session?t=arbitrary_injected_val", base))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert!(
        resp.headers().get("set-cookie").is_none(),
        "token_enabled == false 时不得将 ?t= 原样写入 Set-Cookie"
    );
}

/// 发送一条带 mask 的 RFC 6455 Text 帧（供测试模拟客户端上行消息）。
async fn ws_send_text_frame(stream: &mut TcpStream, text: &str) {
    let payload = text.as_bytes();
    let mask = [0x12u8, 0x34, 0x56, 0x78];
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x81); // FIN + text opcode
    if payload.len() < 126 {
        frame.push(0x80 | (payload.len() as u8));
    } else if payload.len() <= u16::MAX as usize {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    for (i, b) in payload.iter().enumerate() {
        frame.push(b ^ mask[i % 4]);
    }
    stream.write_all(&frame).await.unwrap();
}

#[tokio::test]
async fn test_ws_reconnect_conn_id_and_device_name_limit() {
    let (engine, base, _tmp) = spawn_test_server().await;
    let port: u16 = base.rsplit(':').next().unwrap().parse().unwrap();
    let tok = engine.security_config().token;

    // 1. 同一 client_id 闪断重连：旧连接关闭绝不得踢掉新连接
    let old_ws = connect_test_ws(port, &tok, "flaky_phone", "OldConn").await;
    let mut new_ws = connect_test_ws(port, &tok, "flaky_phone", "NewConn").await;
    drop(old_ws);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;

    let clients = engine.list_clients();
    let active = clients
        .iter()
        .find(|c| c.client_id == "flaky_phone")
        .expect("旧连接断开不应误删同 client_id 的新连接");
    assert_eq!(active.device_name, "NewConn");

    // 2. UpdateDeviceName 超长设备名应被裁剪至 <= 64 字符
    let long_name = "手".repeat(120);
    let update_msg = serde_json::json!({
        "type": "updateDeviceName",
        "payload": { "deviceName": long_name }
    })
    .to_string();
    ws_send_text_frame(&mut new_ws, &update_msg).await;
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;

    let updated = engine
        .list_clients()
        .into_iter()
        .find(|c| c.client_id == "flaky_phone")
        .unwrap();
    assert_eq!(updated.device_name.chars().count(), 64);

    // 3. 断开新连接后应正常移除
    drop(new_ws);
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    assert!(
        engine
            .list_clients()
            .iter()
            .all(|c| c.client_id != "flaky_phone"),
        "新连接断开后应正常清理设备"
    );
}

#[test]
fn test_network_macos_and_virtual_bridge_rules() {
    for name in ["awdl0", "llw0", "anpi0", "bridge0"] {
        let info = network::classify_interface(name, Ipv4Addr::new(192, 168, 2, 10), false, None)
            .expect("虚拟接口仍应按分类返回（低优先级）");
        assert!(info.is_virtual, "{} 应归类为 Virtual", name);
        assert!(!info.is_hotspot, "{} 不应归类为 Hotspot", name);
    }

    let hotspot = network::classify_interface(
        "bridge100",
        Ipv4Addr::new(192, 168, 2, 1),
        false,
        None,
    )
    .expect("bridge100 应保留为 Hotspot");
    assert!(hotspot.is_hotspot, "bridge100 应归类为 Hotspot");
    assert!(!hotspot.is_virtual, "bridge100 不应归类为 Virtual");
    assert!(hotspot.display_name.contains("移动热点"));

    // 模拟 MacBook（en0=Wi-Fi，无 en1 硬件端口映射）与 Mac Studio/mini（en0=Ethernet，en1=Wi-Fi）拓扑，
    // 跨平台确定性验证，绝不依赖测试机真实硬件端口编号。
    let macbook_ports = network::parse_macos_hardware_ports(
        "Hardware Port: Wi-Fi\nDevice: en0\nEthernet Address: aa:bb:cc:dd:ee:01\n\n\
         Hardware Port: Thunderbolt Bridge\nDevice: bridge0\n",
    );
    let mb_en0 = network::classify_interface_with_macos_ports(
        "en0",
        Ipv4Addr::new(192, 168, 1, 50),
        false,
        None,
        Some(&macbook_ports),
    )
    .expect("MacBook en0 应保留");
    assert!(mb_en0.display_name.contains("Wi-Fi"));
    let mb_en1 = network::classify_interface_with_macos_ports(
        "en1",
        Ipv4Addr::new(192, 168, 1, 51),
        false,
        None,
        Some(&macbook_ports),
    )
    .expect("未映射 en1 应保守归类为其他网卡");
    assert!(mb_en1.display_name.contains("其他网卡"));

    let studio_ports = network::parse_macos_hardware_ports(
        "Hardware Port: Ethernet\nDevice: en0\nEthernet Address: aa:bb:cc:dd:ee:02\n\n\
         Hardware Port: Wi-Fi\nDevice: en1\nEthernet Address: aa:bb:cc:dd:ee:03\n",
    );
    let st_en0 = network::classify_interface_with_macos_ports(
        "en0",
        Ipv4Addr::new(192, 168, 1, 60),
        false,
        None,
        Some(&studio_ports),
    )
    .expect("Mac Studio en0 应保留");
    assert!(st_en0.display_name.contains("以太网"));
    let st_en1 = network::classify_interface_with_macos_ports(
        "en1",
        Ipv4Addr::new(192, 168, 1, 61),
        false,
        None,
        Some(&studio_ports),
    )
    .expect("Mac Studio en1 应保留");
    assert!(st_en1.display_name.contains("Wi-Fi"));
    assert!(st_en1.score > st_en0.score);

    // 非 macOS 通用分支下 en0 保持以太网兜底
    let generic_en0 = network::classify_interface_with_macos_ports(
        "en0",
        Ipv4Addr::new(192, 168, 1, 52),
        false,
        None,
        None,
    )
    .expect("通用 en0 应保留");
    assert!(generic_en0.display_name.contains("以太网"));
}

#[tokio::test]
async fn test_peer_pulse_endpoint_security_and_rate_limit() {
    use qdrop_core::types::WsServerEvent;
    use qdrop_core::CoreEvent;

    let (engine, base, _tmp) = spawn_test_server().await;
    let client = reqwest::Client::new();

    // 1. 缺少 X-QDrop-Peer-Id 返回 400
    let r_no_hdr = client
        .post(format!("{}/api/peer/pulse", base))
        .json(&serde_json::json!({ "senderName": "PeerPC" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_no_hdr.status(), 400);
    assert!(r_no_hdr.text().await.unwrap().contains("PEER_ID_REQUIRED"));

    // 2. 只读模式返回 403 FORBIDDEN_READ_ONLY
    let mut ro_sec = engine.security_config();
    ro_sec.access_mode = AccessMode::ReadOnly;
    engine.update_security(ro_sec);
    let r_ro = client
        .post(format!("{}/api/peer/pulse", base))
        .header("X-QDrop-Peer-Id", "peer_b")
        .json(&serde_json::json!({ "senderName": "PeerPC" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_ro.status(), 403);
    assert!(r_ro.text().await.unwrap().contains("FORBIDDEN_READ_ONLY"));

    // 3. 开启 PIN 保护返回 403 PIN_REQUIRED
    let mut pin_sec = engine.security_config();
    pin_sec.access_mode = AccessMode::ReadWrite;
    pin_sec.require_pin = true;
    pin_sec.pin = Some("1234".to_string());
    engine.update_security(pin_sec);
    let r_pin = client
        .post(format!("{}/api/peer/pulse", base))
        .header("X-QDrop-Peer-Id", "peer_b")
        .json(&serde_json::json!({ "senderName": "PeerPC" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_pin.status(), 403);
    assert!(r_pin.text().await.unwrap().contains("PIN_REQUIRED"));

    // 恢复可写无 PIN，验证正常接收、字段裁剪及广播 target_client_id == Some("host")
    let mut ok_sec = engine.security_config();
    ok_sec.access_mode = AccessMode::ReadWrite;
    ok_sec.require_pin = false;
    ok_sec.pin = None;
    engine.update_security(ok_sec);

    let mut ws_rx = engine.subscribe_ws();
    let mut core_rx = engine.subscribe_events();
    let long_sender = "电".repeat(100);
    let long_title = "标".repeat(200);

    let r_ok = client
        .post(format!("{}/api/peer/pulse", base))
        .header("X-QDrop-Peer-Id", "peer_b")
        .json(&serde_json::json!({
            "senderName": long_sender,
            "itemId": "it_demo",
            "itemTitle": long_title,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_ok.status(), 200);
    let pulse: qdrop_core::types::PulseWavePayload = r_ok.json().await.unwrap();
    assert_eq!(pulse.target_client_id.as_deref(), Some("host"));
    assert_eq!(pulse.sender_name.chars().count(), 64);
    assert_eq!(pulse.item_title.as_deref().unwrap().chars().count(), 120);
    assert_eq!(pulse.item_id.as_deref(), Some("it_demo"));

    let mut saw_ws = false;
    for _ in 0..8 {
        if let Ok(WsServerEvent::PulseWave(p)) =
            tokio::time::timeout(std::time::Duration::from_millis(200), ws_rx.recv())
                .await
                .unwrap_or(Err(tokio::sync::broadcast::error::RecvError::Closed))
        {
            assert_eq!(p.target_client_id.as_deref(), Some("host"));
            saw_ws = true;
            break;
        }
    }
    assert!(saw_ws, "WS 订阅端应收到 target_client_id == host 的光波事件");

    let mut saw_core = false;
    for _ in 0..8 {
        if let Ok(CoreEvent::WsEvent(WsServerEvent::PulseWave(p))) =
            tokio::time::timeout(std::time::Duration::from_millis(200), core_rx.recv())
                .await
                .unwrap_or(Err(tokio::sync::broadcast::error::RecvError::Closed))
        {
            assert_eq!(p.target_client_id.as_deref(), Some("host"));
            saw_core = true;
            break;
        }
    }
    assert!(saw_core, "CoreEvent 订阅端（桌面端）应收到对端光波事件");

    // 4. 高频限流：10 秒内最多 12 次（上面已用 1 次，再发 11 次应全部 200，第 13 次应 429 RATE_LIMITED）
    for idx in 0..11 {
        let r = client
            .post(format!("{}/api/peer/pulse", base))
            .header("X-QDrop-Peer-Id", "peer_b")
            .json(&serde_json::json!({ "senderName": format!("P{}", idx) }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200, "第 {} 次限流窗口内请求应成功", idx + 2);
    }

    let r_limited = client
        .post(format!("{}/api/peer/pulse", base))
        .header("X-QDrop-Peer-Id", "peer_b")
        .json(&serde_json::json!({ "senderName": "TooFast" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_limited.status(), 429);
    assert!(r_limited.headers().get("retry-after").is_some());
    assert!(r_limited.text().await.unwrap().contains("RATE_LIMITED"));
}

#[tokio::test]
async fn test_dual_engine_peer_direct_send_and_pulse() {
    use qdrop_core::types::{DevicePlatform, PeerDevice, WsServerEvent};

    let (engine_a, _base_a, tmp_a) = spawn_test_server().await;
    let (engine_b, base_b, _tmp_b) = spawn_test_server().await;
    let port_b: u16 = base_b.rsplit(':').next().unwrap().parse().unwrap();

    let peer_b = PeerDevice {
        id: engine_b.room_id().to_string(),
        name: "Desktop-B".to_string(),
        platform: DevicePlatform::Windows,
        ip: "127.0.0.1".to_string(),
        port: port_b,
        base_url: base_b.clone(),
        version: qdrop_core::CORE_VERSION.to_string(),
        last_seen_at: sanitize::now_millis(),
        accepts_direct_drop: true,
    };
    engine_a.upsert_peer(peer_b.clone());

    // 1. 直发文本：B 房间收到，A 房间不污染，A 历史记录写入 PeerSend
    let text_ev = engine_a
        .send_text_to_peer(
            &peer_b.id,
            "跨电脑零配对直发消息".to_string(),
            Some("问候".to_string()),
        )
        .await
        .expect("直发文本应成功");
    assert_eq!(text_ev.status, TransferStatus::Completed);
    assert_eq!(text_ev.direction, TransferDirection::PeerSend);
    assert!(
        engine_a.list_items().is_empty(),
        "直发文本不得污染发送端房间"
    );
    let b_items = engine_b.list_items();
    assert_eq!(b_items.len(), 1);
    assert_eq!(
        b_items[0].text_content.as_deref(),
        Some("跨电脑零配对直发消息")
    );
    assert_eq!(b_items[0].title, "问候");

    // 2. 直传文件：B 房间收到内容一致的文件，A 房间仍为空，A 历史记录有 PeerSend
    let src_file = tmp_a.path().join("direct_hello.txt");
    let file_bytes = b"dual-engine-direct-file-payload".to_vec();
    std::fs::write(&src_file, &file_bytes).unwrap();

    let file_evs = engine_a
        .send_files_to_peer(&peer_b.id, vec![src_file])
        .await
        .expect("直传文件应成功");
    assert_eq!(file_evs.len(), 1);
    assert_eq!(file_evs[0].status, TransferStatus::Completed);
    assert_eq!(file_evs[0].direction, TransferDirection::PeerSend);
    assert!(
        engine_a.list_items().is_empty(),
        "直传文件不得污染发送端房间"
    );
    let b_items_after = engine_b.list_items();
    assert_eq!(b_items_after.len(), 2);
    let recv_file_item = b_items_after
        .iter()
        .find(|i| i.title == "direct_hello.txt")
        .expect("B 房间应收到直传文件");
    let recv_path = engine_b
        .get_item_file_path(&recv_file_item.id)
        .expect("接收文件应落盘");
    assert_eq!(std::fs::read(&recv_path).unwrap(), file_bytes);

    let hist = engine_a.get_history(HistoryQuery::default()).unwrap();
    let peer_send_count = hist
        .iter()
        .filter(|h| h.direction == TransferDirection::PeerSend)
        .count();
    assert_eq!(peer_send_count, 2, "发送端历史应记录 2 条 PeerSend 记录");

    // 3. 跨电脑光波：携带 A 房间内条目标题
    let shared_item = engine_a
        .add_text_item(
            AddTextRequest {
                content: "room-note".to_string(),
                mime_type: None,
                device_name: None,
                title: Some("星轨测试条目".to_string()),
                ttl_secs: None,
            },
            true,
            "host".to_string(),
        )
        .unwrap();
    let mut b_ws_rx = engine_b.subscribe_ws();
    let pulse_res = engine_a
        .send_pulse_to_peer(&peer_b.id, Some(shared_item.id))
        .await
        .expect("跨电脑光波发送应成功");
    assert_eq!(pulse_res.target_client_id.as_deref(), Some("host"));
    assert_eq!(pulse_res.item_title.as_deref(), Some("星轨测试条目"));

    let mut saw_pulse_on_b = false;
    for _ in 0..8 {
        if let Ok(WsServerEvent::PulseWave(p)) =
            tokio::time::timeout(std::time::Duration::from_millis(200), b_ws_rx.recv())
                .await
                .unwrap_or(Err(tokio::sync::broadcast::error::RecvError::Closed))
        {
            assert_eq!(p.target_client_id.as_deref(), Some("host"));
            assert_eq!(p.item_title.as_deref(), Some("星轨测试条目"));
            saw_pulse_on_b = true;
            break;
        }
    }
    assert!(saw_pulse_on_b, "B 端应收到来自 A 端的跨电脑星轨光波");
}

#[test]
fn test_refresh_network_returns_valid_snapshot() {
    let tmp = tempfile::tempdir().unwrap();
    let engine = QDropEngine::new(Some(tmp.path().to_path_buf())).unwrap();

    let snap_passive = engine.refresh_network(false);
    assert!(!snap_passive.bind_ip.is_empty());
    assert!(snap_passive.server_url.starts_with("http://"));

    let snap_forced = engine.refresh_network(true);
    assert!(!snap_forced.bind_ip.is_empty());
    assert!(snap_forced.port > 0);
    assert!(!engine.refresh_network_if_changed() || !snap_forced.bind_ip.is_empty());
}

#[tokio::test]
async fn test_restart_discovery_preserves_discovered_peers() {
    use qdrop_core::types::{DevicePlatform, PeerDevice};

    let (engine_a, _base_a, _tmp_a) = spawn_test_server().await;
    let (engine_b, base_b, _tmp_b) = spawn_test_server().await;
    let port_b: u16 = base_b.rsplit(':').next().unwrap().parse().unwrap();

    let peer = PeerDevice {
        id: "peer_persist_cache".to_string(),
        name: "CachedDesktop".to_string(),
        platform: DevicePlatform::Macos,
        ip: "127.0.0.1".to_string(),
        port: port_b,
        base_url: base_b.clone(),
        version: qdrop_core::CORE_VERSION.to_string(),
        last_seen_at: sanitize::now_millis(),
        accepts_direct_drop: true,
    };

    // 启动真实服务使 server_running == true，从而让 refresh_peers / refresh_network(true) 真实走 restart_discovery_locked
    let _ = engine_a.start_server().await.expect("启动服务失败");
    engine_a.upsert_peer(peer.clone());

    let peers_after_refresh = engine_a.refresh_peers();
    assert!(
        peers_after_refresh.iter().any(|p| p.id == peer.id),
        "refresh_peers 重启 mDNS 后必须保留已发现节点缓存"
    );

    let snap_after_forced_net = engine_a.refresh_network(true);
    assert!(
        snap_after_forced_net.peers.iter().any(|p| p.id == peer.id),
        "refresh_network(true) 重启 mDNS 后必须保留已发现节点缓存"
    );

    // 紧随重启后直接发消息应仍能通过 get_peer 找到节点并成功投送
    let ev = engine_a
        .send_text_to_peer(&peer.id, "重启后仍可直传".to_string(), None)
        .await
        .expect("重启 mDNS 后紧随直传不应报未找到节点");
    assert_eq!(ev.status, TransferStatus::Completed);
    assert!(engine_b
        .list_items()
        .iter()
        .any(|it| it.text_content.as_deref() == Some("重启后仍可直传")));

    engine_a.shutdown();
}
